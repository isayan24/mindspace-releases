import type Database from 'better-sqlite3';
import crypto from 'node:crypto';
import type { SqliteWorkspace } from '../types';
import type { OutboxRepository } from './outbox.repo';

function slugify(text: string): string {
  return text
    .toLowerCase()
    .trim()
    .replace(/[^\w\s-]/g, '')
    .replace(/[\s_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export class WorkspacesRepository {
  private listStmt: Database.Statement;
  private getStmt: Database.Statement;
  private insertStmt: Database.Statement;
  private updateStmt: Database.Statement;
  private softDeleteStmt: Database.Statement;

  constructor(
    private db: Database.Database,
    private outbox: OutboxRepository
  ) {
    this.listStmt = this.db.prepare(`
      SELECT 
        w.*,
        (SELECT COUNT(*) FROM nodes n WHERE n.workspace_id = w.id AND n.deleted_at IS NULL) as node_count,
        (SELECT COUNT(*) FROM resources r WHERE r.workspace_id = w.id AND r.deleted_at IS NULL) as resource_count
      FROM workspaces w
      WHERE w.deleted_at IS NULL
      ORDER BY w.created_at ASC
    `);

    this.getStmt = this.db.prepare(`
      SELECT 
        w.*,
        (SELECT COUNT(*) FROM nodes n WHERE n.workspace_id = w.id AND n.deleted_at IS NULL) as node_count,
        (SELECT COUNT(*) FROM resources r WHERE r.workspace_id = w.id AND r.deleted_at IS NULL) as resource_count
      FROM workspaces w
      WHERE w.id = ? AND w.deleted_at IS NULL
    `);

    this.insertStmt = this.db.prepare(`
      INSERT INTO workspaces (id, user_id, name, slug, icon, color, created_at, updated_at, deleted_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)
    `);

    this.updateStmt = this.db.prepare(`
      UPDATE workspaces
      SET name = coalesce(?, name),
          slug = coalesce(?, slug),
          icon = CASE WHEN ? = 1 THEN ? ELSE icon END,
          color = CASE WHEN ? = 1 THEN ? ELSE color END,
          updated_at = ?
      WHERE id = ? AND deleted_at IS NULL
    `);

    this.softDeleteStmt = this.db.prepare(`
      UPDATE workspaces
      SET deleted_at = ?,
          updated_at = ?
      WHERE id = ? AND deleted_at IS NULL
    `);
  }

  public list(): SqliteWorkspace[] {
    return this.listStmt.all() as SqliteWorkspace[];
  }

  public get(id: string): SqliteWorkspace | null {
    const row = this.getStmt.get(id);
    return (row as SqliteWorkspace) || null;
  }

  public create(data: {
    id?: string;
    userId: string;
    name: string;
    slug?: string;
    icon?: string | null;
    color?: string | null;
  }): SqliteWorkspace {
    const id = data.id || crypto.randomUUID();
    const slug = data.slug || slugify(data.name) || `workspace-${Date.now()}`;
    const icon = data.icon ?? null;
    const color = data.color ?? null;
    const now = Date.now();

    const result = this.db.transaction(() => {
      this.insertStmt.run(id, data.userId, data.name, slug, icon, color, now, now);

      this.outbox.recordOperation({
        userId: data.userId,
        entityType: 'workspace',
        entityId: id,
        operation: 'CREATE',
        payload: { id, name: data.name, slug, icon, color },
      });

      return {
        id,
        user_id: data.userId,
        name: data.name,
        slug,
        icon,
        color,
        created_at: now,
        updated_at: now,
        deleted_at: null,
        node_count: 0,
        resource_count: 0,
      };
    })();

    return result;
  }

  public update(
    id: string,
    data: { name?: string; slug?: string; icon?: string | null; color?: string | null }
  ): SqliteWorkspace | null {
    const existing = this.get(id);
    if (!existing) return null;

    const now = Date.now();
    const newName = data.name !== undefined ? data.name : null;
    const newSlug = data.slug !== undefined ? data.slug : (data.name ? slugify(data.name) : null);
    const hasIcon = data.icon !== undefined ? 1 : 0;
    const newIcon = data.icon ?? null;
    const hasColor = data.color !== undefined ? 1 : 0;
    const newColor = data.color ?? null;

    const result = this.db.transaction(() => {
      this.updateStmt.run(newName, newSlug, hasIcon, newIcon, hasColor, newColor, now, id);

      const outboxPayload: Record<string, unknown> = {
        name: newName || existing.name,
        slug: newSlug || existing.slug,
      };
      if (hasIcon) outboxPayload.icon = newIcon;
      if (hasColor) outboxPayload.color = newColor;

      this.outbox.recordOperation({
        userId: existing.user_id,
        entityType: 'workspace',
        entityId: id,
        operation: 'UPDATE',
        payload: outboxPayload,
      });

      return this.get(id);
    })();

    return result;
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
          entityType: 'workspace',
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
