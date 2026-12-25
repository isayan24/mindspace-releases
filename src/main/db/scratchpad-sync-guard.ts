export interface PendingScratchpadOutboxRow {
  entity_id: string;
  payload: string;
}

export interface LocalScratchpadSnapshot {
  updated_at: number;
  elements: string;
}

export interface PendingScratchpadSet {
  entityIds: Set<string>;
  workspaceIds: Set<string>;
}

/**
 * Extracts entity IDs and workspace IDs for unsynced scratchpad mutations
 * in `sync_outbox` so incoming remote deltas never clobber local edits.
 */
export function buildPendingScratchpadSet(
  rows: PendingScratchpadOutboxRow[]
): PendingScratchpadSet {
  const entityIds = new Set<string>();
  const workspaceIds = new Set<string>();

  for (const row of rows) {
    if (row.entity_id) {
      entityIds.add(row.entity_id);
    }
    try {
      const parsed = JSON.parse(row.payload || '{}') as { workspaceId?: unknown };
      if (typeof parsed.workspaceId === 'string' && parsed.workspaceId) {
        workspaceIds.add(parsed.workspaceId);
      }
    } catch {
      // Ignore malformed outbox JSON
    }
  }

  return { entityIds, workspaceIds };
}

function hasElements(rawElements: unknown): boolean {
  if (Array.isArray(rawElements)) return rawElements.length > 0;
  if (typeof rawElements === 'string') {
    try {
      const parsed = JSON.parse(rawElements || '[]');
      return Array.isArray(parsed) && parsed.length > 0;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Determines whether a remote scratchpad delta should overwrite the local SQLite record.
 */
export function shouldApplyRemoteScratchpad(params: {
  remoteId: string;
  remoteWorkspaceId: string;
  remoteUpdatedAt: number;
  remoteElements: unknown;
  pending: PendingScratchpadSet;
  localRow: LocalScratchpadSnapshot | null | undefined;
}): boolean {
  const { remoteId, remoteWorkspaceId, remoteUpdatedAt, remoteElements, pending, localRow } =
    params;

  // Never overwrite unsynced local edits sitting in the outbox
  if (pending.entityIds.has(remoteId) || pending.workspaceIds.has(remoteWorkspaceId)) {
    return false;
  }

  if (localRow) {
    // Preserve strictly newer local snapshot
    if (localRow.updated_at > remoteUpdatedAt) {
      return false;
    }
    // Never let an equally old or stale empty remote scene wipe a populated local board
    if (!hasElements(remoteElements) && hasElements(localRow.elements) && localRow.updated_at >= remoteUpdatedAt) {
      return false;
    }
  }

  return true;
}
