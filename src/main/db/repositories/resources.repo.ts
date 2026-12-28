import type Database from 'better-sqlite3';
import crypto from 'node:crypto';
import type { SqliteResource } from '../types';
import type { OutboxRepository } from './outbox.repo';

function extractDomain(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return parsed.hostname.replace(/^www\./, '');
  } catch {
    return 'web';
  }
}

export class ResourcesRepository {
  private getStmt: Database.Statement;
  private findByObjectOrIdStmt: Database.Statement;
  private insertStmt: Database.Statement;
  private updateStmt: Database.Statement;
  private moveStmt: Database.Statement;
  private reorderStmt: Database.Statement;
  private softDeleteStmt: Database.Statement;
  private updateObjectIdStmt: Database.Statement;

  constructor(
    private db: Database.Database,
    private outbox: OutboxRepository
  ) {
    this.getStmt = this.db.prepare(`
      SELECT * FROM resources
      WHERE id = ? AND deleted_at IS NULL
    `);

    this.findByObjectOrIdStmt = this.db.prepare(`
      SELECT * FROM resources
      WHERE (object_id = ? OR id = ?)
      ORDER BY (CASE WHEN deleted_at IS NULL THEN 0 ELSE 1 END) ASC, updated_at DESC
      LIMIT 1
    `);

    this.updateObjectIdStmt = this.db.prepare(`
      UPDATE resources
      SET object_id = ?,
          updated_at = ?
      WHERE id = ?
    `);

    this.insertStmt = this.db.prepare(`
      INSERT INTO resources (
        id, user_id, workspace_id, parent_node_id, type, title, description,
        url, text_content, object_id, domain, mime_type, metadata, sort_order,
        created_at, updated_at, deleted_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
    `);

    this.updateStmt = this.db.prepare(`
      UPDATE resources
      SET title = CASE WHEN ? = 1 THEN ? ELSE title END,
          description = CASE WHEN ? = 1 THEN ? ELSE description END,
          text_content = CASE WHEN ? = 1 THEN ? ELSE text_content END,
          url = CASE WHEN ? = 1 THEN ? ELSE url END,
          domain = CASE WHEN ? = 1 THEN ? ELSE domain END,
          metadata = CASE WHEN ? = 1 THEN ? ELSE metadata END,
          updated_at = ?
      WHERE id = ? AND deleted_at IS NULL
    `);

    this.moveStmt = this.db.prepare(`
      UPDATE resources
      SET workspace_id = ?,
          parent_node_id = ?,
          updated_at = ?
      WHERE id = ? AND deleted_at IS NULL
    `);

    this.reorderStmt = this.db.prepare(`
      UPDATE resources
      SET sort_order = ?,
          updated_at = ?
      WHERE id = ? AND deleted_at IS NULL
    `);

    this.softDeleteStmt = this.db.prepare(`
      UPDATE resources
      SET deleted_at = ?,
          updated_at = ?
      WHERE id = ? AND deleted_at IS NULL
    `);
  }

  public list(params: {
    workspaceId?: string | null;
    parentNodeId?: string | null;
  }): SqliteResource[] {
    let sql = 'SELECT * FROM resources WHERE deleted_at IS NULL';
    const queryParams: unknown[] = [];

    if (params.workspaceId !== undefined) {
      if (params.workspaceId === null) {
        sql += ' AND workspace_id IS NULL';
      } else {
        sql += ' AND workspace_id = ?';
        queryParams.push(params.workspaceId);
      }
    }

    if (params.parentNodeId !== undefined) {
      if (params.parentNodeId === null) {
        sql += ' AND parent_node_id IS NULL';
      } else {
        sql += ' AND parent_node_id = ?';
        queryParams.push(params.parentNodeId);
      }
    }

    sql += ' ORDER BY sort_order ASC, created_at ASC';
    const stmt = this.db.prepare(sql);
    return stmt.all(...queryParams) as SqliteResource[];
  }

