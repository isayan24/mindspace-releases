import Database from 'better-sqlite3';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { app } from 'electron';
import { runMigrations } from './schema';
import { WorkspacesRepository } from './repositories/workspaces.repo';
import { NodesRepository } from './repositories/nodes.repo';
import { ResourcesRepository } from './repositories/resources.repo';
import { OutboxRepository } from './repositories/outbox.repo';
import { ObjectsRepository } from './repositories/objects.repo';
import { AnnotationsRepository } from './repositories/annotations.repo';
import { ScratchpadsRepository } from './repositories/scratchpads.repo';
import {
  buildPendingScratchpadSet,
  shouldApplyRemoteScratchpad,
  type LocalScratchpadSnapshot,
  type PendingScratchpadOutboxRow,
} from './scratchpad-sync-guard';

export function getMindSpaceBaseDir(): string {
  let baseDir: string;
  let legacyDir: string;
  if (process.platform === 'linux') {
    const xdgData = process.env.XDG_DATA_HOME;
    const root = xdgData || path.join(os.homedir(), '.local', 'share');
    baseDir = path.join(root, 'mindspace');
    legacyDir = path.join(root, 'saveme');
  } else if (process.platform === 'darwin') {
    const root = path.join(os.homedir(), 'Library', 'Application Support');
    baseDir = path.join(root, 'MindSpace');
    legacyDir = path.join(root, 'SaveMe');
  } else if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    baseDir = path.join(appData, 'MindSpace');
    legacyDir = path.join(appData, 'SaveMe');
  } else {
    baseDir = app ? app.getPath('userData') : path.join(os.homedir(), '.mindspace');
    legacyDir = path.join(os.homedir(), '.saveme');
  }

  const hasNew = fs.existsSync(baseDir);
  const hasLegacy = legacyDir !== baseDir && fs.existsSync(legacyDir);

  if (hasLegacy && !hasNew) {
    try {
      const parentDir = path.dirname(baseDir);
      if (!fs.existsSync(parentDir)) {
        fs.mkdirSync(parentDir, { recursive: true });
      }
      fs.renameSync(legacyDir, baseDir);
      console.log(`[MindSpace Database] Migrated legacy data directory ${legacyDir} -> ${baseDir}`);
    } catch (err) {
      console.warn(
        `[MindSpace Database] Could not migrate legacy data directory ${legacyDir} -> ${baseDir}; continuing with legacy path.`,
        err
      );
      return legacyDir;
    }
  } else if (hasLegacy && hasNew) {
    console.warn(
      `[MindSpace Database] Both ${baseDir} and legacy ${legacyDir} exist; keeping ${baseDir} untouched.`
    );
  }

  if (!fs.existsSync(baseDir)) {
    fs.mkdirSync(baseDir, { recursive: true });
  }

  return baseDir;
}

function resolveContainedUserDir(rootDir: string, userId: string): string {
  if (!userId || !/^[a-zA-Z0-9_-]+$/.test(userId)) {
    throw new Error('Invalid userId for database path');
  }
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(resolvedRoot, userId);
  if (!resolvedTarget.startsWith(`${resolvedRoot}${path.sep}`)) {
    throw new Error('User database path escapes root directory');
  }
  return resolvedTarget;
}

export function getUserDatabasePath(userId: string): string {
  const customDbPath = process.env.MINDSPACE_DB_PATH || process.env.SAVE_ME_DB_PATH;
  if (customDbPath) {
    return customDbPath;
  }
  const baseDir = getMindSpaceBaseDir();
  const userDir = resolveContainedUserDir(path.join(baseDir, 'users'), userId);
  if (!fs.existsSync(userDir)) {
    fs.mkdirSync(userDir, { recursive: true });
  }
  return path.join(userDir, 'data.db');
}

