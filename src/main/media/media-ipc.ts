import { ipcMain } from 'electron';
import type { MediaManager } from './media-manager';
import type { DatabaseManager } from '../db/database';
import type { GuardedIpcMain } from '../ipc-security';

function toNodeBuffer(input: ArrayBuffer | Uint8Array): Buffer {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) {
    return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  }
  return Buffer.from(input);
}

export function setupMediaIpc(
  mediaManager: MediaManager,
  dbManager: DatabaseManager,
  ipc: GuardedIpcMain = ipcMain,
): void {
  ipc.handle(
    'desktop:media:save-object',
    async (
      _event,
      params: {
        buffer: ArrayBuffer | Uint8Array;
        filename: string;
        mimeType: string;
      }
    ) => {
      const activeUserId = dbManager.getActiveUserId();
      if (!activeUserId) {
        throw new Error('No active user found in local desktop database.');
      }

      if (!params.buffer || !params.filename || !params.mimeType) {
        throw new Error('Missing required media object parameters.');
      }

      return mediaManager.saveMediaObject({
        userId: activeUserId,
        buffer: toNodeBuffer(params.buffer),
        filename: params.filename,
        mimeType: params.mimeType,
      });
    }
  );

  ipc.handle(
    'desktop:media:save-image',
    async (
      _event,
      params: {
        buffer: ArrayBuffer | Uint8Array;
        filename: string;
        mimeType: string;
        title: string;
        description?: string | null;
        workspaceId?: string | null;
        parentNodeId?: string | null;
      }
    ) => {
      const activeUserId = dbManager.getActiveUserId();
      if (!activeUserId) {
        throw new Error('No active user found in local desktop database.');
      }

      if (!params.buffer || !params.filename || !params.mimeType) {
        throw new Error('Missing required image parameters.');
      }

      return mediaManager.saveImage({
        userId: activeUserId,
        buffer: toNodeBuffer(params.buffer),
        filename: params.filename,
        mimeType: params.mimeType,
        title: params.title,
        description: params.description,
        workspaceId: params.workspaceId || null,
        parentNodeId: params.parentNodeId || null,
      });
    }
  );

  ipc.handle(
    'desktop:media:save-file',
    async (
      _event,
      params: {
        buffer: ArrayBuffer | Uint8Array;
        filename: string;
        mimeType: string;
        title: string;
        description?: string | null;
        workspaceId?: string | null;
        parentNodeId?: string | null;
      }
    ) => {
      const activeUserId = dbManager.getActiveUserId();
      if (!activeUserId) {
        throw new Error('No active user found in local desktop database.');
      }

      if (!params.buffer || !params.filename || !params.mimeType) {
        throw new Error('Missing required file parameters.');
      }

      const nodeBuffer = Buffer.isBuffer(params.buffer)
        ? params.buffer
        : params.buffer instanceof Uint8Array
        ? Buffer.from(params.buffer.buffer, params.buffer.byteOffset, params.buffer.byteLength)
        : Buffer.from(params.buffer);

      return mediaManager.saveFile({
        userId: activeUserId,
        buffer: nodeBuffer,
        filename: params.filename,
        mimeType: params.mimeType,
        title: params.title,
        description: params.description,
        workspaceId: params.workspaceId || null,
        parentNodeId: params.parentNodeId || null,
      });
    }
  );

  ipc.handle('desktop:media:open-in-system-app', async (_event, objectIdOrResourceId: string) => {
    if (typeof objectIdOrResourceId !== 'string') {
      return { success: false, error: 'Invalid object ID' };
    }
    return mediaManager.openInSystemApp(objectIdOrResourceId);
  });

  ipc.handle('desktop:media:get-url', async (_event, objectId: string) => {
    if (typeof objectId !== 'string') return null;
    return `saveme-media://${objectId}`;
  });

  ipc.handle('desktop:media:clear-cache', async () => {
    return mediaManager.clearCache();
  });
}