  public get(id: string): SqliteResource | null {
    const row = this.getStmt.get(id);
    return (row as SqliteResource) || null;
  }

  public findByObjectOrId(idOrObjectId: string): SqliteResource | null {
    const row = this.findByObjectOrIdStmt.get(idOrObjectId, idOrObjectId);
    return (row as SqliteResource) || null;
  }

  public updateObjectId(id: string, objectId: string): void {
    this.updateObjectIdStmt.run(objectId, Date.now(), id);
  }

  private getMaxSortOrder(workspaceId: string | null, parentNodeId: string | null): number {
    const stmt = this.db.prepare(`
      SELECT coalesce(max(sort_order), 0) as max_sort 
      FROM resources 
      WHERE (workspace_id IS ? OR workspace_id = ?) 
        AND (parent_node_id IS ? OR parent_node_id = ?)
        AND deleted_at IS NULL
    `);
    const row = stmt.get(workspaceId, workspaceId, parentNodeId, parentNodeId) as { max_sort: number } | undefined;
    return (row?.max_sort || 0) + 1.0;
  }

  public saveUrl(data: {
    id?: string;
    userId: string;
    workspaceId?: string | null;
    parentNodeId?: string | null;
    url: string;
    title?: string;
    description?: string;
  }): SqliteResource {
    const id = data.id || crypto.randomUUID();
    const workspaceId = data.workspaceId ?? null;
    const parentNodeId = data.parentNodeId ?? null;
    const domain = extractDomain(data.url);
    const title = data.title || domain || 'Saved Link';
    const description = data.description ?? null;
    const sortOrder = this.getMaxSortOrder(workspaceId, parentNodeId);
    const now = Date.now();
    const metadataStr = JSON.stringify({ domain });

    const result = this.db.transaction(() => {
      this.insertStmt.run(
        id,
        data.userId,
        workspaceId,
        parentNodeId,
        'URL',
        title,
        description,
        data.url,
        null, // text_content
        null, // object_id
        domain,
        null, // mime_type
        metadataStr,
        sortOrder,
        now,
        now
      );

      this.outbox.recordOperation({
        userId: data.userId,
        entityType: 'resource',
        entityId: id,
        operation: 'CREATE',
        payload: {
          id,
          workspaceId,
          parentNodeId,
          type: 'URL',
          url: data.url,
          title,
          description,
        },
      });

      return {
        id,
        user_id: data.userId,
        workspace_id: workspaceId,
        parent_node_id: parentNodeId,
        type: 'URL' as const,
        title,
        description,
        url: data.url,
        text_content: null,
        object_id: null,
        domain,
        mime_type: null,
        metadata: metadataStr,
        sort_order: sortOrder,
        created_at: now,
        updated_at: now,
        deleted_at: null,
      };
    })();

    return result;
  }

  public saveText(data: {
    id?: string;
    userId: string;
    workspaceId?: string | null;
    parentNodeId?: string | null;
    title: string;
    content: string;
    description?: string | null;
  }): SqliteResource {
    const id = data.id || crypto.randomUUID();
    const workspaceId = data.workspaceId ?? null;
    const parentNodeId = data.parentNodeId ?? null;
    const description = data.description?.trim() || null;
    const sortOrder = this.getMaxSortOrder(workspaceId, parentNodeId);
    const now = Date.now();
    const metadataStr = JSON.stringify({});

    const result = this.db.transaction(() => {
      this.insertStmt.run(
        id,
        data.userId,
        workspaceId,
        parentNodeId,
        'TEXT',
        data.title.trim(),
        description,
        null,
        data.content,
        null,
        null,
        null,
        metadataStr,
        sortOrder,
        now,
        now
      );

      this.outbox.recordOperation({
        userId: data.userId,
        entityType: 'resource',
        entityId: id,
        operation: 'CREATE',
        payload: {
          id,
          workspaceId,
          parentNodeId,
          type: 'TEXT',
          title: data.title.trim(),
          description,
          content: data.content,
          textContent: data.content,
        },
      });

      return {
        id,
        user_id: data.userId,
        workspace_id: workspaceId,
        parent_node_id: parentNodeId,
        type: 'TEXT' as const,
        title: data.title.trim(),
        description,
        url: null,
        text_content: data.content,
        object_id: null,
        domain: null,
        mime_type: null,
        metadata: metadataStr,
        sort_order: sortOrder,
        created_at: now,
        updated_at: now,
        deleted_at: null,
      };
    })();

    return result;
  }