export function archiveLegacyDatabase(): void {
  const baseDir = getMindSpaceBaseDir();
  const legacyDb = path.join(baseDir, 'data.db');
  if (fs.existsSync(legacyDb)) {
    const backupDb = path.join(baseDir, 'data.db.bak');
    console.log(`[MindSpace Database] Archiving legacy global database ${legacyDb} -> ${backupDb}`);
    try {
      if (fs.existsSync(backupDb)) {
        fs.rmSync(backupDb, { force: true });
      }
      fs.renameSync(legacyDb, backupDb);
      for (const ext of ['-wal', '-shm']) {
        const sidecar = `${legacyDb}${ext}`;
        if (fs.existsSync(sidecar)) {
          const sidecarBak = `${backupDb}${ext}`;
          try {
            fs.renameSync(sidecar, sidecarBak);
          } catch {
            fs.rmSync(sidecar, { force: true });
          }
        }
      }
      console.log('[MindSpace Database] Legacy global database archived successfully.');
    } catch (err) {
      console.error('[MindSpace Database] Failed to archive legacy database:', err);
    }
  }
}

export function getDatabasePath(userId?: string): string {
  const customPath = process.env.MINDSPACE_DB_PATH || process.env.SAVE_ME_DB_PATH;
  if (customPath) {
    const dir = path.dirname(customPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    return customPath;
  }

  if (userId) {
    return getUserDatabasePath(userId);
  }

  return path.join(getMindSpaceBaseDir(), 'data.db');
}

export class DatabaseManager extends EventEmitter {
  private db: Database.Database | null = null;
  private currentUserId: string | null = null;
  public workspaces!: WorkspacesRepository;
  public nodes!: NodesRepository;
  public resources!: ResourcesRepository;
  public objects!: ObjectsRepository;
  public annotations!: AnnotationsRepository;
  public scratchpads!: ScratchpadsRepository;
  public outbox!: OutboxRepository;

  constructor(private customPath?: string) {
    super();
  }

  public isOpen(): boolean {
    return Boolean(this.db && this.db.open);
  }

  public getCurrentUserId(): string | null {
    return this.currentUserId;
  }

  public switchUser(userId: string): void {
    if (!userId || typeof userId !== 'string') {
      throw new Error('Valid userId is required to switch database user');
    }

    if (this.currentUserId === userId && this.db && this.db.open) {
      console.log(`[MindSpace Database] Already connected to database for user: ${userId}`);
      return;
    }

    // Close any previous user's connection cleanly
    this.closeUser();

    // Ensure legacy database is safely archived
    archiveLegacyDatabase();

    const targetPath = this.customPath || getUserDatabasePath(userId);
    console.log(`[MindSpace Database] Initializing SQLite for user ${userId} at: ${targetPath}`);

    this.db = new Database(targetPath);
    this.currentUserId = userId;

    try {
      // High performance and data integrity pragmas
      this.db.pragma('journal_mode = WAL');
      this.db.pragma('synchronous = NORMAL');
      this.db.pragma('foreign_keys = ON');
      this.db.pragma('temp_store = MEMORY');
      this.db.pragma('busy_timeout = 5000');

      // Run schema migrations
      runMigrations(this.db);

      // Initialize repositories with mutation emitter
      this.outbox = new OutboxRepository(this.db, () => this.emit('mutation'));
      this.workspaces = new WorkspacesRepository(this.db, this.outbox);
      this.nodes = new NodesRepository(this.db, this.outbox);
      this.resources = new ResourcesRepository(this.db, this.outbox);
      this.objects = new ObjectsRepository(this.db);
      this.annotations = new AnnotationsRepository(this.db, this.outbox);
      this.scratchpads = new ScratchpadsRepository(this.db, this.outbox);

      this.setActiveUserId(userId);
      this.emit('user-switched', userId);
    } catch (err) {
      this.closeUser();
      throw err;
    }

    console.log(`[MindSpace Database] SQLite initialized for user ${userId} and WAL mode enabled.`);
  }

  public closeUser(): void {
    if (this.db) {
      try {
        if (this.db.open) {
          this.db.pragma('wal_checkpoint(TRUNCATE)');
          this.db.close();
          console.log(`[MindSpace Database] SQLite connection closed for user: ${this.currentUserId}`);
        }
      } catch (err) {
        console.error('[MindSpace Database] Error closing SQLite connection:', err);
      } finally {
        this.db = null;
        this.currentUserId = null;
      }
    } else {
      this.currentUserId = null;
    }
  }

  public purgeUserData(userId: string): { deletedDb: boolean } {
    if (this.currentUserId === userId) {
      this.closeUser();
    }
    const baseDir = getMindSpaceBaseDir();
    const userDir = resolveContainedUserDir(path.join(baseDir, 'users'), userId);
    let deletedDb = false;
    if (fs.existsSync(userDir)) {
      try {
        fs.rmSync(userDir, { recursive: true, force: true });
        deletedDb = true;
        console.log(`[MindSpace Database] Purged database directory for user: ${userId}`);
      } catch (err) {
        console.error(`[MindSpace Database] Failed to purge user directory ${userDir}:`, err);
      }
    }
    return { deletedDb };
  }

  public init(userId?: string): void {
    if (userId) {
      this.switchUser(userId);
      return;
    }

    if (this.db) return;

    // Always archive legacy root database if present
    archiveLegacyDatabase();

    const targetPath = this.customPath || getDatabasePath();
    console.log(`[MindSpace Database] Initializing SQLite at fallback path: ${targetPath}`);

    this.db = new Database(targetPath);

    try {
      // High performance and data integrity pragmas
      this.db.pragma('journal_mode = WAL');
      this.db.pragma('synchronous = NORMAL');
      this.db.pragma('foreign_keys = ON');
      this.db.pragma('temp_store = MEMORY');
      this.db.pragma('busy_timeout = 5000');

      // Run schema migrations
      runMigrations(this.db);

      // Initialize repositories with mutation emitter
      this.outbox = new OutboxRepository(this.db, () => this.emit('mutation'));
      this.workspaces = new WorkspacesRepository(this.db, this.outbox);
      this.nodes = new NodesRepository(this.db, this.outbox);
      this.resources = new ResourcesRepository(this.db, this.outbox);
      this.objects = new ObjectsRepository(this.db);
      this.annotations = new AnnotationsRepository(this.db, this.outbox);
      this.scratchpads = new ScratchpadsRepository(this.db, this.outbox);
    } catch (err) {
      this.closeUser();
      throw err;
    }

    console.log('[MindSpace Database] SQLite initialized and WAL mode enabled.');
  }

  public getRawDb(): Database.Database {
    if (!this.db) {
      throw new Error('Database not initialized. Switch or init user first.');
    }
    return this.db;
  }

  public getStatus(): { isOpen: boolean; path: string; walMode: boolean; userId: string | null } {
    if (!this.db) {
      return { isOpen: false, path: '', walMode: false, userId: null };
    }
    const mode = this.db.pragma('journal_mode', { simple: true });
    return {
      isOpen: this.db.open,
      path: this.db.name,
      walMode: mode === 'wal',
      userId: this.currentUserId || this.getActiveUserId(),
    };
  }

  public getActiveUserId(): string | null {
    if (this.currentUserId) return this.currentUserId;
    if (!this.db) return null;
    const row = this.db.prepare("SELECT value FROM sync_metadata WHERE key = 'active_user_id'").get() as
      | { value: string }
      | undefined;
    return row?.value || null;
  }

  public batchMove(data: {
    resourceIds: string[];
    folderIds: string[];
    target: { workspaceId: string | null; parentNodeId: string | null };
  }): { movedResources: number; movedFolders: number } {
    if (!this.db) throw new Error('Database not open');

    return this.db.transaction(() => {
      let movedResources = 0;
      let movedFolders = 0;

      for (const resId of data.resourceIds) {
        const res = this.resources.move(resId, data.target.workspaceId, data.target.parentNodeId);
        if (res) movedResources++;
      }

      for (const folderId of data.folderIds) {
        const node = this.nodes.move(folderId, data.target.parentNodeId, data.target.workspaceId || undefined);
        if (node) movedFolders++;
      }

      return { movedResources, movedFolders };
    })();
  }

  public batchDelete(data: {
    resourceIds: string[];
    folderIds: string[];
  }): { deletedResources: number; deletedFolders: number } {
    if (!this.db) throw new Error('Database not open');

    return this.db.transaction(() => {
      let deletedResources = 0;
      let deletedFolders = 0;

      for (const resId of data.resourceIds) {
        if (this.resources.delete(resId)) {
          deletedResources++;
        }
      }

      for (const folderId of data.folderIds) {
        if (this.nodes.delete(folderId)) {
          deletedFolders++;
        }
      }

      return { deletedResources, deletedFolders };
    })();
  }

  public setActiveUserId(userId: string): void {
    if (!this.db) return;
    this.currentUserId = userId;
    this.db
      .prepare(
        "INSERT INTO sync_metadata (key, value, updated_at) VALUES ('active_user_id', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"
      )
      .run(userId, Date.now());
  }

  public seed(payload: {
    userId: string;
    workspaces?: Array<{
      id: string;
      name: string;
      slug?: string;
      icon?: string | null;
      color?: string | null;
      createdAt?: string | number;
      updatedAt?: string | number;
    }>;
    nodes?: Array<{
      id: string;
      workspaceId: string;
      parentNodeId?: string | null;
      name: string;
      icon?: string | null;
      color?: string | null;
      nodeType?: 'MANUAL' | 'SOURCE_GROUP';
      sourceGroupKey?: string | null;
      sortOrder?: number | string;
      createdAt?: string | number;
      updatedAt?: string | number;
    }>;
    resources?: Array<{
      id: string;
      workspaceId?: string | null;
      parentNodeId?: string | null;
      type?: 'URL' | 'TEXT' | 'IMAGE' | 'VIDEO' | 'FILE';
      title: string;
      description?: string | null;
      url?: string | null;
      textContent?: string | null;
      objectId?: string | null;
      domain?: string | null;
      mimeType?: string | null;
      metadata?: unknown;
      sortOrder?: number | string;
      createdAt?: string | number;
      updatedAt?: string | number;
    }>;
  }): { workspacesCount: number; nodesCount: number; resourcesCount: number } {
    if (!this.db || !this.db.open) {
      throw new Error('Database not initialized. Call init() first.');
    }

    const { userId, workspaces = [], nodes = [], resources = [] } = payload;
    if (this.currentUserId && this.currentUserId !== userId) {
      throw new Error(`Cannot seed data for user ${userId} while active user is ${this.currentUserId}`);
    }
    const now = Date.now();

    const insertWorkspaceStmt = this.db.prepare(`
      INSERT INTO workspaces (id, user_id, name, slug, icon, color, created_at, updated_at, deleted_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        slug = excluded.slug,
        icon = excluded.icon,
        color = excluded.color,
        updated_at = excluded.updated_at
    `);

    const insertNodeStmt = this.db.prepare(`
      INSERT INTO nodes (id, user_id, workspace_id, parent_node_id, name, icon, color, node_type, source_group_key, sort_order, created_at, updated_at, deleted_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT(id) DO UPDATE SET
        workspace_id = excluded.workspace_id,
        parent_node_id = excluded.parent_node_id,
        name = excluded.name,
        icon = excluded.icon,
        color = excluded.color,
        node_type = excluded.node_type,
        source_group_key = excluded.source_group_key,
        sort_order = excluded.sort_order,
        updated_at = excluded.updated_at
    `);

    const insertResourceStmt = this.db.prepare(`
      INSERT INTO resources (id, user_id, workspace_id, parent_node_id, type, title, description, url, text_content, object_id, domain, mime_type, metadata, sort_order, created_at, updated_at, deleted_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT(id) DO UPDATE SET
        workspace_id = excluded.workspace_id,
        parent_node_id = excluded.parent_node_id,
        title = excluded.title,
        description = excluded.description,
        url = excluded.url,
        text_content = excluded.text_content,
        object_id = excluded.object_id,
        domain = excluded.domain,
        mime_type = excluded.mime_type,
        metadata = excluded.metadata,
        sort_order = excluded.sort_order,
        updated_at = excluded.updated_at
    `);

    const setMetadataStmt = this.db.prepare(`
      INSERT INTO sync_metadata (key, value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `);

    // Temporarily turn off foreign keys to allow bulk out-of-order seeding
    this.db.pragma('foreign_keys = OFF');

    try {
      this.db.transaction(() => {
        for (const ws of workspaces) {
          const wsCreatedAt = parseTimestamp(ws.createdAt, now);
          const wsUpdatedAt = parseTimestamp(ws.updatedAt, now);
          const slug = ws.slug || ws.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
          insertWorkspaceStmt.run(ws.id, userId, ws.name, slug, ws.icon ?? null, ws.color ?? null, wsCreatedAt, wsUpdatedAt);
        }

        for (const node of nodes) {
          const nodeCreatedAt = parseTimestamp(node.createdAt, now);
          const nodeUpdatedAt = parseTimestamp(node.updatedAt, now);
          const sortOrder = parseSortOrder(node.sortOrder, 0);
          insertNodeStmt.run(
            node.id,
            userId,
            node.workspaceId,
            node.parentNodeId ?? null,
            node.name,
            node.icon ?? null,
            node.color ?? null,
            node.nodeType || 'MANUAL',
            node.sourceGroupKey ?? null,
            sortOrder,
            nodeCreatedAt,
            nodeUpdatedAt
          );
        }

        for (const res of resources) {
          const resCreatedAt = parseTimestamp(res.createdAt, now);
          const resUpdatedAt = parseTimestamp(res.updatedAt, now);
          const sortOrder = parseSortOrder(res.sortOrder, 0);
          const metaStr = stringifyMetadata(res.metadata);
          insertResourceStmt.run(
            res.id,
            userId,
            res.workspaceId ?? null,
            res.parentNodeId ?? null,
            res.type || 'URL',
            res.title,
            res.description ?? null,
            res.url ?? null,
            res.textContent ?? (res as any).content ?? null,
            res.objectId ?? null,
            res.domain ?? null,
            res.mimeType ?? null,
            metaStr,
            sortOrder,
            resCreatedAt,
            resUpdatedAt
          );
        }

        setMetadataStmt.run('active_user_id', userId, now);
        setMetadataStmt.run('last_seed_at', String(now), now);
      })();
    } finally {
      this.db.pragma('foreign_keys = ON');
    }

    console.log(
      `[MindSpace Database] Seed completed: ${workspaces.length} workspaces, ${nodes.length} nodes, ${resources.length} resources for user ${userId}.`
    );

    return {
      workspacesCount: workspaces.length,
      nodesCount: nodes.length,
      resourcesCount: resources.length,
    };
  }

  public getMetadata(key: string): string | null {
    if (!this.db) return null;
    const row = this.db.prepare('SELECT value FROM sync_metadata WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row?.value || null;
  }

  public setMetadata(key: string, value: string): void {
    if (!this.db) return;
    this.db
      .prepare(
        'INSERT INTO sync_metadata (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at'
      )
      .run(key, value, Date.now());
  }

  public applyRemoteDeltas(payload: {
    workspaces?: { upserted?: any[]; deletedIds?: string[] };
    nodes?: { upserted?: any[]; deletedIds?: string[] };
    resources?: { upserted?: any[]; deletedIds?: string[] };
    annotations?: { upserted?: any[]; deletedIds?: string[] };
    scratchpads?: { upserted?: any[]; deletedIds?: string[] };
    nextCursor: string;
  }): { appliedCount: number } {
    if (!this.db) throw new Error('Database not initialized');

    const now = Date.now();
    let appliedCount = 0;

    const softDeleteWsStmt = this.db.prepare('UPDATE workspaces SET deleted_at = ?, updated_at = ? WHERE id = ?');
    const upsertWsStmt = this.db.prepare(`
      INSERT INTO workspaces (id, user_id, name, slug, icon, color, created_at, updated_at, deleted_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, slug = excluded.slug, icon = excluded.icon, color = excluded.color, updated_at = excluded.updated_at, deleted_at = NULL
    `);

    const softDeleteNodeStmt = this.db.prepare('UPDATE nodes SET deleted_at = ?, updated_at = ? WHERE id = ?');
    const upsertNodeStmt = this.db.prepare(`
      INSERT INTO nodes (id, user_id, workspace_id, parent_node_id, name, icon, color, node_type, source_group_key, sort_order, created_at, updated_at, deleted_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT(id) DO UPDATE SET workspace_id = excluded.workspace_id, parent_node_id = excluded.parent_node_id, name = excluded.name, icon = excluded.icon, color = excluded.color, node_type = excluded.node_type, source_group_key = excluded.source_group_key, sort_order = excluded.sort_order, updated_at = excluded.updated_at, deleted_at = NULL
    `);

    const softDeleteResStmt = this.db.prepare('UPDATE resources SET deleted_at = ?, updated_at = ? WHERE id = ?');
    const upsertResStmt = this.db.prepare(`
      INSERT INTO resources (id, user_id, workspace_id, parent_node_id, type, title, description, url, text_content, object_id, domain, mime_type, metadata, sort_order, created_at, updated_at, deleted_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT(id) DO UPDATE SET workspace_id = excluded.workspace_id, parent_node_id = excluded.parent_node_id, title = excluded.title, description = excluded.description, url = excluded.url, text_content = excluded.text_content, object_id = excluded.object_id, domain = excluded.domain, mime_type = excluded.mime_type, metadata = excluded.metadata, sort_order = excluded.sort_order, updated_at = excluded.updated_at, deleted_at = NULL
    `);

    const softDeleteAnnStmt = this.db.prepare('UPDATE annotations SET deleted_at = ?, updated_at = ? WHERE id = ?');
    const upsertAnnStmt = this.db.prepare(`
      INSERT INTO annotations (id, user_id, resource_id, url, exact_text, prefix_text, suffix_text, dom_selector, color, note, created_at, updated_at, deleted_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT(id) DO UPDATE SET
        resource_id = excluded.resource_id,
        url = excluded.url,
        exact_text = excluded.exact_text,
        prefix_text = excluded.prefix_text,
        suffix_text = excluded.suffix_text,
        dom_selector = excluded.dom_selector,
        color = excluded.color,
        note = excluded.note,
        updated_at = excluded.updated_at,
        deleted_at = NULL
    `);

    const softDeleteScratchpadStmt = this.db.prepare('UPDATE workspace_scratchpads SET deleted_at = ?, updated_at = ? WHERE id = ?');
    const upsertScratchpadStmt = this.db.prepare(`
      INSERT INTO workspace_scratchpads (id, workspace_id, user_id, elements, app_state, files, version, created_at, updated_at, deleted_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT(workspace_id) DO UPDATE SET
        elements = excluded.elements,
        app_state = excluded.app_state,
        files = excluded.files,
        version = excluded.version,
        updated_at = excluded.updated_at,
        deleted_at = NULL
    `);

    this.db.pragma('foreign_keys = OFF');
    try {
      this.db.transaction(() => {
        const hasEntityUpserts =
          (payload.workspaces?.upserted?.length || 0) > 0 ||
          (payload.nodes?.upserted?.length || 0) > 0 ||
          (payload.resources?.upserted?.length || 0) > 0 ||
          (payload.annotations?.upserted?.length || 0) > 0;

        // Guard against stale remote upserts resurrecting rows with pending/failed local DELETEs
        // or descendants whose ancestor workspace/node is pending deletion or locally soft-deleted.
        const pendingDeletes = new Set<string>();
        const deletedWorkspaceIds = new Set<string>();
        const deletedNodeIds = new Set<string>();
        if (hasEntityUpserts) {
          const deleteRows = this.db!.prepare(
            `SELECT entity_type, entity_id FROM sync_outbox
             WHERE operation = 'DELETE' AND status IN ('PENDING', 'FAILED')`
          ).all() as Array<{ entity_type: string; entity_id: string }>;
          for (const row of deleteRows) {
            pendingDeletes.add(`${row.entity_type}:${row.entity_id}`);
            if (row.entity_type === 'workspace') deletedWorkspaceIds.add(row.entity_id);
            if (row.entity_type === 'node') deletedNodeIds.add(row.entity_id);
          }

          const localDeletedWs = this.db!.prepare(
            `SELECT id FROM workspaces WHERE deleted_at IS NOT NULL`
          ).all() as Array<{ id: string }>;
          for (const row of localDeletedWs) {
            deletedWorkspaceIds.add(row.id);
          }

          const localDeletedNodes = this.db!.prepare(
            `SELECT id FROM nodes WHERE deleted_at IS NOT NULL`
          ).all() as Array<{ id: string }>;
          for (const row of localDeletedNodes) {
            deletedNodeIds.add(row.id);
          }
        }

        const incomingNodeDeletedIds = new Set(payload.nodes?.deletedIds || []);
        const incomingWsDeletedIds = new Set(payload.workspaces?.deletedIds || []);
        for (const id of incomingWsDeletedIds) deletedWorkspaceIds.add(id);
        for (const id of incomingNodeDeletedIds) deletedNodeIds.add(id);

        // Workspaces deletions
        for (const id of payload.workspaces?.deletedIds || []) {
          softDeleteWsStmt.run(now, now, id);
          appliedCount++;
        }
        // Workspaces upserts
        for (const ws of payload.workspaces?.upserted || []) {
          if (pendingDeletes.has(`workspace:${ws.id}`)) continue;
          deletedWorkspaceIds.delete(ws.id);
          const createdAt = parseTimestamp(ws.createdAt, now);
          const updatedAt = parseTimestamp(ws.updatedAt, now);
          const slug = ws.slug || ws.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
          upsertWsStmt.run(ws.id, ws.userId, ws.name, slug, ws.icon ?? null, ws.color ?? null, createdAt, updatedAt);
          appliedCount++;
        }

        // Nodes deletions
        for (const id of payload.nodes?.deletedIds || []) {
          softDeleteNodeStmt.run(now, now, id);
          appliedCount++;
        }
        // Nodes upserts
        for (const node of payload.nodes?.upserted || []) {
          if (pendingDeletes.has(`node:${node.id}`)) continue;
          if (node.workspaceId && deletedWorkspaceIds.has(node.workspaceId)) continue;
          if (node.parentNodeId && deletedNodeIds.has(node.parentNodeId)) continue;
          deletedNodeIds.delete(node.id);
          const createdAt = parseTimestamp(node.createdAt, now);
          const updatedAt = parseTimestamp(node.updatedAt, now);
          const sortOrder = parseSortOrder(node.sortOrder, 0);
          upsertNodeStmt.run(
            node.id,
            node.userId,
            node.workspaceId,
            node.parentNodeId ?? null,
            node.name,
            node.icon ?? null,
            node.color ?? null,
            node.nodeType || 'MANUAL',
            node.sourceGroupKey ?? null,
            sortOrder,
            createdAt,
            updatedAt
          );
          appliedCount++;
        }

        // Resources deletions
        for (const id of payload.resources?.deletedIds || []) {
          softDeleteResStmt.run(now, now, id);
          appliedCount++;
        }
        // Resources upserts
        for (const res of payload.resources?.upserted || []) {
          if (pendingDeletes.has(`resource:${res.id}`)) continue;
          if (res.workspaceId && deletedWorkspaceIds.has(res.workspaceId)) continue;
          if (res.parentNodeId && deletedNodeIds.has(res.parentNodeId)) continue;
          const createdAt = parseTimestamp(res.createdAt, now);
          const updatedAt = parseTimestamp(res.updatedAt, now);
          const sortOrder = parseSortOrder(res.sortOrder, 0);
          const metaStr = stringifyMetadata(res.metadata);
          upsertResStmt.run(
            res.id,
            res.userId,
            res.workspaceId ?? null,
            res.parentNodeId ?? null,
            res.type || 'URL',
            res.title,
            res.description ?? null,
            res.url ?? null,
            res.textContent ?? res.content ?? null,
            res.objectId ?? null,
            res.domain ?? null,
            res.mimeType ?? null,
            metaStr,
            sortOrder,
            createdAt,
            updatedAt
          );
          appliedCount++;
        }

        // Annotations deletions
        for (const id of payload.annotations?.deletedIds || []) {
          softDeleteAnnStmt.run(now, now, id);
          appliedCount++;
        }
        // Annotations upserts
        for (const ann of payload.annotations?.upserted || []) {
          if (pendingDeletes.has(`annotation:${ann.id}`)) continue;
          const createdAt = parseTimestamp(ann.createdAt, now);
          const updatedAt = parseTimestamp(ann.updatedAt, now);
          upsertAnnStmt.run(
            ann.id,
            ann.userId,
            ann.resourceId ?? null,
            ann.url,
            ann.exactText,
            ann.prefixText ?? null,
            ann.suffixText ?? null,
            ann.domSelector ?? null,
            ann.color || 'yellow',
            ann.note ?? null,
            createdAt,
            updatedAt
          );
          appliedCount++;
        }

        // Scratchpads conflict-guarded sync
        const hasScratchpadDeltas =
          (payload.scratchpads?.deletedIds?.length || 0) > 0 ||
          (payload.scratchpads?.upserted?.length || 0) > 0;

        if (hasScratchpadDeltas) {
          const pendingRows = this.db!.prepare(
            `SELECT entity_id, payload FROM sync_outbox
             WHERE entity_type = 'scratchpad' AND status IN ('PENDING', 'FAILED')`
          ).all() as PendingScratchpadOutboxRow[];
          const pendingScratchpads = buildPendingScratchpadSet(pendingRows);
          const getLocalScratchpadStmt = this.db!.prepare(
            `SELECT updated_at, elements FROM workspace_scratchpads
             WHERE workspace_id = ? AND deleted_at IS NULL`
          );

          // Scratchpads deletions
          for (const id of payload.scratchpads?.deletedIds || []) {
            if (pendingScratchpads.entityIds.has(id)) continue;
            softDeleteScratchpadStmt.run(now, now, id);
            appliedCount++;
          }
          // Scratchpads upserts
          for (const sp of payload.scratchpads?.upserted || []) {
            const createdAt = parseTimestamp(sp.createdAt, now);
            const updatedAt = parseTimestamp(sp.updatedAt, now);
            const localRow = getLocalScratchpadStmt.get(sp.workspaceId) as
              | LocalScratchpadSnapshot
              | undefined;

            if (
              !shouldApplyRemoteScratchpad({
                remoteId: sp.id,
                remoteWorkspaceId: sp.workspaceId,
                remoteUpdatedAt: updatedAt,
                remoteElements: sp.elements,
                pending: pendingScratchpads,
                localRow,
              })
            ) {
              continue;
            }

            const elementsStr =
              typeof sp.elements === 'string' ? sp.elements : JSON.stringify(sp.elements || []);
            const appStateStr =
              typeof sp.appState === 'string' ? sp.appState : JSON.stringify(sp.appState || {});
            const filesStr =
              typeof sp.files === 'string' ? sp.files : JSON.stringify(sp.files || {});
            upsertScratchpadStmt.run(
              sp.id,
              sp.workspaceId,
              sp.userId,
              elementsStr,
              appStateStr,
              filesStr,
              sp.version || 1,
              createdAt,
              updatedAt
            );
            appliedCount++;
          }
        }

        this.setMetadata('last_sync_cursor', payload.nextCursor);
        this.setMetadata('last_sync_at', String(now));
      })();
    } finally {
      this.db.pragma('foreign_keys = ON');
    }

    return { appliedCount };
  }

  public close(): void {
    this.closeUser();
  }
}

function parseTimestamp(val: unknown, fallback: number): number {
  if (typeof val === 'number') return val;
  if (typeof val === 'string') {
    const parsed = Date.parse(val);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return fallback;
}

function parseSortOrder(val: unknown, fallback = 0): number {
  if (typeof val === 'number') return val;
  if (typeof val === 'string') {
    const parsed = parseFloat(val);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return fallback;
}

function stringifyMetadata(val: unknown): string {
  if (typeof val === 'string') return val;
  if (val && typeof val === 'object') {
    try {
      return JSON.stringify(val);
    } catch {
      return '{}';
    }
  }
  return '{}';
}
