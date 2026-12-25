import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { net, shell } from 'electron';
import { getMindSpaceBaseDir, type DatabaseManager } from '../db/database';
import type { SqliteResource } from '../db/types';

export function getMediaBaseDir(): string {
  const customMediaPath = process.env.MINDSPACE_MEDIA_PATH || process.env.SAVE_ME_MEDIA_PATH;
  if (customMediaPath) {
    return customMediaPath;
  }
  const baseDir = path.join(getMindSpaceBaseDir(), 'media');

  if (!fs.existsSync(baseDir)) {
    fs.mkdirSync(baseDir, { recursive: true });
  }
  return baseDir;
}

export function getExtensionFromMime(mime: string, fallbackFilename?: string): string {
  if (fallbackFilename) {
    const ext = path.extname(fallbackFilename).replace(/^\./, '');
    if (ext) return ext.toLowerCase();
  }
  const map: Record<string, string> = {
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'image/svg+xml': 'svg',
    'image/avif': 'avif',
    'application/pdf': 'pdf',
    'application/json': 'json',
    'text/plain': 'txt',
    'text/markdown': 'md',
    'text/csv': 'csv',
    'text/html': 'html',
    'application/zip': 'zip',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
    'application/msword': 'doc',
    'application/vnd.ms-excel': 'xls',
  };
  return map[mime.toLowerCase()] || 'bin';
}

export class MediaManager {
  private baseDir: string;

  constructor(
    private dbManager: DatabaseManager,
    customBaseDir?: string
  ) {
    this.baseDir = customBaseDir || getMediaBaseDir();
  }

  public getUserMediaDir(userId: string): string {
    const dir = path.join(this.baseDir, userId);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    return dir;
  }

  private async storeLocalObject(params: {
    userId: string;
    buffer: Buffer;
    filename: string;
    mimeType: string;
    folderPrefix?: string;
  }): Promise<{ objectId: string; localFilePath: string; checksum: string }> {
    const { userId, buffer, filename, mimeType, folderPrefix = 'images' } = params;
    const userDir = this.getUserMediaDir(userId);
    const objectId = crypto.randomUUID();
    const ext = getExtensionFromMime(mimeType, filename);
    const localFilePath = path.join(userDir, `${objectId}.${ext}`);
    const checksum = crypto.createHash('sha256').update(buffer).digest('hex');

    await fs.promises.writeFile(localFilePath, buffer);

    this.dbManager.objects.create({
      id: objectId,
      userId,
      storageProvider: 's3',
      bucket: 'saveme-media',
      objectKey: `${userId}/${folderPrefix}/${Date.now()}-${objectId}-${filename}`,
      originalFilename: filename,
      mimeType,
      sizeBytes: buffer.length,
      checksum,
      localPath: localFilePath,
      uploadStatus: 'LOCAL',
    });

    return { objectId, localFilePath, checksum };
  }

  /**
   * Saves a canvas-internal media binary to local disk and SQLite `objects`
   * without creating a Resource card in Workspace Explorer.
   */
  public async saveMediaObject(params: {
    userId: string;
    buffer: Buffer;
    filename: string;
    mimeType: string;
  }): Promise<{ objectId: string; url: string; mimeType: string; sizeBytes: number }> {
    const { userId, buffer, filename, mimeType } = params;
    const { objectId, localFilePath } = await this.storeLocalObject({
      userId,
      buffer,
      filename,
      mimeType,
    });

    console.log(
      `[MediaManager] Saved canvas media object ${filename} (${buffer.length} bytes) locally at ${localFilePath}`
    );

    return {
      objectId,
      url: `saveme-media://${objectId}`,
      mimeType,
      sizeBytes: buffer.length,
    };
  }

