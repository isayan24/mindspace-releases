import type Database from 'better-sqlite3';
import type { MediaManager } from '../media/media-manager';
import { getExtensionFromMime } from '../media/media-manager';

const DATA_IMAGE_REGEX = /^data:(image\/[a-zA-Z0-9.+-]+)(?:;[^,]*)?;base64,(.+)$/;

export interface ParsedDataImage {
  mimeType: string;
  buffer: Buffer;
}

/**
 * Parses a base64 `data:image/...` URI into its MIME type and decoded binary Buffer.
 */
export function parseImageDataUrl(dataUrl: string): ParsedDataImage | null {
  if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) {
    return null;
  }

  const match = dataUrl.match(DATA_IMAGE_REGEX);
  if (!match || !match[1] || !match[2]) {
    return null;
  }

  try {
    const buffer = Buffer.from(match[2], 'base64');
    if (buffer.length === 0) return null;
    return {
      mimeType: match[1].toLowerCase(),
      buffer,
    };
  } catch {
    return null;
  }
}

async function sanitizeFilesMap(params: {
  scopeKey: string;
  files: Record<string, any>;
  userId: string;
  mediaManager: MediaManager;
  dedupCache: Map<string, string>;
}): Promise<{ changed: boolean; files: Record<string, any> }> {
  const { scopeKey, files, userId, mediaManager, dedupCache } = params;
  let changed = false;
  const nextFiles: Record<string, any> = { ...files };

  for (const [fileId, fileObj] of Object.entries(files)) {
    if (!fileObj || typeof fileObj !== 'object') continue;
    const dataUrl = (fileObj as { dataURL?: unknown }).dataURL;
    if (typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) continue;

    const dedupKey = `${scopeKey}:${fileId}`;
    let canonicalUrl = dedupCache.get(dedupKey);

    if (!canonicalUrl) {
      const parsed = parseImageDataUrl(dataUrl);
      if (!parsed) continue;

      const ext = getExtensionFromMime(parsed.mimeType);
      const saved = await mediaManager.saveMediaObject({
        userId,
        buffer: parsed.buffer,
        filename: `scratchpad_${fileId}.${ext}`,
        mimeType: parsed.mimeType,
      });
      canonicalUrl = saved.url;
      dedupCache.set(dedupKey, canonicalUrl);
    }

    nextFiles[fileId] = {
      ...fileObj,
      dataURL: canonicalUrl,
    };
    changed = true;
  }

  return { changed, files: nextFiles };
}

/**
 * Scans local `workspace_scratchpads` and `sync_outbox` for embedded `data:image/...`
 * base64 strings, extracts them to local disk + SQLite `objects` via MediaManager,
 * and rewrites payloads to canonical `saveme-media://<objectId>` references so oversized
 * outbox entries unblock cleanly.
 */
export async function sanitizeOversizedScratchpadPayloads(params: {
  db: Database.Database;
  userId: string;
  mediaManager: MediaManager;
  signal?: AbortSignal;
}): Promise<{ sanitizedScratchpads: number; sanitizedOutboxOps: number }> {
  const { db, userId, mediaManager, signal } = params;
  if (signal?.aborted || !db.open) {
    return { sanitizedScratchpads: 0, sanitizedOutboxOps: 0 };
  }
  const dedupCache = new Map<string, string>();

  const scratchpadRows = db
    .prepare(
      `SELECT id, files FROM workspace_scratchpads
       WHERE deleted_at IS NULL AND files LIKE '%data:image/%'`
    )
    .all() as Array<{ id: string; files: string }>;

  const outboxRows = db
    .prepare(
      `SELECT id, entity_id, payload FROM sync_outbox
       WHERE entity_type = 'scratchpad'
         AND status IN ('PENDING', 'FAILED')
         AND payload LIKE '%data:image/%'`
    )
    .all() as Array<{ id: string; entity_id: string; payload: string }>;

  const scratchpadUpdates: Array<{ id: string; filesStr: string }> = [];
  for (const row of scratchpadRows) {
    if (signal?.aborted || !db.open) {
      return { sanitizedScratchpads: 0, sanitizedOutboxOps: 0 };
    }
    try {
      const parsedFiles = JSON.parse(row.files || '{}');
      if (!parsedFiles || typeof parsedFiles !== 'object' || Array.isArray(parsedFiles)) continue;

      const { changed, files } = await sanitizeFilesMap({
        scopeKey: row.id,
        files: parsedFiles,
        userId,
        mediaManager,
        dedupCache,
      });

      if (changed) {
        scratchpadUpdates.push({ id: row.id, filesStr: JSON.stringify(files) });
      }
    } catch (err) {
      console.warn(`[OutboxSanitizer] Failed to sanitize scratchpad ${row.id}:`, err);
    }
  }

  const outboxUpdates: Array<{ id: string; payloadStr: string }> = [];
  for (const row of outboxRows) {
    if (signal?.aborted || !db.open) {
      return { sanitizedScratchpads: 0, sanitizedOutboxOps: 0 };
    }
    try {
      const parsedPayload = JSON.parse(row.payload || '{}');
      if (!parsedPayload || typeof parsedPayload !== 'object' || !parsedPayload.files) continue;

      const { changed, files } = await sanitizeFilesMap({
        scopeKey: row.entity_id || row.id,
        files: parsedPayload.files,
        userId,
        mediaManager,
        dedupCache,
      });

      if (changed) {
        outboxUpdates.push({
          id: row.id,
          payloadStr: JSON.stringify({ ...parsedPayload, files }),
        });
      }
    } catch (err) {
      console.warn(`[OutboxSanitizer] Failed to sanitize outbox op ${row.id}:`, err);
    }
  }

  if (signal?.aborted || !db.open) {
    return { sanitizedScratchpads: 0, sanitizedOutboxOps: 0 };
  }

  if (scratchpadUpdates.length > 0 || outboxUpdates.length > 0) {
    const now = Date.now();
    const updateScratchpadStmt = db.prepare(
      `UPDATE workspace_scratchpads SET files = ?, updated_at = ? WHERE id = ?`
    );
    const updateOutboxStmt = db.prepare(
      `UPDATE sync_outbox SET payload = ?, status = 'PENDING', error_message = NULL WHERE id = ?`
    );

    db.transaction(() => {
      for (const item of scratchpadUpdates) {
        updateScratchpadStmt.run(item.filesStr, now, item.id);
      }
      for (const item of outboxUpdates) {
        updateOutboxStmt.run(item.payloadStr, item.id);
      }
    })();

    console.log(
      `[OutboxSanitizer] Extracted embedded base64 images from ${scratchpadUpdates.length} scratchpad(s) and ${outboxUpdates.length} outbox operation(s).`
    );
  }

  return {
    sanitizedScratchpads: scratchpadUpdates.length,
    sanitizedOutboxOps: outboxUpdates.length,
  };
}
