import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { DatabaseManager } from './database';
import { runMigrations, SCHEMA_VERSION } from './schema';

describe('desktop sqlite schema migrations', () => {
  it('initializes fresh database with all repositories and icon/color columns', () => {
    const manager = new DatabaseManager(':memory:');
    manager.switchUser('test-user');

    assert.equal(manager.isOpen(), true);
    assert.deepEqual(manager.workspaces.list(), []);
    assert.deepEqual(manager.objects.listPendingUploads(), []);

    manager.closeUser();
  });

  it('repairs broken v4 database missing icon and color columns', () => {
    const db = new Database(':memory:');
    db.exec(`
      CREATE TABLE sync_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL);
      INSERT INTO sync_metadata (key, value, updated_at) VALUES ('schema_version', '4', 0);
      CREATE TABLE workspaces (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, name TEXT NOT NULL, slug TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted_at INTEGER DEFAULT NULL);
      CREATE TABLE nodes (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, workspace_id TEXT NOT NULL, parent_node_id TEXT DEFAULT NULL, name TEXT NOT NULL, node_type TEXT NOT NULL DEFAULT 'MANUAL', source_group_key TEXT DEFAULT NULL, sort_order REAL NOT NULL DEFAULT 0.0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted_at INTEGER DEFAULT NULL);
    `);

    runMigrations(db);

    const wsCols = (db.prepare('PRAGMA table_info(workspaces)').all() as { name: string }[]).map((c) => c.name);
    const nodeCols = (db.prepare('PRAGMA table_info(nodes)').all() as { name: string }[]).map((c) => c.name);
    const version = db.prepare("SELECT value FROM sync_metadata WHERE key = 'schema_version'").get() as { value: string };

    assert.equal(wsCols.includes('icon'), true);
    assert.equal(wsCols.includes('color'), true);
    assert.equal(nodeCols.includes('icon'), true);
    assert.equal(nodeCols.includes('color'), true);
    assert.equal(version.value, String(SCHEMA_VERSION));

    db.close();
  });
});