  public async saveImage(params: {
    userId: string;
    buffer: Buffer;
    filename: string;
    mimeType: string;
    title: string;
    description?: string | null;
    workspaceId?: string | null;
    parentNodeId?: string | null;
  }): Promise<SqliteResource> {
    const { userId, buffer, filename, mimeType, title, description, workspaceId = null, parentNodeId } = params;

    const { objectId, localFilePath } = await this.storeLocalObject({
      userId,
      buffer,
      filename,
      mimeType,
    });

    // Create Resource in local SQLite
    const resource = this.dbManager.resources.saveImage({
      userId,
      workspaceId,
      parentNodeId: parentNodeId ?? null,
      title: title.trim() || filename,
      description: description?.trim() || null,
      objectId,
      mimeType,
      url: `saveme-media://${objectId}`,
      metadata: {
        originalFilename: filename,
        sizeBytes: buffer.length,
        localPath: localFilePath,
      },
    });

    console.log(`[MediaManager] Saved image ${filename} (${buffer.length} bytes) locally at ${localFilePath}`);
    return resource;
  }

  public async saveFile(params: {
    userId: string;
    buffer: Buffer;
    filename: string;
    mimeType: string;
    title: string;
    description?: string | null;
    workspaceId?: string | null;
    parentNodeId?: string | null;
  }): Promise<SqliteResource> {
    const { userId, buffer, filename, mimeType, title, description, workspaceId = null, parentNodeId } = params;

    const userDir = this.getUserMediaDir(userId);
    const objectId = crypto.randomUUID();
    const ext = getExtensionFromMime(mimeType, filename);
    const localFilePath = path.join(userDir, `${objectId}.${ext}`);

    // Compute checksum
    const checksum = crypto.createHash('sha256').update(buffer).digest('hex');

    // 1. Write file to local disk
    await fs.promises.writeFile(localFilePath, buffer);

    // 2. Insert Object in local SQLite
    this.dbManager.objects.create({
      id: objectId,
      userId,
      storageProvider: 's3',
      bucket: 'saveme-media',
      objectKey: `${userId}/files/${Date.now()}-${objectId}-${filename}`,
      originalFilename: filename,
      mimeType,
      sizeBytes: buffer.length,
      checksum,
      localPath: localFilePath,
      uploadStatus: 'LOCAL',
    });

    // 3. Create Resource in local SQLite
    const resource = this.dbManager.resources.saveFile({
      userId,
      workspaceId,
      parentNodeId: parentNodeId ?? null,
      title: title.trim() || filename,
      description: description?.trim() || null,
      objectId,
      mimeType,
      url: `saveme-media://${objectId}`,
      metadata: {
        originalFilename: filename,
        sizeBytes: buffer.length,
        localPath: localFilePath,
        extension: ext,
        mimeType,
      },
    });

    console.log(`[MediaManager] Saved file ${filename} (${buffer.length} bytes) locally at ${localFilePath}`);
    return resource;
  }

  public async openInSystemApp(objectIdOrResourceId: string): Promise<{ success: boolean; error?: string }> {
    // 1. Check if it's an object ID
    let object = this.dbManager.objects.get(objectIdOrResourceId);

    // 2. If not found, check if it's a resource with an object_id
    if (!object) {
      const resource = this.dbManager.resources.get(objectIdOrResourceId);
      if (resource?.object_id) {
        object = this.dbManager.objects.get(resource.object_id);
      }
    }

    if (!object?.local_path) {
      return { success: false, error: 'File path not found for this resource.' };
    }

    if (!fs.existsSync(object.local_path)) {
      return { success: false, error: `Local file does not exist at ${object.local_path}` };
    }

    try {
      const errorStr = await shell.openPath(object.local_path);
      if (errorStr) {
        return { success: false, error: errorStr };
      }
      return { success: true };
    } catch (err: any) {
      return { success: false, error: err?.message || 'Failed to open file in system application.' };
    }
  }

