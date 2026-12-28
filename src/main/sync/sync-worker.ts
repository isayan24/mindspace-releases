import fs from 'node:fs';
import dns from 'node:dns';
import type { DatabaseManager } from '../db/database';
import type { MediaManager } from '../media/media-manager';
import { chunkOperationsByByteSize } from './sync-chunker';
import { sanitizeOversizedScratchpadPayloads } from './outbox-sanitizer';

export interface SyncState {
  status: 'idle' | 'syncing' | 'waking' | 'offline' | 'error';
  pendingCount: number;
  lastSyncAt: number | null;
  errorMessage?: string;
}

export interface SyncWorkerOptions {
  dbManager: DatabaseManager;
  mediaManager?: MediaManager;
  apiUrl: string;
  getCookieHeader: () => Promise<string>;
  onStateChange?: (state: SyncState) => void;
  onSyncEvent?: (event: { type: 'synced' | 'error'; timestamp: number; error?: string }) => void;
}

export function isNetworkError(err: unknown): boolean {
  if (!err) return false;
  const error = err as any;
  const code = error.code || error.cause?.code;
  const msg = String(error.message || error).toLowerCase();

  const networkCodes = [
    'ENOTFOUND',
    'EAI_AGAIN',
    'ENETUNREACH',
    'EHOSTUNREACH',
    'ECONNREFUSED',
    'ECONNRESET',
    'ETIMEDOUT',
    'ERR_INTERNET_DISCONNECTED',
  ];

  if (code && networkCodes.includes(code)) {
    return true;
  }

  if (
    msg.includes('fetch failed') ||
    msg.includes('network error') ||
    msg.includes('enotfound') ||
    msg.includes('eai_again') ||
    msg.includes('enetunreach') ||
    msg.includes('ehostunreach') ||
    msg.includes('econnrefused') ||
    msg.includes('network is unreachable')
  ) {
    return true;
  }

  return false;
}

const MAX_MEDIA_UPLOAD_RETRIES = 5;
const MEDIA_RETRY_BASE_MS = 30_000;
const MEDIA_RETRY_MAX_MS = 15 * 60_000;
const MAX_OUTBOX_DRAIN_BATCHES = 50;

interface MediaRetryState {
  attempts: number;
  nextRetryAt: number;
  permanent?: boolean;
}

function isPermanentHttpStatus(status: number): boolean {
  return status >= 400 && status < 500 && status !== 401 && status !== 403 && status !== 408 && status !== 429;
}

export class SyncWorker {
  private dbManager: DatabaseManager;
  private mediaManager?: MediaManager;
  private apiUrl: string;
  private apiHostname: string;
  private getCookieHeader: () => Promise<string>;
  private onStateChange?: (state: SyncState) => void;
  private onSyncEvent?: (event: { type: 'synced' | 'error'; timestamp: number; error?: string }) => void;

  private isOnline = true;
  private isSyncing = false;
  private isWaking = false;
  private pendingSyncAgain = false;
  private lastSyncAt: number | null = null;
  private lastError: string | null = null;

  private currentAbortController: AbortController | null = null;
  private coldStartTimer: NodeJS.Timeout | null = null;
  private offlineProbeTimer: NodeJS.Timeout | null = null;

  private debounceTimer: NodeJS.Timeout | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private initialSyncTimer: NodeJS.Timeout | null = null;
  private userSwitchedTimer: NodeJS.Timeout | null = null;

  private mediaRetryState = new Map<string, MediaRetryState>();

  private isStarted = false;
  private mutationListener: (() => void) | null = null;
  private activeSyncPromise: Promise<void> | null = null;

  constructor(options: SyncWorkerOptions) {
    this.dbManager = options.dbManager;
    this.mediaManager = options.mediaManager;
    this.apiUrl = options.apiUrl.replace(/\/$/, '');
    try {
      this.apiHostname = new URL(this.apiUrl).hostname;
    } catch {
      this.apiHostname = 'mind-api.syan.space';
    }
    this.getCookieHeader = options.getCookieHeader;
    this.onStateChange = options.onStateChange;
    this.onSyncEvent = options.onSyncEvent;

    this.reloadStateForUser();

    // Listen to user switched events to reset sync state
    this.dbManager.on('user-switched', () => {
      this.reloadStateForUser();
      if (this.userSwitchedTimer) {
        clearTimeout(this.userSwitchedTimer);
        this.userSwitchedTimer = null;
      }
      if (this.isStarted) {
        this.userSwitchedTimer = setTimeout(() => {
          this.userSwitchedTimer = null;
          this.triggerSync();
        }, 1_000);
      }
    });
  }

