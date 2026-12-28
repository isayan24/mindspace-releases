import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseManager } from './database';

describe('desktop sqlite regression fixes', () => {
  it('does not resurrect descendants of pending-delete or locally soft-deleted parents', () => {
    const manager = new DatabaseManager(':memory:');
    manager.switchUser('user-1');

    const ws = manager.workspaces.create({ userId: 'user-1', name: 'Main', slug: 'main' });
    const parent = manager.nodes.create({ userId: 'user-1', workspaceId: ws.id, name: 'Parent' });
    const child = manager.nodes.create({
      userId: 'user-1',
      workspaceId: ws.id,
      parentNodeId: parent.id,
      name: 'Child',
    });
    const res = manager.resources.saveUrl({
      userId: 'user-1',
      workspaceId: ws.id,
      parentNodeId: child.id,
      title: 'Example',
      url: 'https://example.com',
    });

    // Soft-deletes parent, child, and res locally; only enqueues DELETE node:parent
    assert.equal(manager.nodes.delete(parent.id), true);

    const nowIso = new Date().toISOString();
    manager.applyRemoteDeltas({
      nextCursor: nowIso,
      workspaces: { upserted: [], deletedIds: [] },
      nodes: {
        upserted: [
          {
            id: child.id,
            userId: 'user-1',
            workspaceId: ws.id,
            parentNodeId: parent.id,
            name: 'Child Resurrected',
            nodeType: 'MANUAL',
            sortOrder: 0,
            createdAt: nowIso,
            updatedAt: nowIso,
          },
        ],
        deletedIds: [],
      },
      resources: {
        upserted: [
          {
            id: res.id,
            userId: 'user-1',
            workspaceId: ws.id,
            parentNodeId: child.id,
            type: 'URL',
            title: 'Example Resurrected',
            url: 'https://example.com',
            sortOrder: 0,
            createdAt: nowIso,
            updatedAt: nowIso,
          },
        ],
        deletedIds: [],
      },
      annotations: { upserted: [], deletedIds: [] },
      scratchpads: { upserted: [], deletedIds: [] },
    });

    assert.equal(manager.nodes.get(child.id), null);
    assert.equal(manager.resources.get(res.id), null);

    manager.closeUser();
  });

  it('handles deep subtrees (>64 levels) and remote cycles without looping or truncating', () => {
    const manager = new DatabaseManager(':memory:');
    manager.switchUser('user-1');

    const ws1 = manager.workspaces.create({ userId: 'user-1', name: 'WS1', slug: 'ws1' });
    const ws2 = manager.workspaces.create({ userId: 'user-1', name: 'WS2', slug: 'ws2' });

    let prevId: string | null = null;
    const chainIds: string[] = [];
    for (let i = 0; i < 70; i++) {
      const node = manager.nodes.create({
        userId: 'user-1',
        workspaceId: ws1.id,
        parentNodeId: prevId,
        name: `L${i}`,
      });
      chainIds.push(node.id);
      prevId = node.id;
    }

    const leafId = chainIds[chainIds.length - 1]!;
    manager.nodes.move(chainIds[0]!, null, ws2.id);
    assert.equal(manager.nodes.get(leafId)?.workspace_id, ws2.id);

    // Inject a cycle directly (simulating remote pull with foreign_keys = OFF)
    const rawDb = (manager as any).db;
    rawDb.pragma('foreign_keys = OFF');
    rawDb.prepare('UPDATE nodes SET parent_node_id = ? WHERE id = ?').run(chainIds[1], chainIds[0]);
    rawDb.pragma('foreign_keys = ON');

    // Must terminate cleanly without infinite recursion (get() runs ancestorsStmt)
    const detail = manager.nodes.get(chainIds[0]!);
    assert.equal(Array.isArray(detail?.ancestors), true);

    assert.equal(manager.nodes.delete(chainIds[0]!), true);
    assert.equal(manager.nodes.get(leafId), null);

    manager.closeUser();
  });
});
