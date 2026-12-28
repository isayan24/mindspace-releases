import type Database from 'better-sqlite3';
import crypto from 'node:crypto';
import type { SqliteSyncOutbox } from '../types';

export class OutboxRepository {
  private insertStmt: Database.Statement;
  private listPendingStmt: Database.Statement;
  private markAppliedStmt: Database.Statement;
  private markFailedStmt: Database.Statement;
  private countPendingStmt: Database.Statement;

  constructor(
    private db: Database.Database,
    private onMutation?: () => void
  ) {
    this.insertStmt = this.db.prepare(`
      INSERT INTO sync_outbox (id, user_id, entity_type, entity_id, operation, payload, created_at, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING')
    `);

    this.listPendingStmt = this.db.prepare(`
      SELECT * FROM sync_outbox
      WHERE status = 'PENDING'
      ORDER BY created_at ASC
      LIMIT ?
    `);

    this.markAppliedStmt = this.db.prepare(`
      DELETE FROM sync_outbox WHERE id = ?
    `);

    this.markFailedStmt = this.db.prepare(`
      UPDATE sync_outbox
      SET status = 'FAILED',
          attempts = attempts + 1,
          last_attempt_at = ?,
          error_message = ?
      WHERE id = ?
    `);

    this.countPendingStmt = this.db.prepare(`
      SELECT COUNT(*) as count FROM sync_outbox WHERE status = 'PENDING'
    `);
  }

  public recordOperation(params: {
    id?: string;
    userId: string;
    entityType: 'workspace' | 'node' | 'resource' | 'annotation' | 'scratchpad';
    entityId: string;
    operation: 'CREATE' | 'UPDATE' | 'MOVE' | 'REORDER' | 'DELETE' | 'UPSERT';
    payload: unknown;
  }): SqliteSyncOutbox {
    const opId = params.id || crypto.randomUUID();
    const now = Date.now();
    const payloadStr = typeof params.payload === 'string' ? params.payload : JSON.stringify(params.payload);

    this.insertStmt.run(
      opId,
      params.userId,
      params.entityType,
      params.entityId,
      params.operation,
      payloadStr,
      now
    );

    this.onMutation?.();

    return {
      id: opId,
      user_id: params.userId,
      entity_type: params.entityType,
      entity_id: params.entityId,
      operation: params.operation,
      payload: payloadStr,
      created_at: now,
      attempts: 0,
      last_attempt_at: null,
      error_message: null,
      status: 'PENDING',
    };
  }

  public listPending(limit = 100): SqliteSyncOutbox[] {
    return this.listPendingStmt.all(limit) as SqliteSyncOutbox[];
  }

  public markApplied(opIds: string[]): void {
    const applyMany = this.db.transaction((ids: string[]) => {
      for (const id of ids) {
        this.markAppliedStmt.run(id);
      }
    });
    applyMany(opIds);
  }

  public markFailed(opId: string, error: string): void {
    this.markFailedStmt.run(Date.now(), error, opId);
  }

  public removeByEntity(entityType: string, entityId: string): void {
    this.db.prepare(`
      DELETE FROM sync_outbox
      WHERE entity_type = ? AND entity_id = ?
    `).run(entityType, entityId);
  }

  public retryFailed(force = false, maxAttempts = 5, emitMutation = true): number {
    const query = force
      ? `UPDATE sync_outbox SET status = 'PENDING', error_message = NULL WHERE status = 'FAILED'`
      : `UPDATE sync_outbox SET status = 'PENDING', error_message = NULL WHERE status = 'FAILED' AND attempts < ?`;
    const stmt = this.db.prepare(query);
    const result = force ? stmt.run() : stmt.run(maxAttempts);
    if (result.changes > 0 && emitMutation) {
      this.onMutation?.();
    }
    return result.changes;
  }

  public getPendingCount(): number {
    const result = this.countPendingStmt.get() as { count: number };
    return result?.count || 0;
  }
}