  public saveImage(data: {
    id?: string;
    userId: string;
    workspaceId?: string | null;
    parentNodeId?: string | null;
    title: string;
    description?: string | null;
    objectId: string;
    mimeType: string;
    url: string;
    metadata?: Record<string, unknown>;
  }): SqliteResource {
    const id = data.id || crypto.randomUUID();
    const workspaceId = data.workspaceId || null;
    const parentNodeId = data.parentNodeId ?? null;
    const sortOrder = this.getMaxSortOrder(workspaceId, parentNodeId);
    const now = Date.now();
    const metadataStr = JSON.stringify(data.metadata || {});

    const result = this.db.transaction(() => {
      this.insertStmt.run(
        id,
        data.userId,
        workspaceId,
        parentNodeId,
        'IMAGE',
        data.title.trim(),
        data.description ?? null,
        data.url,
        null, // text_content
        data.objectId,
        'media', // domain
        data.mimeType,
        metadataStr,
        sortOrder,
        now,
        now
      );

      this.outbox.recordOperation({
        userId: data.userId,
        entityType: 'resource',
        entityId: id,
        operation: 'CREATE',
        payload: {
          id,
          workspaceId,
          parentNodeId,
          type: 'IMAGE',
          title: data.title.trim(),
          description: data.description ?? null,
          url: data.url,
          objectId: data.objectId,
          mimeType: data.mimeType,
          metadata: data.metadata || {},
        },
      });

      return {
        id,
        user_id: data.userId,
        workspace_id: workspaceId,
        parent_node_id: parentNodeId,
        type: 'IMAGE' as const,
        title: data.title.trim(),
        description: data.description ?? null,
        url: data.url,
        text_content: null,
        object_id: data.objectId,
        domain: 'media',
        mime_type: data.mimeType,
        metadata: metadataStr,
        sort_order: sortOrder,
        created_at: now,
        updated_at: now,
        deleted_at: null,
      };
    })();

    return result;
  }

  public saveFile(data: {
    id?: string;
    userId: string;
    workspaceId?: string | null;
    parentNodeId?: string | null;
    title: string;
    description?: string | null;
    objectId: string;
    mimeType: string;
    url: string;
    metadata?: Record<string, unknown>;
  }): SqliteResource {
    const id = data.id || crypto.randomUUID();
    const workspaceId = data.workspaceId || null;
    const parentNodeId = data.parentNodeId ?? null;
    const sortOrder = this.getMaxSortOrder(workspaceId, parentNodeId);
    const now = Date.now();
    const metadataStr = JSON.stringify(data.metadata || {});

    const result = this.db.transaction(() => {
      this.insertStmt.run(
        id,
        data.userId,
        workspaceId,
        parentNodeId,
        'FILE',
        data.title.trim(),
        data.description ?? null,
        data.url,
        null, // text_content
        data.objectId,
        'document', // domain
        data.mimeType,
        metadataStr,
        sortOrder,
        now,
        now
      );

      this.outbox.recordOperation({
        userId: data.userId,
        entityType: 'resource',
        entityId: id,
        operation: 'CREATE',
        payload: {
          id,
          workspaceId,
          parentNodeId,
          type: 'FILE',
          title: data.title.trim(),
          description: data.description ?? null,
          url: data.url,
          objectId: data.objectId,
          mimeType: data.mimeType,
          metadata: data.metadata || {},
        },
      });

      return {
        id,
        user_id: data.userId,
        workspace_id: workspaceId,
        parent_node_id: parentNodeId,
        type: 'FILE' as const,
        title: data.title.trim(),
        description: data.description ?? null,
        url: data.url,
        text_content: null,
        object_id: data.objectId,
        domain: 'document',
        mime_type: data.mimeType,
        metadata: metadataStr,
        sort_order: sortOrder,
        created_at: now,
        updated_at: now,
        deleted_at: null,
      };
    })();

    return result;
  }

