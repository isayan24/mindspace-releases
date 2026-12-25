import type Database from 'better-sqlite3';
import crypto from 'node:crypto';
import type { SqliteScratchpad } from '../types';
import type { OutboxRepository } from './outbox.repo';

export interface SaveScratchpadInput {
  elements: unknown[];
  appState?: Record<string, unknown>;
  files?: Record<string, unknown>;
  version?: number;
}

export class ScratchpadsRepository {
  private getByWorkspaceStmt: Database.Statement;
  private upsertStmt: Database.Statement;

  constructor(
    private db: Database.Database,
    private outbox: OutboxRepository
  ) {
    this.getByWorkspaceStmt = this.db.prepare(`
      SELECT * FROM workspace_scratchpads
      WHERE workspace_id = ? AND deleted_at IS NULL
    `);

    this.upsertStmt = this.db.prepare(`
      INSERT INTO workspace_scratchpads (
        id, workspace_id, user_id, elements, app_state, files, version, created_at, updated_at, deleted_at
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT(workspace_id) DO UPDATE SET
        elements = excluded.elements,
        app_state = excluded.app_state,
        files = excluded.files,
        version = excluded.version,
        updated_at = excluded.updated_at,
        deleted_at = NULL
    `);
  }

  public get(workspaceId: string): SqliteScratchpad | null {
    const row = this.getByWorkspaceStmt.get(workspaceId) as SqliteScratchpad | undefined;
    return row ?? null;
  }

  public save(
    workspaceId: string,
    userId: string,
    input: SaveScratchpadInput
  ): SqliteScratchpad {
    const existing = this.get(workspaceId);
    const now = Date.now();
    const id = existing ? existing.id : crypto.randomUUID();
    const newVersion = (existing ? existing.version : 0) + 1;

    const elementsStr = JSON.stringify(input.elements || []);
    const appStateStr = JSON.stringify(input.appState || {});
    const filesStr = JSON.stringify(input.files || {});
    const createdAt = existing ? existing.created_at : now;
    const updatedAt = now;

    return this.db.transaction(() => {
      this.upsertStmt.run(
        id,
        workspaceId,
        userId,
        elementsStr,
        appStateStr,
        filesStr,
        newVersion,
        createdAt,
        updatedAt
      );

      // De-duplicate/supersede earlier un-synced revisions for this scratchpad
      this.outbox.removeByEntity('scratchpad', id);

      // Queue into transactional outbox
      this.outbox.recordOperation({
        userId,
        entityType: 'scratchpad',
        entityId: id,
        operation: 'UPSERT',
        payload: {
          id,
          workspaceId,
          elements: input.elements || [],
          appState: input.appState || {},
          files: input.files || {},
          version: newVersion,
          createdAt,
          updatedAt,
        },
      });

      return {
        id,
        workspace_id: workspaceId,
        user_id: userId,
        elements: elementsStr,
        app_state: appStateStr,
        files: filesStr,
        version: newVersion,
        created_at: createdAt,
        updated_at: updatedAt,
        deleted_at: null,
      };
    })();
  }
}