  public async handleProtocolRequest(
    idOrObjectId: string,
    apiUrl?: string,
    getCookieHeader?: () => Promise<string>
  ): Promise<Response> {
    const activeUserId = this.dbManager.getActiveUserId();
    const object = this.dbManager.objects.get(idOrObjectId);

    // Case 1: Local file specified in object record exists on disk
    if (object?.local_path && fs.existsSync(object.local_path)) {
      try {
        return await net.fetch(`file://${path.resolve(object.local_path)}`);
      } catch (err) {
        console.warn(`[MediaManager] Error fetching file://${object.local_path}:`, err);
      }
    }

    // Case 2: Check user media directories for any matching local file
    const searchDirs = activeUserId ? [this.getUserMediaDir(activeUserId)] : [];
    try {
      if (fs.existsSync(this.baseDir)) {
        const subDirs = fs
          .readdirSync(this.baseDir, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => path.join(this.baseDir, d.name));
        for (const sd of subDirs) {
          if (!searchDirs.includes(sd)) searchDirs.push(sd);
        }
      }
    } catch {
      // Ignore directory enumeration errors
    }

    for (const dir of searchDirs) {
      if (fs.existsSync(dir)) {
        try {
          const matchingFiles = fs.readdirSync(dir).filter((f) => f.startsWith(idOrObjectId));
          if (matchingFiles.length > 0 && matchingFiles[0]) {
            const foundPath = path.join(dir, matchingFiles[0]);
            if (object && !object.local_path) {
              this.dbManager.objects.updateStatus(object.id, 'SYNCED', { localPath: foundPath });
            }
            return await net.fetch(`file://${path.resolve(foundPath)}`);
          }
        } catch {
          // Continue searching next directory
        }
      }
    }

    // Case 3: Remote lazy caching (if online)
    if (apiUrl) {
      const resource = this.dbManager.resources.findByObjectOrId(idOrObjectId);

      // Check if resource already has a matching object on disk under resource.object_id
      if (resource?.object_id && resource.object_id !== idOrObjectId) {
        const linkedObj = this.dbManager.objects.get(resource.object_id);
        if (linkedObj?.local_path && fs.existsSync(linkedObj.local_path)) {
          return await net.fetch(`file://${path.resolve(linkedObj.local_path)}`);
        }
        for (const dir of searchDirs) {
          try {
            const match = fs.readdirSync(dir).find((f) => f.startsWith(resource.object_id!));
            if (match) {
              const foundPath = path.join(dir, match);
              return await net.fetch(`file://${path.resolve(foundPath)}`);
            }
          } catch {
            // Ignore search error
          }
        }
      }

      // Determine the valid remote URL to fetch
      let remoteUrl: string | null = null;
      if (resource?.url?.startsWith('http://') || resource?.url?.startsWith('https://')) {
        remoteUrl = resource.url;
      } else if (resource?.url?.startsWith('/api/v1/')) {
        remoteUrl = `${apiUrl}${resource.url}`;
      } else if (resource?.id) {
        remoteUrl = `${apiUrl}/api/v1/resources/${resource.id}/file`;
      } else if (object?.object_key || !resource) {
        remoteUrl = `${apiUrl}/api/v1/media/objects/${idOrObjectId}/file`;
      }

      if (remoteUrl) {
        try {
          const headers: Record<string, string> = {};
          if (getCookieHeader) {
            try {
              const cookie = await getCookieHeader();
              if (cookie) {
                headers['Cookie'] = cookie;
              }
            } catch (err) {
              console.warn('[MediaManager] Failed to read auth cookies for remote fetch:', err);
            }
          }

          console.log(`[MediaManager] Lazy fetching remote media from: ${remoteUrl}`);
          const res = await net.fetch(remoteUrl, {
            headers,
            credentials: 'include',
          });

          if (res.ok) {
            const effectiveUserId =
              resource?.user_id || activeUserId || object?.user_id || 'default';
            const userDir = this.getUserMediaDir(effectiveUserId);
            const contentType =
              res.headers.get('content-type') ||
              resource?.mime_type ||
              object?.mime_type ||
              'image/png';
            const ext = getExtensionFromMime(
              contentType,
              resource?.title || object?.original_filename
            );
            const targetId = resource?.object_id || object?.id || idOrObjectId;
            const cachePath = path.join(userDir, `${targetId}.${ext}`);

            const arrayBuffer = await res.arrayBuffer();
            const buffer = Buffer.from(arrayBuffer);
            await fs.promises.writeFile(cachePath, buffer);

            const checksum = crypto.createHash('sha256').update(buffer).digest('hex');

            let objectKey = `${effectiveUserId}/images/${targetId}.${ext}`;
            if (resource?.metadata) {
              try {
                const meta = JSON.parse(resource.metadata);
                if (meta.objectKey) objectKey = meta.objectKey;
              } catch {
                // Ignore metadata parse error
              }
            }

            this.dbManager.objects.create({
              id: targetId,
              userId: effectiveUserId,
              storageProvider: 's3',
              bucket: 'saveme-media',
              objectKey,
              originalFilename:
                resource?.title || object?.original_filename || `${targetId}.${ext}`,
              mimeType: contentType,
              sizeBytes: buffer.length,
              checksum,
              localPath: cachePath,
              uploadStatus: 'SYNCED',
            });

            if (resource && !resource.object_id) {
              this.dbManager.resources.updateObjectId(resource.id, targetId);
            }

            console.log(
              `[MediaManager] Successfully cached media locally: ${cachePath} (${buffer.length} bytes)`
            );
            return await net.fetch(`file://${path.resolve(cachePath)}`);
          } else {
            console.warn(
              `[MediaManager] Remote fetch returned HTTP ${res.status} for ${remoteUrl}`
            );
          }
        } catch (err) {
          console.warn(`[MediaManager] Remote lazy fetch failed for ${idOrObjectId}:`, err);
        }
      }
    }

    return new Response('Media Not Found', { status: 404 });
  }