  public reloadStateForUser(): void {
    if (this.dbManager.isOpen()) {
      const storedLastSync = this.dbManager.getMetadata('last_sync_at');
      this.lastSyncAt = storedLastSync ? Number(storedLastSync) : null;
    } else {
      this.lastSyncAt = null;
    }
    this.lastError = null;
    this.isSyncing = false;
    this.pendingSyncAgain = false;
    this.mediaRetryState.clear();
    this.notifyState();
  }

  public start(): void {
    if (this.isStarted) return;
    this.isStarted = true;

    // 1. Listen for local mutations from DatabaseManager
    if (!this.mutationListener) {
      this.mutationListener = () => {
        this.schedulePush();
      };
      this.dbManager.on('mutation', this.mutationListener);
    }

    // 2. Periodic heartbeat every 30 seconds
    this.heartbeatTimer = setInterval(() => {
      this.triggerSync();
    }, 30_000);

    // 3. Trigger initial sync after slight delay
    if (this.initialSyncTimer) {
      clearTimeout(this.initialSyncTimer);
    }
    this.initialSyncTimer = setTimeout(() => {
      this.initialSyncTimer = null;
      this.triggerSync();
    }, 2_000);

    console.log('[SyncWorker] Background sync worker started.');
  }

  public stop(): void {
    this.isStarted = false;
    this.stopOfflineReachabilityProbe();
    if (this.currentAbortController) {
      this.currentAbortController.abort();
      this.currentAbortController = null;
    }
    if (this.coldStartTimer) {
      clearTimeout(this.coldStartTimer);
      this.coldStartTimer = null;
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.initialSyncTimer) {
      clearTimeout(this.initialSyncTimer);
      this.initialSyncTimer = null;
    }
    if (this.userSwitchedTimer) {
      clearTimeout(this.userSwitchedTimer);
      this.userSwitchedTimer = null;
    }
    if (this.mutationListener) {
      this.dbManager.off('mutation', this.mutationListener);
      this.mutationListener = null;
    }
    this.isSyncing = false;
    this.isWaking = false;
    this.pendingSyncAgain = false;
    this.lastError = null;
    this.lastSyncAt = null;
    this.notifyState();
    console.log('[SyncWorker] Background sync worker stopped.');
  }