  public update(
    id: string,
    data: {
      title?: string;
      description?: string | null;
      content?: string;
      url?: string;
      metadata?: Record<string, unknown>;
    }
  ): SqliteResource | null {
    const existing = this.get(id);
    if (!existing) return null;

    const now = Date.now();
    const hasTitle = data.title !== undefined && data.title.trim().length > 0;
    const hasDesc = data.description !== undefined;
    const hasContent = data.content !== undefined;
    const hasUrl = data.url !== undefined;
    const hasMetadata = data.metadata !== undefined;

    const newTitle = hasTitle ? data.title!.trim() : null;
    const newDesc = hasDesc ? data.description! : null;
    const newContent = hasContent ? data.content! : null;
    const newUrl = hasUrl ? data.url! : null;
    const newDomain = hasUrl ? extractDomain(data.url!) : null;
    const newMetadata = hasMetadata ? (() => {
      let current: Record<string, unknown> = {};
      try {
        current = JSON.parse(existing.metadata || '{}');
      } catch {}
      return JSON.stringify({ ...current, ...data.metadata });
    })() : null;

    return this.db.transaction(() => {
      this.updateStmt.run(
        hasTitle ? 1 : 0,
        newTitle,
        hasDesc ? 1 : 0,
        newDesc,
        hasContent ? 1 : 0,
        newContent,
        hasUrl ? 1 : 0,
        newUrl,
        hasUrl ? 1 : 0,
        newDomain,
        hasMetadata ? 1 : 0,
        newMetadata,
        now,
        id
      );

      this.outbox.recordOperation({
        userId: existing.user_id,
        entityType: 'resource',
        entityId: id,
        operation: 'UPDATE',
        payload: {
          title: hasTitle ? newTitle : existing.title,
          description: hasDesc ? newDesc : existing.description,
          content: hasContent ? newContent : existing.text_content,
          url: hasUrl ? newUrl : existing.url,
          ...(hasMetadata && newMetadata ? { metadata: JSON.parse(newMetadata) } : {}),
        },
      });

      return this.get(id);
    })();
  }

  public move(id: string, workspaceId: string | null, parentNodeId: string | null): SqliteResource | null {
    const existing = this.get(id);
    if (!existing) return null;

    const now = Date.now();

    return this.db.transaction(() => {
      this.moveStmt.run(workspaceId, parentNodeId, now, id);

      this.outbox.recordOperation({
        userId: existing.user_id,
        entityType: 'resource',
        entityId: id,
        operation: 'MOVE',
        payload: { workspaceId, parentNodeId },
      });

      return {
        ...existing,
        workspace_id: workspaceId,
        parent_node_id: parentNodeId,
        updated_at: now,
      };
    })();
  }

  public reorder(id: string, sortOrder: number): boolean {
    const existing = this.get(id);
    if (!existing) return false;

    const now = Date.now();

    return this.db.transaction(() => {
      this.reorderStmt.run(sortOrder, now, id);

      this.outbox.recordOperation({
        userId: existing.user_id,
        entityType: 'resource',
        entityId: id,
        operation: 'REORDER',
        payload: { sortOrder },
      });

      return true;
    })();
  }

  public delete(id: string): boolean {
    const existing = this.get(id);
    if (!existing) return false;

    const now = Date.now();

    return this.db.transaction(() => {
      const info = this.softDeleteStmt.run(now, now, id);
      if (info.changes > 0) {
        this.outbox.recordOperation({
          userId: existing.user_id,
          entityType: 'resource',
          entityId: id,
          operation: 'DELETE',
          payload: { id },
        });
        return true;
      }
      return false;
    })();
  }
}