  public deleteMedia(objectId: string): void {
    const object = this.dbManager.objects.get(objectId);
    if (object?.local_path && fs.existsSync(object.local_path)) {
      try {
        fs.unlinkSync(object.local_path);
        console.log(`[MediaManager] Deleted local media file: ${object.local_path}`);
      } catch (err) {
        console.warn(`[MediaManager] Failed to unlink ${object.local_path}:`, err);
      }
    }
  }

  public clearCache(): boolean {
    try {
      const activeUserId = this.dbManager.getActiveUserId();
      if (!activeUserId) return false;
      const userDir = this.getUserMediaDir(activeUserId);
      if (fs.existsSync(userDir)) {
        const files = fs.readdirSync(userDir);
        for (const file of files) {
          try {
            fs.unlinkSync(path.join(userDir, file));
          } catch {
            // Ignore individual delete errors
          }
        }
      }
      return true;
    } catch (err) {
      console.error('[MediaManager] Failed to clear media cache:', err);
      return false;
    }
  }

  public purgeUserMedia(userId: string): { deletedFiles: number; freedBytes: number } {
    try {
      const userDir = this.getUserMediaDir(userId);
      let deletedFiles = 0;
      let freedBytes = 0;
      if (fs.existsSync(userDir)) {
        const files = fs.readdirSync(userDir);
        for (const file of files) {
          try {
            const filePath = path.join(userDir, file);
            const stat = fs.statSync(filePath);
            freedBytes += stat.size;
            fs.unlinkSync(filePath);
            deletedFiles++;
          } catch {
            // Ignore individual delete errors
          }
        }
        try {
          fs.rmdirSync(userDir);
        } catch {
          // Ignore rmdir error if directory not empty
        }
      }
      return { deletedFiles, freedBytes };
    } catch (err) {
      console.error(`[MediaManager] Failed to purge user media for ${userId}:`, err);
      return { deletedFiles: 0, freedBytes: 0 };
    }
  }
}
