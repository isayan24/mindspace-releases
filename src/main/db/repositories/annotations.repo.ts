import type Database from 'better-sqlite3';
import crypto from 'node:crypto';
import type { SqliteAnnotation } from '../types';
import type { OutboxRepository } from './outbox.repo';

export interface CreateAnnotationInput {
  id?: string;
  resourceId?: string | null;
  url: string;
  exactText: string;
  prefixText?: string | null;
  suffixText?: string | null;
  domSelector?: string | null;
  color?: string;
  note?: string | null;
}

export interface UpdateAnnotationInput {
  color?: string;
  note?: string | null;
  resourceId?: string | null;
}

export class AnnotationsRepository {
  private listByUrlStmt: Database.Statement;
  private listByResourceStmt: Database.Statement;
  private getStmt: Database.Statement;
  private insertStmt: Database.Statement;
  private updateStmt: Database.Statement;
  private softDeleteStmt: Database.Statement;
  private linkToResourceStmt: Database.Statement;

  constructor(
    private db: Database.Database,
    private outbox: OutboxRepository
  ) {
    this.listByUrlStmt = this.db.prepare(`
      SELECT * FROM annotations
      WHERE (url = ? OR url = ? OR url = ?) AND deleted_at IS NULL
      ORDER BY created_at ASC
    `);

    this.listByResourceStmt = this.db.prepare(`
      SELECT * FROM annotations
      WHERE resource_id = ? AND deleted_at IS NULL
      ORDER BY created_at ASC
    `);

    this.getStmt = this.db.prepare(`
      SELECT * FROM annotations
      WHERE id = ? AND deleted_at IS NULL
    `);

    this.insertStmt = this.db.prepare(`
      INSERT INTO annotations (
        id, user_id, resource_id, url, exact_text, prefix_text, suffix_text,
        dom_selector, color, note, created_at, updated_at, deleted_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
    `);

    this.updateStmt = this.db.prepare(`
      UPDATE annotations
      SET color = CASE WHEN ? = 1 THEN ? ELSE color END,
          note = CASE WHEN ? = 1 THEN ? ELSE note END,
          resource_id = CASE WHEN ? = 1 THEN ? ELSE resource_id END,
          updated_at = ?
      WHERE id = ? AND deleted_at IS NULL
    `);

    this.softDeleteStmt = this.db.prepare(`
      UPDATE annotations
      SET deleted_at = ?,
          updated_at = ?
      WHERE id = ? AND deleted_at IS NULL
    `);

    this.linkToResourceStmt = this.db.prepare(`
      UPDATE annotations
      SET resource_id = ?,
          updated_at = ?
      WHERE id = ? AND resource_id IS NULL AND deleted_at IS NULL
    `);
  }

  private mapRow(r: any): SqliteAnnotation {
    if (!r) return r;
    return {
      ...r,
      exactText: r.exact_text,
      prefixText: r.prefix_text,
      suffixText: r.suffix_text,
      domSelector: r.dom_selector,
      resourceId: r.resource_id,
      userId: r.user_id,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      deletedAt: r.deleted_at,
    } as any;
  }

  public listByUrl(url: string): SqliteAnnotation[] {
    const cleanUrl = url.split('#')[0] || url;
    const withSlash = cleanUrl.endsWith('/') ? cleanUrl : cleanUrl + '/';
    const withoutSlash = cleanUrl.endsWith('/') ? cleanUrl.slice(0, -1) : cleanUrl;
    const rows = this.listByUrlStmt.all(url, withSlash, withoutSlash) as any[];
    return rows.map((r) => this.mapRow(r));
  }

  public listByResource(resourceId: string): SqliteAnnotation[] {
    const rows = this.listByResourceStmt.all(resourceId) as any[];
    return rows.map((r) => this.mapRow(r));
  }

  public get(id: string): SqliteAnnotation | null {
    const row = this.getStmt.get(id);
    return row ? this.mapRow(row) : null;
  }

