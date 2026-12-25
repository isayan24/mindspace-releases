import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPendingScratchpadSet,
  shouldApplyRemoteScratchpad,
} from './scratchpad-sync-guard';

describe('scratchpad-sync-guard', () => {
  it('blocks remote overwrite when pending outbox mutation exists for workspace or entity', () => {
    const pending = buildPendingScratchpadSet([
      { entity_id: 'sp-1', payload: JSON.stringify({ workspaceId: 'ws-1' }) },
    ]);

    assert.equal(
      shouldApplyRemoteScratchpad({
        remoteId: 'sp-1',
        remoteWorkspaceId: 'ws-1',
        remoteUpdatedAt: 2000,
        remoteElements: [{ id: 'e1' }],
        pending,
        localRow: { updated_at: 1000, elements: '[]' },
      }),
      false
    );

    assert.equal(
      shouldApplyRemoteScratchpad({
        remoteId: 'sp-other',
        remoteWorkspaceId: 'ws-1',
        remoteUpdatedAt: 2000,
        remoteElements: [{ id: 'e1' }],
        pending,
        localRow: { updated_at: 1000, elements: '[]' },
      }),
      false
    );
  });

  it('blocks stale remote delta or empty remote scene overwriting newer/populated local scene', () => {
    const pending = buildPendingScratchpadSet([]);

    assert.equal(
      shouldApplyRemoteScratchpad({
        remoteId: 'sp-2',
        remoteWorkspaceId: 'ws-2',
        remoteUpdatedAt: 1000,
        remoteElements: [{ id: 'e1' }],
        pending,
        localRow: { updated_at: 1500, elements: '[{"id":"local"}]' },
      }),
      false
    );

    assert.equal(
      shouldApplyRemoteScratchpad({
        remoteId: 'sp-2',
        remoteWorkspaceId: 'ws-2',
        remoteUpdatedAt: 1500,
        remoteElements: [],
        pending,
        localRow: { updated_at: 1500, elements: '[{"id":"local"}]' },
      }),
      false
    );

    assert.equal(
      shouldApplyRemoteScratchpad({
        remoteId: 'sp-2',
        remoteWorkspaceId: 'ws-2',
        remoteUpdatedAt: 2000,
        remoteElements: [{ id: 'remote' }],
        pending,
        localRow: { updated_at: 1500, elements: '[{"id":"local"}]' },
      }),
      true
    );
  });
});
