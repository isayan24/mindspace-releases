import type Database from 'better-sqlite3';

export const SCHEMA_VERSION = 6;

export function runMigrations(db: Database.Database): void {
  // Ensure metadata table exists first
  db.exec(`
    CREATE TABLE IF NOT EXISTS sync_metadata (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);

  const getVersionStmt = db.prepare('SELECT value FROM sync_metadata WHERE key = ?');
  const currentVersionRow = getVersionStmt.get('schema_version') as { value: string } | undefined;
  const currentVersion = currentVersionRow ? Number.parseInt(currentVersionRow.value, 10) : 0;

  if (currentVersion < 1) {
    db.transaction(() => {
      // 1. Workspaces
      db.exec(`
        CREATE TABLE IF NOT EXISTS workspaces (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          name TEXT NOT NULL,
          slug TEXT NOT NULL,
          icon TEXT DEFAULT NULL,
          color TEXT DEFAULT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          deleted_at INTEGER DEFAULT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_workspaces_user ON workspaces(user_id) WHERE deleted_at IS NULL;
        CREATE UNIQUE INDEX IF NOT EXISTS uq_workspaces_user_slug ON workspaces(user_id, slug) WHERE deleted_at IS NULL;
      `);

      // 2. Nodes (Containers)
      db.exec(`
        CREATE TABLE IF NOT EXISTS nodes (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          workspace_id TEXT NOT NULL,
          parent_node_id TEXT DEFAULT NULL,
          name TEXT NOT NULL,
          icon TEXT DEFAULT NULL,
          color TEXT DEFAULT NULL,
          node_type TEXT NOT NULL DEFAULT 'MANUAL',
          source_group_key TEXT DEFAULT NULL,
          sort_order REAL NOT NULL DEFAULT 0.0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          deleted_at INTEGER DEFAULT NULL,
          FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
          FOREIGN KEY (parent_node_id) REFERENCES nodes(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_nodes_parent ON nodes(workspace_id, parent_node_id, sort_order) WHERE deleted_at IS NULL;
        CREATE INDEX IF NOT EXISTS idx_nodes_user ON nodes(user_id) WHERE deleted_at IS NULL;
      `);

      // 3. Resources
      db.exec(`
        CREATE TABLE IF NOT EXISTS resources (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          workspace_id TEXT DEFAULT NULL,
          parent_node_id TEXT DEFAULT NULL,
          type TEXT NOT NULL,
          title TEXT NOT NULL,
          description TEXT DEFAULT NULL,
          url TEXT DEFAULT NULL,
          text_content TEXT DEFAULT NULL,
          object_id TEXT DEFAULT NULL,
          domain TEXT DEFAULT NULL,
          mime_type TEXT DEFAULT NULL,
          metadata TEXT NOT NULL DEFAULT '{}',
          sort_order REAL NOT NULL DEFAULT 0.0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          deleted_at INTEGER DEFAULT NULL,
          FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE,
          FOREIGN KEY (parent_node_id) REFERENCES nodes(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_resources_parent ON resources(workspace_id, parent_node_id, sort_order) WHERE deleted_at IS NULL;
        CREATE INDEX IF NOT EXISTS idx_resources_user ON resources(user_id) WHERE deleted_at IS NULL;
        CREATE INDEX IF NOT EXISTS idx_resources_type ON resources(type) WHERE deleted_at IS NULL;
      `);

      // 4. Objects (Binary Blobs)
      db.exec(`
        CREATE TABLE IF NOT EXISTS objects (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          storage_provider TEXT NOT NULL DEFAULT 's3',
          bucket TEXT NOT NULL,
          object_key TEXT NOT NULL,
          original_filename TEXT NOT NULL,
          mime_type TEXT NOT NULL,
          size_bytes INTEGER NOT NULL,
          checksum TEXT DEFAULT NULL,
          local_path TEXT DEFAULT NULL,
          upload_status TEXT NOT NULL DEFAULT 'LOCAL',
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_objects_user ON objects(user_id);
        CREATE INDEX IF NOT EXISTS idx_objects_status ON objects(upload_status);
      `);

      // 5. Transactional Outbox
      db.exec(`
        CREATE TABLE IF NOT EXISTS sync_outbox (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          entity_type TEXT NOT NULL,
          entity_id TEXT NOT NULL,
          operation TEXT NOT NULL,
          payload TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0,
          last_attempt_at INTEGER DEFAULT NULL,
          error_message TEXT DEFAULT NULL,
          status TEXT NOT NULL DEFAULT 'PENDING'
        );
        CREATE INDEX IF NOT EXISTS idx_sync_outbox_queue ON sync_outbox(status, created_at);
        CREATE INDEX IF NOT EXISTS idx_sync_outbox_entity ON sync_outbox(entity_type, entity_id);
        CREATE INDEX IF NOT EXISTS idx_sync_outbox_pending_deletes ON sync_outbox(entity_type, entity_id) WHERE operation = 'DELETE' AND status IN ('PENDING', 'FAILED');
      `);

      // 6. Annotations (Web Page Highlights)
      db.exec(`
        CREATE TABLE IF NOT EXISTS annotations (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          resource_id TEXT DEFAULT NULL,
          url TEXT NOT NULL,
          exact_text TEXT NOT NULL,
          prefix_text TEXT DEFAULT NULL,
          suffix_text TEXT DEFAULT NULL,
          dom_selector TEXT DEFAULT NULL,
          color TEXT NOT NULL DEFAULT 'yellow',
          note TEXT DEFAULT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          deleted_at INTEGER DEFAULT NULL,
          FOREIGN KEY (resource_id) REFERENCES resources(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_annotations_url ON annotations(user_id, url) WHERE deleted_at IS NULL;
        CREATE INDEX IF NOT EXISTS idx_annotations_resource ON annotations(resource_id) WHERE deleted_at IS NULL;
      `);

      // 7. Workspace Scratchpads
      db.exec(`
        CREATE TABLE IF NOT EXISTS workspace_scratchpads (
          id TEXT PRIMARY KEY,
          workspace_id TEXT UNIQUE NOT NULL,
          user_id TEXT NOT NULL,
          elements TEXT NOT NULL DEFAULT '[]',
          app_state TEXT NOT NULL DEFAULT '{}',
          files TEXT NOT NULL DEFAULT '{}',
          version INTEGER NOT NULL DEFAULT 1,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          deleted_at INTEGER DEFAULT NULL,
          FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_scratchpads_workspace ON workspace_scratchpads(workspace_id) WHERE deleted_at IS NULL;
        CREATE INDEX IF NOT EXISTS idx_scratchpads_user ON workspace_scratchpads(user_id) WHERE deleted_at IS NULL;
      `);

      // Update schema version
      const updateVersionStmt = db.prepare(`
        INSERT INTO sync_metadata (key, value, updated_at) 
        VALUES ('schema_version', ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `);
      updateVersionStmt.run(String(SCHEMA_VERSION), Date.now());
    })();
    return;
  }

  if (currentVersion < 2) {
    db.transaction(() => {
      // 6. Annotations migration for v2
      db.exec(`
        CREATE TABLE IF NOT EXISTS annotations (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          resource_id TEXT DEFAULT NULL,
          url TEXT NOT NULL,
          exact_text TEXT NOT NULL,
          prefix_text TEXT DEFAULT NULL,
          suffix_text TEXT DEFAULT NULL,
          dom_selector TEXT DEFAULT NULL,
          color TEXT NOT NULL DEFAULT 'yellow',
          note TEXT DEFAULT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          deleted_at INTEGER DEFAULT NULL,
          FOREIGN KEY (resource_id) REFERENCES resources(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_annotations_url ON annotations(user_id, url) WHERE deleted_at IS NULL;
        CREATE INDEX IF NOT EXISTS idx_annotations_resource ON annotations(resource_id) WHERE deleted_at IS NULL;
      `);

      const updateVersionStmt = db.prepare(`
        INSERT INTO sync_metadata (key, value, updated_at) 
        VALUES ('schema_version', ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `);
      updateVersionStmt.run('2', Date.now());
    })();
  }

  if (currentVersion < 3) {
    db.transaction(() => {
      // 7. Workspace Scratchpads migration for v3
      db.exec(`
        CREATE TABLE IF NOT EXISTS workspace_scratchpads (
          id TEXT PRIMARY KEY,
          workspace_id TEXT UNIQUE NOT NULL,
          user_id TEXT NOT NULL,
          elements TEXT NOT NULL DEFAULT '[]',
          app_state TEXT NOT NULL DEFAULT '{}',
          files TEXT NOT NULL DEFAULT '{}',
          version INTEGER NOT NULL DEFAULT 1,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          deleted_at INTEGER DEFAULT NULL,
          FOREIGN KEY (workspace_id) REFERENCES workspaces(id) ON DELETE CASCADE
        );
        CREATE INDEX IF NOT EXISTS idx_scratchpads_workspace ON workspace_scratchpads(workspace_id) WHERE deleted_at IS NULL;
        CREATE INDEX IF NOT EXISTS idx_scratchpads_user ON workspace_scratchpads(user_id) WHERE deleted_at IS NULL;
      `);

      const updateVersionStmt = db.prepare(`
        INSERT INTO sync_metadata (key, value, updated_at) 
        VALUES ('schema_version', ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `);
      updateVersionStmt.run('3', Date.now());
    })();
  }

  if (currentVersion < 5) {
    db.transaction(() => {
      const wsCols = db.prepare('PRAGMA table_info(workspaces)').all() as { name: string }[];
      if (!wsCols.some((c) => c.name === 'icon')) {
        db.exec('ALTER TABLE workspaces ADD COLUMN icon TEXT DEFAULT NULL;');
      }
      if (!wsCols.some((c) => c.name === 'color')) {
        db.exec('ALTER TABLE workspaces ADD COLUMN color TEXT DEFAULT NULL;');
      }

      const nodeCols = db.prepare('PRAGMA table_info(nodes)').all() as { name: string }[];
      if (!nodeCols.some((c) => c.name === 'icon')) {
        db.exec('ALTER TABLE nodes ADD COLUMN icon TEXT DEFAULT NULL;');
      }
      if (!nodeCols.some((c) => c.name === 'color')) {
        db.exec('ALTER TABLE nodes ADD COLUMN color TEXT DEFAULT NULL;');
      }

      const updateVersionStmt = db.prepare(`
        INSERT INTO sync_metadata (key, value, updated_at) 
        VALUES ('schema_version', ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `);
      updateVersionStmt.run('5', Date.now());
    })();
  }

  if (currentVersion < 6) {
    db.transaction(() => {
      const hasOutboxTable = db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sync_outbox'")
        .get();
      if (hasOutboxTable) {
        db.exec(`
          CREATE INDEX IF NOT EXISTS idx_sync_outbox_entity ON sync_outbox(entity_type, entity_id);
          CREATE INDEX IF NOT EXISTS idx_sync_outbox_pending_deletes ON sync_outbox(entity_type, entity_id) WHERE operation = 'DELETE' AND status IN ('PENDING', 'FAILED');
        `);
      }

      const updateVersionStmt = db.prepare(`
        INSERT INTO sync_metadata (key, value, updated_at)
        VALUES ('schema_version', ?, ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
      `);
      updateVersionStmt.run(String(SCHEMA_VERSION), Date.now());
    })();
  }
}