  public create(data: CreateAnnotationInput, userId: string): SqliteAnnotation {
    const id = data.id || crypto.randomUUID();
    const now = Date.now();
    const color = data.color || 'yellow';
    const note = data.note ?? null;
    const resourceId = data.resourceId ?? null;
    const prefixText = data.prefixText ?? null;
    const suffixText = data.suffixText ?? null;
    const domSelector = data.domSelector ?? null;

    const payload = {
      id,
      userId,
      resourceId,
      url: data.url,
      exactText: data.exactText,
      prefixText,
      suffixText,
      domSelector,
      color,
      note,
      createdAt: now,
      updatedAt: now,
    };

    const runTx = this.db.transaction(() => {
      this.insertStmt.run(
        id,
        userId,
        resourceId,
        data.url,
        data.exactText,
        prefixText,
        suffixText,
        domSelector,
        color,
        note,
        now,
        now
      );

      this.outbox.recordOperation({
        userId,
        entityType: 'annotation',
        entityId: id,
        operation: 'CREATE',
        payload,
      });
    });

    runTx();

    return this.mapRow({
      id,
      user_id: userId,
      resource_id: resourceId,
      url: data.url,
      exact_text: data.exactText,
      prefix_text: prefixText,
      suffix_text: suffixText,
      dom_selector: domSelector,
      color,
      note,
      created_at: now,
      updated_at: now,
      deleted_at: null,
    });
  }

  public update(id: string, data: UpdateAnnotationInput, userId: string): SqliteAnnotation {
    const existing = this.get(id);
    if (!existing) {
      throw new Error(`Annotation not found: ${id}`);
    }

    const now = Date.now();
    const color = data.color !== undefined ? data.color : existing.color;
    const note = data.note !== undefined ? data.note : existing.note;
    const resourceId = data.resourceId !== undefined ? data.resourceId : existing.resource_id;

    const payload = {
      id,
      userId,
      color,
      note,
      resourceId,
      updatedAt: now,
    };

    const hasColor = data.color !== undefined;
    const hasNote = data.note !== undefined;
    const hasResourceId = data.resourceId !== undefined;

    const runTx = this.db.transaction(() => {
      this.updateStmt.run(
        hasColor ? 1 : 0,
        hasColor ? data.color! : null,
        hasNote ? 1 : 0,
        hasNote ? data.note! : null,
        hasResourceId ? 1 : 0,
        hasResourceId ? data.resourceId! : null,
        now,
        id
      );

      this.outbox.recordOperation({
        userId,
        entityType: 'annotation',
        entityId: id,
        operation: 'UPDATE',
        payload,
      });
    });

    runTx();

    return {
      ...existing,
      color,
      note,
      resource_id: resourceId,
      updated_at: now,
    };
  }

  public delete(id: string, userId: string): boolean {
    const existing = this.get(id);
    if (!existing) {
      return false;
    }

    const now = Date.now();

    const runTx = this.db.transaction(() => {
      this.softDeleteStmt.run(now, now, id);

      this.outbox.recordOperation({
        userId,
        entityType: 'annotation',
        entityId: id,
        operation: 'DELETE',
        payload: { id, userId, deletedAt: now },
      });
    });

    runTx();
    return true;
  }

  public linkAnnotationsToResource(url: string, resourceId: string, userId: string): number {
    const matching = this.listByUrl(url).filter((a) => !a.resource_id);
    if (matching.length === 0) return 0;

    const now = Date.now();
    const runTx = this.db.transaction(() => {
      for (const ann of matching) {
        this.linkToResourceStmt.run(resourceId, now, ann.id);
        this.outbox.recordOperation({
          userId,
          entityType: 'annotation',
          entityId: ann.id,
          operation: 'UPDATE',
          payload: { id: ann.id, userId, resourceId, updatedAt: now },
        });
      }
    });

    runTx();
    return matching.length;
  }
}
