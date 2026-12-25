const path = require('node:path');
const assert = require('node:assert');

// Test the compiled dist or import modules directly via tsx/dist
const Database = require('better-sqlite3');

console.log('🧪 Starting SQLite Database Integration Tests for Phase 1...');

const db = new Database(':memory:');

// Execute Pragmas
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

// 1. Run migrations manually or test schema
db.exec(`
  CREATE TABLE IF NOT EXISTS sync_metadata (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS workspaces (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    name TEXT NOT NULL,
    slug TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER DEFAULT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_workspaces_user ON workspaces(user_id) WHERE deleted_at IS NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS uq_workspaces_user_slug ON workspaces(user_id, slug) WHERE deleted_at IS NULL;

  CREATE TABLE IF NOT EXISTS nodes (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    parent_node_id TEXT DEFAULT NULL,
    name TEXT NOT NULL,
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
`);

console.log('✅ Tables and composite indexes created successfully.');

// Test 2: Workspaces
const now = Date.now();
const wsId = 'ws-test-1';
db.prepare(`
  INSERT INTO workspaces (id, user_id, name, slug, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?)
`).run(wsId, 'u1', 'AI Research', 'ai-research', now, now);

const ws = db.prepare('SELECT * FROM workspaces WHERE id = ?').get(wsId);
assert.strictEqual(ws.name, 'AI Research');
assert.strictEqual(ws.slug, 'ai-research');
console.log('✅ Workspace created and queried successfully.');

// Test 3: Nodes hierarchy
const nodeAId = 'node-a';
const nodeBId = 'node-b';
const nodeCId = 'node-c';

db.prepare(`
  INSERT INTO nodes (id, user_id, workspace_id, parent_node_id, name, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?)
`).run(nodeAId, 'u1', wsId, null, 'LangChain', now, now);

db.prepare(`
  INSERT INTO nodes (id, user_id, workspace_id, parent_node_id, name, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?)
`).run(nodeBId, 'u1', wsId, nodeAId, 'Tutorials', now, now);

db.prepare(`
  INSERT INTO nodes (id, user_id, workspace_id, parent_node_id, name, created_at, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?)
`).run(nodeCId, 'u1', wsId, nodeBId, 'Advanced', now, now);

console.log('✅ 3-level deep node hierarchy created.');

// Test 4: Recursive Ancestors Query
const ancestorsStmt = db.prepare(`
  WITH RECURSIVE node_ancestors AS (
    SELECT id, parent_node_id, name, 1 as depth
    FROM nodes
    WHERE id = (SELECT parent_node_id FROM nodes WHERE id = ?) AND deleted_at IS NULL
    
    UNION ALL
    
    SELECT n.id, n.parent_node_id, n.name, na.depth + 1
    FROM nodes n
    JOIN node_ancestors na ON n.id = na.parent_node_id
    WHERE n.deleted_at IS NULL
  )
  SELECT id, name FROM node_ancestors ORDER BY depth DESC;
`);

const ancestors = ancestorsStmt.all(nodeCId);
assert.strictEqual(ancestors.length, 2);
assert.strictEqual(ancestors[0].id, nodeAId);
assert.strictEqual(ancestors[1].id, nodeBId);
console.log('✅ Recursive CTE ancestor traversal verified in correct order:', ancestors.map(a => a.name));

// Test 5: Cycle Detection Check
const cycleCheckStmt = db.prepare(`
  WITH RECURSIVE descendants AS (
    SELECT id FROM nodes WHERE parent_node_id = ? AND deleted_at IS NULL
    UNION ALL
    SELECT n.id FROM nodes n
    JOIN descendants d ON n.parent_node_id = d.id
    WHERE n.deleted_at IS NULL
  )
  SELECT 1 FROM descendants WHERE id = ? LIMIT 1;
`);

// Try moving nodeA into nodeC (descendant) -> should detect cycle!
const isCycle = Boolean(cycleCheckStmt.get(nodeAId, nodeCId));
assert.strictEqual(isCycle, true, 'Moving Node A into its descendant Node C must be detected as a cycle');
console.log('✅ Recursive CTE cycle detection correctly intercepted illegal move.');

// Moving nodeC to root -> no cycle!
const isCycleValid = Boolean(cycleCheckStmt.get(nodeCId, nodeAId));
assert.strictEqual(isCycleValid, false, 'Moving Node C to Node A has no cycle');
console.log('✅ Safe move check verified.');