  /**
   * Aborts any in-flight sync pass and waits for it to settle so callers can
   * safely close or switch the underlying SQLite connection without races.
   */
  public async abortAndWait(): Promise<void> {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.coldStartTimer) {
      clearTimeout(this.coldStartTimer);
      this.coldStartTimer = null;
    }
    if (this.currentAbortController) {
      this.currentAbortController.abort();
    }
    if (this.activeSyncPromise) {
      try {
        await this.activeSyncPromise;
      } catch {
        // Active sync errors are handled inside triggerSync
      }
    }
  }

  public schedulePush(): void {
    if (!this.isStarted || !this.dbManager.isOpen() || !this.dbManager.getActiveUserId()) {
      return;
    }

    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    // 500ms debounce
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.triggerSync();
    }, 500);

    this.notifyState();
  }

  public async probeReachability(): Promise<boolean> {
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error('Reachability probe timeout'));
        }, 2_000);

        dns.lookup(this.apiHostname, (err) => {
          clearTimeout(timer);
          if (err) {
            reject(err);
          } else {
            resolve();
          }
        });
      });
      return true;
    } catch {
      return false;
    }
  }

  private startOfflineReachabilityProbe(): void {
    if (this.offlineProbeTimer) return;
    this.offlineProbeTimer = setInterval(async () => {
      if (this.isOnline) {
        this.stopOfflineReachabilityProbe();
        return;
      }
      const isReachable = await this.probeReachability();
      if (isReachable) {
        console.log('[SyncWorker] Internet reachability verified by probe. Reconnecting online...');
        this.setOnline(true);
      }
    }, 5_000);
  }

  private stopOfflineReachabilityProbe(): void {
    if (this.offlineProbeTimer) {
      clearInterval(this.offlineProbeTimer);
      this.offlineProbeTimer = null;
    }
  }

  public setOnline(online: boolean): void {
    const wasOffline = !this.isOnline;
    this.isOnline = online;

    if (!online) {
      // 0ms instant offline transition: abort any in-flight HTTP requests immediately
      if (this.currentAbortController) {
        this.currentAbortController.abort();
        this.currentAbortController = null;
      }
      if (this.coldStartTimer) {
        clearTimeout(this.coldStartTimer);
        this.coldStartTimer = null;
      }
      this.isSyncing = false;
      this.isWaking = false;
      this.pendingSyncAgain = false;
      this.lastError = null;
      this.notifyState();

      // Start proactive reachability probe so we reconnect as soon as Wi-Fi is back
      this.startOfflineReachabilityProbe();
      return;
    }

    this.stopOfflineReachabilityProbe();

    if (wasOffline && online) {
      console.log('[SyncWorker] Network reconnected. Triggering sync...');
      this.triggerSync();
    } else {
      this.notifyState();
    }
  }

  private ensureActiveSession(signal: AbortSignal | undefined, startingUserId: string): boolean {
    if (signal?.aborted) return false;
    if (!this.dbManager.isOpen()) return false;
    const currentUserId = this.dbManager.getCurrentUserId() || this.dbManager.getActiveUserId();
    return currentUserId === startingUserId;
  }

  public async triggerSync(forceRetry = false): Promise<void> {
    const startingUserId = this.dbManager.getCurrentUserId() || this.dbManager.getActiveUserId();
    if (!this.isOnline || !this.dbManager.isOpen() || !startingUserId) {
      this.notifyState();
      return;
    }

    if (this.isSyncing) {
      this.pendingSyncAgain = true;
      return;
    }

    const run = this.executeSyncPass(forceRetry, startingUserId);
    this.activeSyncPromise = run;
    try {
      await run;
    } finally {
      if (this.activeSyncPromise === run) {
        this.activeSyncPromise = null;
      }
    }
  }

  private async executeSyncPass(forceRetry: boolean, startingUserId: string): Promise<void> {
    // Reset failed operations so they can be retried (suppress mutation event to prevent self-trigger loop)
    try {
      this.dbManager.outbox.retryFailed(forceRetry, 5, false);
    } catch (e) {
      console.warn('[SyncWorker] Failed to reset failed outbox operations:', e);
    }

    this.isSyncing = true;
    this.isWaking = false;
    this.lastError = null;

    if (this.currentAbortController) {
      this.currentAbortController.abort();
    }
    this.currentAbortController = new AbortController();
    const signal = this.currentAbortController.signal;

    // Start 3-second cold start timer: guarded by reachability probe
    if (this.coldStartTimer) {
      clearTimeout(this.coldStartTimer);
    }
    this.coldStartTimer = setTimeout(async () => {
      if (this.isSyncing && this.isOnline && this.ensureActiveSession(signal, startingUserId)) {
        // Pre-flight check: verify host is genuinely reachable before declaring 'waking'
        const isReachable = await this.probeReachability();
        if (!this.ensureActiveSession(signal, startingUserId)) return;
        if (!isReachable) {
          console.log('[SyncWorker] Network unreachable during sync pass. Transitioning to offline in 0ms.');
          this.setOnline(false);
          return;
        }
        this.isWaking = true;
        this.notifyState();
      }
    }, 3_000);

    this.notifyState();

    try {
      // 0. Rescue any legacy/stuck scratchpad rows containing embedded base64 images
      const rawDb = this.dbManager.isOpen() ? this.dbManager.getRawDb() : null;
      if (rawDb && this.mediaManager && this.ensureActiveSession(signal, startingUserId)) {
        await sanitizeOversizedScratchpadPayloads({
          db: rawDb,
          userId: startingUserId,
          mediaManager: this.mediaManager,
          signal,
        });
      }

      if (!this.ensureActiveSession(signal, startingUserId)) return;

      // 1. Push Phase: Upload pending binary media first, then push outbox operations
      await this.pushPendingMedia(signal, startingUserId, forceRetry);
      if (!this.ensureActiveSession(signal, startingUserId)) return;

      await this.pushPendingOperations(signal, startingUserId);
      if (!this.ensureActiveSession(signal, startingUserId)) return;

      // 2. Pull Phase
      await this.pullRemoteDeltas(signal, startingUserId);
      if (!this.ensureActiveSession(signal, startingUserId)) return;

      this.lastSyncAt = Date.now();
      this.isSyncing = false;
      this.isWaking = false;
      this.notifyState();

      this.onSyncEvent?.({
        type: 'synced',
        timestamp: this.lastSyncAt,
      });
    } catch (err: any) {
      if (err?.name === 'AbortError' || !this.ensureActiveSession(signal, startingUserId)) {
        console.log('[SyncWorker] Sync aborted or session changed.');
        this.isSyncing = false;
        this.isWaking = false;
        this.notifyState();
        return;
      }

      // If error indicates network is disconnected/unreachable, immediately transition to offline state
      if (isNetworkError(err)) {
        console.log(`[SyncWorker] Network disconnected (${err?.message || err}). Transitioning to offline.`);
        this.setOnline(false);
        return;
      }

      console.error('[SyncWorker] Sync pass failed:', err);
      this.isSyncing = false;
      this.isWaking = false;
      this.lastError = err?.message || 'Sync failed';
      this.notifyState();

      this.onSyncEvent?.({
        type: 'error',
        timestamp: Date.now(),
        error: this.lastError ?? undefined,
      });
    } finally {
      const wasActive = this.isSyncing || this.isWaking;
      const shouldScheduleAgain =
        this.pendingSyncAgain &&
        this.isStarted &&
        this.isOnline &&
        !signal?.aborted &&
        this.ensureActiveSession(signal, startingUserId);
      this.pendingSyncAgain = false;

      if (this.coldStartTimer) {
        clearTimeout(this.coldStartTimer);
        this.coldStartTimer = null;
      }
      this.currentAbortController = null;
      this.isSyncing = false;
      this.isWaking = false;
      if (wasActive) {
        this.notifyState();
      }
      if (shouldScheduleAgain) {
        this.schedulePush();
      }
    }
  }

  private recordMediaUploadFailure(objectId: string, status?: number, forcePermanent = false): void {
    const prev = this.mediaRetryState.get(objectId);
    const attempts = (prev?.attempts ?? 0) + 1;
    const permanent = forcePermanent || (status !== undefined && isPermanentHttpStatus(status));

    if (permanent || attempts >= MAX_MEDIA_UPLOAD_RETRIES) {
      this.mediaRetryState.set(objectId, {
        attempts,
        nextRetryAt: Number.POSITIVE_INFINITY,
        permanent,
      });
      this.dbManager.objects.updateStatus(objectId, 'FAILED');
      return;
    }

    const baseDelay = Math.min(MEDIA_RETRY_BASE_MS * Math.pow(2, attempts - 1), MEDIA_RETRY_MAX_MS);
    const jitter = baseDelay * (0.8 + Math.random() * 0.4);
    this.mediaRetryState.set(objectId, {
      attempts,
      nextRetryAt: Date.now() + Math.round(jitter),
      permanent: false,
    });
    this.dbManager.objects.updateStatus(objectId, 'FAILED');
  }

  private async pushPendingMedia(
    signal: AbortSignal | undefined,
    startingUserId: string,
    forceRetry = false
  ): Promise<void> {
    if (!this.ensureActiveSession(signal, startingUserId)) return;

    if (forceRetry) {
      this.mediaRetryState.clear();
    }

    const now = Date.now();
    const skipFailedIds = forceRetry
      ? []
      : Array.from(this.mediaRetryState.entries())
          .filter(([, retry]) => retry.permanent || now < retry.nextRetryAt)
          .map(([id]) => id);
    const localObjects = this.dbManager.objects.listPendingUploads(10);
    const failedObjects = this.dbManager.objects.listFailedUploads(10, skipFailedIds);
    const seen = new Set<string>();
    const pendingObjects = [...localObjects, ...failedObjects].filter((obj) => {
      if (seen.has(obj.id)) return false;
      seen.add(obj.id);
      if (forceRetry) return true;
      const retry = this.mediaRetryState.get(obj.id);
      if (!retry) return true;
      if (retry.permanent) return false;
      return now >= retry.nextRetryAt;
    });

    if (pendingObjects.length === 0) return;

    const cookie = await this.getCookieHeader();
    if (!cookie || !this.ensureActiveSession(signal, startingUserId)) return;

    for (const obj of pendingObjects) {
      if (!this.ensureActiveSession(signal, startingUserId)) return;
      if (!obj.local_path || !fs.existsSync(obj.local_path)) {
        console.warn(`[SyncWorker] Local file missing for object ${obj.id}: ${obj.local_path}`);
        this.mediaRetryState.set(obj.id, {
          attempts: 99,
          nextRetryAt: Number.MAX_SAFE_INTEGER,
          permanent: true,
        });
        this.dbManager.objects.updateStatus(obj.id, 'FAILED');
        continue;
      }

      try {
        const fileBuffer = await fs.promises.readFile(obj.local_path);
        if (!this.ensureActiveSession(signal, startingUserId)) return;

        // 1. Request presigned PUT URL and register Object in Postgres
        const presignRes = await fetch(`${this.apiUrl}/api/v1/sync/media/presigned-upload`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: cookie,
          },
          body: JSON.stringify({
            objectId: obj.id,
            originalFilename: obj.original_filename,
            mimeType: obj.mime_type,
            sizeBytes: obj.size_bytes,
            checksum: obj.checksum,
          }),
          signal,
        });

        if (!presignRes.ok) {
          const errText = await presignRes.text();
          console.error(
            `[SyncWorker] Failed to get presigned upload URL for object ${obj.id} (${presignRes.status}): ${errText}`
          );
          if (this.ensureActiveSession(signal, startingUserId)) {
            this.recordMediaUploadFailure(obj.id, presignRes.status);
          }
          continue;
        }

        const { data: presignData } = (await presignRes.json()) as {
          data: { uploadUrl: string; objectKey: string; bucket: string };
        };

        // 2. Direct binary HTTP PUT to S3 / Backblaze B2
        const s3Res = await fetch(presignData.uploadUrl, {
          method: 'PUT',
          headers: {
            'Content-Type': obj.mime_type,
            'Content-Length': String(fileBuffer.length),
          },
          body: fileBuffer,
          signal,
        });

        if (!s3Res.ok) {
          console.error(
            `[SyncWorker] S3 PUT failed for object ${obj.id}: ${s3Res.status} ${s3Res.statusText}`
          );
          if (this.ensureActiveSession(signal, startingUserId)) {
            this.recordMediaUploadFailure(obj.id, s3Res.status);
          }
          continue;
        }

        // 3. Update local object status to SYNCED
        if (!this.ensureActiveSession(signal, startingUserId)) return;
        this.mediaRetryState.delete(obj.id);
        this.dbManager.objects.updateStatus(obj.id, 'SYNCED', {
          bucket: presignData.bucket,
          objectKey: presignData.objectKey,
        });
        console.log(`[SyncWorker] Successfully uploaded binary for object ${obj.id} to S3.`);
      } catch (err: any) {
        if (err?.name === 'AbortError' || signal?.aborted || isNetworkError(err)) throw err;
        console.error(`[SyncWorker] Error uploading binary object ${obj.id}:`, err);
        if (this.ensureActiveSession(signal, startingUserId)) {
          this.recordMediaUploadFailure(obj.id);
        }
      }
    }
  }

  private async pushPendingOperations(signal: AbortSignal | undefined, startingUserId: string): Promise<void> {
    if (!this.ensureActiveSession(signal, startingUserId)) return;

    const cookie = await this.getCookieHeader();
    if (!cookie || !this.ensureActiveSession(signal, startingUserId)) {
      // Not logged in or session switched
      return;
    }

    for (let batchIdx = 0; batchIdx < MAX_OUTBOX_DRAIN_BATCHES; batchIdx++) {
      if (!this.ensureActiveSession(signal, startingUserId)) return;
      const pending = this.dbManager.outbox.listPending(50);
      if (pending.length === 0) return;

      const operations = pending.map((op) => {
        let parsedPayload = {};
        try {
          parsedPayload = JSON.parse(op.payload);
        } catch {
          parsedPayload = {};
        }
        return {
          opId: op.id,
          entityType: op.entity_type,
          entityId: op.entity_id,
          operation: op.operation,
          payload: parsedPayload,
          clientTimestamp: op.created_at,
        };
      });

      const chunks = chunkOperationsByByteSize(operations);
      console.log(
        `[SyncWorker] Pushing ${operations.length} pending operations in ${chunks.length} chunk(s)...`
      );

      let madeProgress = false;

      for (let i = 0; i < chunks.length; i++) {
        if (signal?.aborted) return;
        const chunk = chunks[i];

        const res = await fetch(`${this.apiUrl}/api/v1/sync/batch`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Cookie: cookie,
          },
          body: JSON.stringify({ operations: chunk }),
          signal,
        });

        if (!res.ok) {
          const errText = await res.text();
          throw new Error(`Sync batch failed (${res.status}): ${errText}`);
        }

        const body = (await res.json()) as {
          data?: { processed: Array<{ opId: string; status: string }> };
        };
        if (!this.ensureActiveSession(signal, startingUserId)) return;
        const processed = body?.data?.processed || [];

        const appliedIds: string[] = [];
        for (const item of processed) {
          if (item.status === 'APPLIED' || item.status === 'APPLIED_WITH_FALLBACK') {
            appliedIds.push(item.opId);
          } else if (item.status === 'FAILED') {
            this.dbManager.outbox.markFailed(item.opId, 'Server rejected operation');
            madeProgress = true;
          }
        }

        if (appliedIds.length > 0) {
          this.dbManager.outbox.markApplied(appliedIds);
          madeProgress = true;
          console.log(
            `[SyncWorker] Chunk ${i + 1}/${chunks.length}: marked ${appliedIds.length} operations as applied.`
          );
        }
      }

      if (!madeProgress || pending.length < 50) {
        return;
      }
    }
  }

  private async pullRemoteDeltas(signal: AbortSignal | undefined, startingUserId: string): Promise<void> {
    const cookie = await this.getCookieHeader();
    if (!cookie || !this.ensureActiveSession(signal, startingUserId)) return;

    const MAX_PULL_PAGES = 20;
    for (let page = 0; page < MAX_PULL_PAGES; page++) {
      if (!this.ensureActiveSession(signal, startingUserId)) return;
      const lastCursor = this.dbManager.getMetadata('last_sync_cursor') || '';
      const pullUrl = `${this.apiUrl}/api/v1/sync/pull?cursor=${encodeURIComponent(lastCursor)}`;

      const res = await fetch(pullUrl, {
        method: 'GET',
        headers: {
          Cookie: cookie,
        },
        signal,
      });

      if (!res.ok) {
        const errText = await res.text();
        throw new Error(`Sync pull failed (${res.status}): ${errText}`);
      }

      const body = (await res.json()) as { data?: any };
      if (!body?.data || !this.ensureActiveSession(signal, startingUserId)) return;

      const { appliedCount } = this.dbManager.applyRemoteDeltas(body.data);
      if (appliedCount > 0) {
        console.log(`[SyncWorker] Page ${page + 1}: applied ${appliedCount} remote deltas from cloud.`);
      }

      const nextCursor = typeof body.data.nextCursor === 'string' ? body.data.nextCursor : '';
      if (!body.data.hasMore || !nextCursor || nextCursor === lastCursor) {
        return;
      }
    }
  }

  public getStatus(): SyncState {
    const pendingCount = this.dbManager.isOpen() ? this.dbManager.outbox.getPendingCount() : 0;
    let status: SyncState['status'] = 'idle';

    if (!this.isOnline) {
      status = 'offline';
    } else if (this.isWaking) {
      status = 'waking';
    } else if (this.isSyncing) {
      status = 'syncing';
    } else if (this.lastError) {
      status = 'error';
    }

    return {
      status,
      pendingCount,
      lastSyncAt: this.lastSyncAt,
      errorMessage: this.lastError ?? undefined,
    };
  }

  private notifyState(): void {
    const state = this.getStatus();
    this.onStateChange?.(state);
  }
}
