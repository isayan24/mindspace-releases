import type Database from 'better-sqlite3';
import crypto from 'node:crypto';
import type { SqliteNode, NodeDetailResult } from '../types';
import type { OutboxRepository } from './outbox.repo';

export class NodesRepository {
  private listStmt: Database.Statement;
  private getStmt: Database.Statement;
  private insertStmt: Database.Statement;
  private updateStmt: Database.Statement;
  private moveStmt: Database.Statement;
  private reorderStmt: Database.Statement;
  private softDeleteStmt: Database.Statement;
  private maxSortOrderStmt: Database.Statement;
  private ancestorsStmt: Database.Statement;
  private childrenStmt: Database.Statement;
  private checkCycleStmt: Database.Statement;

  constructor(
    private db: Database.Database,
    private outbox: OutboxRepository
  ) {
    this.listStmt = this.db.prepare(`
      SELECT 
        n.*,
        (SELECT COUNT(*) FROM nodes c WHERE c.parent_node_id = n.id AND c.deleted_at IS NULL) as children_count,
        (SELECT COUNT(*) FROM resources r WHERE r.parent_node_id = n.id AND r.deleted_at IS NULL) as resource_count
      FROM nodes n
      WHERE n.workspace_id = ? AND n.deleted_at IS NULL
      ORDER BY n.sort_order ASC, n.created_at ASC
    `);

    this.getStmt = this.db.prepare(`
      SELECT 
        n.*,
        w.name as workspace_name,
        w.slug as workspace_slug,
        (SELECT COUNT(*) FROM nodes c WHERE c.parent_node_id = n.id AND c.deleted_at IS NULL) as children_count,
        (SELECT COUNT(*) FROM resources r WHERE r.parent_node_id = n.id AND r.deleted_at IS NULL) as resource_count
      FROM nodes n
      JOIN workspaces w ON w.id = n.workspace_id
      WHERE n.id = ? AND n.deleted_at IS NULL
    `);

    this.childrenStmt = this.db.prepare(`
      SELECT 
        n.*,
        (SELECT COUNT(*) FROM nodes c WHERE c.parent_node_id = n.id AND c.deleted_at IS NULL) as children_count,
        (SELECT COUNT(*) FROM resources r WHERE r.parent_node_id = n.id AND r.deleted_at IS NULL) as resource_count
      FROM nodes n
      WHERE n.parent_node_id = ? AND n.deleted_at IS NULL
      ORDER BY n.sort_order ASC, n.created_at ASC
    `);

    // Recursive CTE to query ancestors from leaf to root
    this.ancestorsStmt = this.db.prepare(`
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

    // Recursive CTE to detect cycle: checks if destinationParentId is a descendant of targetNodeId
    this.checkCycleStmt = this.db.prepare(`
      WITH RECURSIVE descendants AS (
        SELECT id FROM nodes WHERE parent_node_id = ? AND deleted_at IS NULL
        UNION ALL
        SELECT n.id FROM nodes n
        JOIN descendants d ON n.parent_node_id = d.id
        WHERE n.deleted_at IS NULL
      )
      SELECT 1 FROM descendants WHERE id = ? LIMIT 1;
    `);

    this.maxSortOrderStmt = this.db.prepare(`
      SELECT coalesce(max(sort_order), 0) as max_sort 
      FROM nodes 
      WHERE workspace_id = ? AND (parent_node_id IS ? OR (parent_node_id = ?)) AND deleted_at IS NULL
    `);

    this.insertStmt = this.db.prepare(`
      INSERT INTO nodes (id, user_id, workspace_id, parent_node_id, name, icon, color, node_type, source_group_key, sort_order, created_at, updated_at, deleted_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
    `);

    this.updateStmt = this.db.prepare(`
      UPDATE nodes
      SET name = coalesce(?, name),
          icon = CASE WHEN ? = 1 THEN ? ELSE icon END,
          color = CASE WHEN ? = 1 THEN ? ELSE color END,
          updated_at = ?
      WHERE id = ? AND deleted_at IS NULL
    `);

    this.moveStmt = this.db.prepare(`
      UPDATE nodes
      SET parent_node_id = ?,
          workspace_id = coalesce(?, workspace_id),
          updated_at = ?
      WHERE id = ? AND deleted_at IS NULL
    `);

    this.reorderStmt = this.db.prepare(`
      UPDATE nodes
      SET sort_order = ?,
          updated_at = ?
      WHERE id = ? AND deleted_at IS NULL
    `);

    this.softDeleteStmt = this.db.prepare(`
      UPDATE nodes
      SET deleted_at = ?,
          updated_at = ?
      WHERE id = ? AND deleted_at IS NULL
    `);
  }

  public list(workspaceId: string): SqliteNode[] {
    return this.listStmt.all(workspaceId) as SqliteNode[];
  }

  public get(id: string): NodeDetailResult | null {
    const raw = this.getStmt.get(id) as (SqliteNode & { workspace_name: string; workspace_slug: string }) | undefined;
    if (!raw) return null;

    const children = this.childrenStmt.all(id) as SqliteNode[];
    const ancestors = this.ancestorsStmt.all(id) as Array<{ id: string; name: string }>;

    return {
      ...raw,
      workspace: {
        id: raw.workspace_id,
        name: raw.workspace_name,
        slug: raw.workspace_slug,
      },
      children,
      ancestors,
    };
  }

  public create(data: {
    id?: string;
    userId: string;
    workspaceId: string;
    parentNodeId?: string | null;
    name: string;
    icon?: string | null;
    color?: string | null;
    nodeType?: 'MANUAL' | 'SOURCE_GROUP';
    sourceGroupKey?: string | null;
    sortOrder?: number;
  }): SqliteNode {
    const id = data.id || crypto.randomUUID();
    const parentNodeId = data.parentNodeId ?? null;
    const nodeType = data.nodeType || 'MANUAL';
    const sourceGroupKey = data.sourceGroupKey ?? null;
    const icon = data.icon ?? null;
    const color = data.color ?? null;
    const now = Date.now();

    let sortOrder = data.sortOrder;
    if (sortOrder === undefined) {
      const maxRow = this.maxSortOrderStmt.get(data.workspaceId, parentNodeId, parentNodeId) as { max_sort: number } | undefined;
      sortOrder = (maxRow?.max_sort || 0) + 1.0;
    }

    const result = this.db.transaction(() => {
      this.insertStmt.run(
        id,
        data.userId,
        data.workspaceId,
        parentNodeId,
        data.name.trim(),
        icon,
        color,
        nodeType,
        sourceGroupKey,
        sortOrder,
        now,
        now
      );

      this.outbox.recordOperation({
        userId: data.userId,
        entityType: 'node',
        entityId: id,
        operation: 'CREATE',
        payload: {
          id,
          workspaceId: data.workspaceId,
          parentNodeId,
          name: data.name.trim(),
          icon,
          color,
          nodeType,
          sourceGroupKey,
          sortOrder,
        },
      });

      return {
        id,
        user_id: data.userId,
        workspace_id: data.workspaceId,
        parent_node_id: parentNodeId,
        name: data.name.trim(),
        icon,
        color,
        node_type: nodeType,
        source_group_key: sourceGroupKey,
        sort_order: sortOrder,
        created_at: now,
        updated_at: now,
        deleted_at: null,
        children_count: 0,
        resource_count: 0,
      };
    })();

    return result;
  }

  public update(
    id: string,
    data: string | { name?: string; icon?: string | null; color?: string | null },
  ): SqliteNode | null {
    const existing = this.get(id);
    if (!existing) return null;

    const input = typeof data === 'string' ? { name: data } : data;
    const now = Date.now();
    const cleanName = input.name !== undefined ? input.name.trim() : null;
    const hasIcon = input.icon !== undefined ? 1 : 0;
    const newIcon = input.icon ?? null;
    const hasColor = input.color !== undefined ? 1 : 0;
    const newColor = input.color ?? null;

    const result = this.db.transaction(() => {
      this.updateStmt.run(cleanName, hasIcon, newIcon, hasColor, newColor, now, id);

      const outboxPayload: Record<string, unknown> = {};
      if (cleanName !== null) outboxPayload.name = cleanName;
      if (hasIcon) outboxPayload.icon = newIcon;
      if (hasColor) outboxPayload.color = newColor;

      this.outbox.recordOperation({
        userId: existing.user_id,
        entityType: 'node',
        entityId: id,
        operation: 'UPDATE',
        payload: outboxPayload,
      });

      return {
        ...existing,
        name: cleanName ?? existing.name,
        icon: hasIcon ? newIcon : existing.icon,
        color: hasColor ? newColor : existing.color,
        updated_at: now,
      };
    })();

    return result;
  }

  public move(id: string, parentNodeId: string | null, workspaceId?: string): SqliteNode {
    const existing = this.get(id);
    if (!existing) {
      throw new Error(`Node not found: ${id}`);
    }

    // 1. Cannot move into itself
    if (parentNodeId === id) {
      throw new Error('Cycle detected: Cannot move container into itself');
    }

    // 2. Cannot move into a descendant (cycle detection via recursive CTE)
    if (parentNodeId !== null) {
      const cycleCheck = this.checkCycleStmt.get(id, parentNodeId);
      if (cycleCheck) {
        throw new Error('Cycle detected: Destination container is a child/descendant of the target container');
      }
    }

    const now = Date.now();
    const targetWorkspaceId = workspaceId || existing.workspace_id;

    // 3. Validate target parent exists, is active, and belongs to targetWorkspaceId
    if (parentNodeId !== null) {
      const parent = this.get(parentNodeId);
      if (!parent) {
        throw new Error(`Destination container not found: ${parentNodeId}`);
      }
      if (parent.workspace_id !== targetWorkspaceId) {
        throw new Error('Destination container does not belong to the target workspace');
      }
    }

    return this.db.transaction(() => {
      const isCrossWorkspace = targetWorkspaceId !== existing.workspace_id;
      this.moveStmt.run(parentNodeId, targetWorkspaceId, now, id);

      if (isCrossWorkspace) {
        // Use subquery instead of IN (?,?,...) to avoid SQLite bind-parameter limits on large subtrees
        this.db
          .prepare(`
            WITH RECURSIVE subtree(id, depth) AS (
              SELECT id, 0 FROM nodes WHERE id = ? AND user_id = ? AND deleted_at IS NULL
              UNION ALL
              SELECT n.id, s.depth + 1 FROM nodes n
              JOIN subtree s ON n.parent_node_id = s.id
              WHERE n.user_id = ? AND n.deleted_at IS NULL AND s.depth < 64
            )
            UPDATE nodes SET workspace_id = ?, updated_at = ?
            WHERE user_id = ? AND deleted_at IS NULL AND id IN (SELECT id FROM subtree WHERE id != ?)
          `)
          .run(id, existing.user_id, existing.user_id, targetWorkspaceId, now, existing.user_id, id);

        this.db
          .prepare(`
            WITH RECURSIVE subtree(id, depth) AS (
              SELECT id, 0 FROM nodes WHERE id = ? AND user_id = ? AND deleted_at IS NULL
              UNION ALL
              SELECT n.id, s.depth + 1 FROM nodes n
              JOIN subtree s ON n.parent_node_id = s.id
              WHERE n.user_id = ? AND n.deleted_at IS NULL AND s.depth < 64
            )
            UPDATE resources SET workspace_id = ?, updated_at = ?
            WHERE user_id = ? AND deleted_at IS NULL AND parent_node_id IN (SELECT id FROM subtree)
          `)
          .run(id, existing.user_id, existing.user_id, targetWorkspaceId, now, existing.user_id);
      }

      this.outbox.recordOperation({
        userId: existing.user_id,
        entityType: 'node',
        entityId: id,
        operation: 'MOVE',
        payload: {
          parentNodeId,
          workspaceId: targetWorkspaceId,
        },
      });

      return {
        ...existing,
        parent_node_id: parentNodeId,
        workspace_id: targetWorkspaceId,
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
        entityType: 'node',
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
      this.db
        .prepare(`
          WITH RECURSIVE subtree(id, depth) AS (
            SELECT id, 0 FROM nodes WHERE id = ? AND user_id = ?
            UNION ALL
            SELECT n.id, s.depth + 1 FROM nodes n
            JOIN subtree s ON n.parent_node_id = s.id
            WHERE n.user_id = ? AND s.depth < 64
          )
          UPDATE nodes SET deleted_at = ?, updated_at = ?
          WHERE user_id = ? AND deleted_at IS NULL AND id IN (SELECT id FROM subtree)
        `)
        .run(id, existing.user_id, existing.user_id, now, now, existing.user_id);
      this.db
        .prepare(`
          WITH RECURSIVE subtree(id, depth) AS (
            SELECT id, 0 FROM nodes WHERE id = ? AND user_id = ?
            UNION ALL
            SELECT n.id, s.depth + 1 FROM nodes n
            JOIN subtree s ON n.parent_node_id = s.id
            WHERE n.user_id = ? AND s.depth < 64
          )
          UPDATE resources SET deleted_at = ?, updated_at = ?
          WHERE user_id = ? AND deleted_at IS NULL AND parent_node_id IN (SELECT id FROM subtree)
        `)
        .run(id, existing.user_id, existing.user_id, now, now, existing.user_id);

      if (info.changes > 0) {
        this.outbox.recordOperation({
          userId: existing.user_id,
          entityType: 'node',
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