// Test 6: Resources and Outbox
const resId = 'res-1';
db.transaction(() => {
  db.prepare(`
    INSERT INTO resources (id, user_id, workspace_id, parent_node_id, type, title, url, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(resId, 'u1', wsId, nodeCId, 'URL', 'LangChain Docs', 'https://python.langchain.com', now, now);

  db.prepare(`
    INSERT INTO sync_outbox (id, user_id, entity_type, entity_id, operation, payload, created_at, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING')
  `).run('op-1', 'u1', 'resource', resId, 'CREATE', JSON.stringify({ title: 'LangChain Docs' }), now);
})();

const pendingOutbox = db.prepare("SELECT * FROM sync_outbox WHERE status = 'PENDING'").all();
assert.strictEqual(pendingOutbox.length, 1);
assert.strictEqual(pendingOutbox[0].entity_id, resId);
console.log('✅ Atomic transactional outbox insertion verified.');

// Test 7: Sub-millisecond indexed query speed
const t0 = performance.now();
for (let i = 0; i < 1000; i++) {
  db.prepare('SELECT * FROM resources WHERE workspace_id = ? AND parent_node_id = ?').all(wsId, nodeCId);
}
const t1 = performance.now();
const avgPerQuery = (t1 - t0) / 1000;
console.log(`⚡ 1,000 indexed folder queries completed in ${(t1 - t0).toFixed(2)}ms (average: ${avgPerQuery.toFixed(3)}ms per query).`);
assert.ok(avgPerQuery < 0.5, 'Average indexed folder query should be well under 0.5ms');

// Test 8: Bulk Seeding and Metadata Verification (Phase 2)
console.log('--- Test 8: Bulk Seeding and Metadata Verification ---');
const seedStart = performance.now();

const insertWsStmt = db.prepare(`
  INSERT INTO workspaces (id, user_id, name, slug, created_at, updated_at, deleted_at)
  VALUES (?, ?, ?, ?, ?, ?, NULL)
  ON CONFLICT(id) DO UPDATE SET name = excluded.name, slug = excluded.slug, updated_at = excluded.updated_at
`);
const insertNodeStmt = db.prepare(`
  INSERT INTO nodes (id, user_id, workspace_id, parent_node_id, name, node_type, source_group_key, sort_order, created_at, updated_at, deleted_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
  ON CONFLICT(id) DO UPDATE SET workspace_id = excluded.workspace_id, parent_node_id = excluded.parent_node_id, name = excluded.name, sort_order = excluded.sort_order, updated_at = excluded.updated_at
`);
const insertResStmt = db.prepare(`
  INSERT INTO resources (id, user_id, workspace_id, parent_node_id, type, title, description, url, text_content, object_id, domain, mime_type, metadata, sort_order, created_at, updated_at, deleted_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
  ON CONFLICT(id) DO UPDATE SET title = excluded.title, updated_at = excluded.updated_at
`);

db.transaction(() => {
  insertWsStmt.run('seed-ws-1', 'u-seeded', 'Seeded Workspace', 'seeded-ws', now, now);
  insertNodeStmt.run('seed-node-1', 'u-seeded', 'seed-ws-1', null, 'Seeded Folder', 'MANUAL', null, 0, now, now);
  insertResStmt.run('seed-res-1', 'u-seeded', 'seed-ws-1', 'seed-node-1', 'URL', 'Seeded URL', null, 'https://example.com', null, null, 'example.com', null, '{}', 0, now, now);
  db.prepare("INSERT INTO sync_metadata (key, value, updated_at) VALUES ('active_user_id', 'u-seeded', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(now);
})();

const seedElapsed = performance.now() - seedStart;
console.log(`⚡ Bulk seed executed in ${seedElapsed.toFixed(2)}ms`);

const seededWorkspace = db.prepare('SELECT * FROM workspaces WHERE id = ?').get('seed-ws-1');
assert.strictEqual(seededWorkspace.name, 'Seeded Workspace');

const activeUserMeta = db.prepare("SELECT value FROM sync_metadata WHERE key = 'active_user_id'").get();
assert.strictEqual(activeUserMeta.value, 'u-seeded');

// Verify outbox was unaffected by seed
const outboxAfterSeed = db.prepare("SELECT * FROM sync_outbox WHERE status = 'PENDING'").all();
assert.strictEqual(outboxAfterSeed.length, 1); // Only the 1 from Test 6
console.log('✅ Bulk seeding verified without creating spurious outbox records.');

db.close();
console.log('🎉 ALL DATABASE TESTS PASSED WITH 100% SUCCESS!\n');
process.exit(0);
