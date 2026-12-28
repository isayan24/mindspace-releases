import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { net, shell } from 'electron';
import { getMindSpaceBaseDir, type DatabaseManager } from '../db/database';
import type { SqliteResource } from '../db/types';
import {
  isContainedRealPath,
  isContainedWritablePath,
  isSafeMediaId,
  shouldSkipHtmlCache,
} from './path-containment';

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

const KNOWN_MEDIA_EXTENSIONS = [
  'png', 'jpg', 'jpeg', 'webp', 'gif', 'svg', 'avif', 'bmp', 'ico', 'heic', 'heif', 'tiff', 'tif',
  'pdf', 'md', 'txt', 'csv', 'json', 'html', 'xml', 'yaml', 'yml', 'rtf', 'log', 'sql',
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'py',
  'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods', 'odp',
  'zip', '7z', 'tar', 'gz', 'mp3', 'wav', 'mp4', 'webm', 'bin',
];

const UNSAFE_INLINE_MEDIA_EXTENSIONS = new Set([
  'html', 'htm', 'shtml', 'xhtml', 'svg', 'svgz', 'xml', 'xsl', 'xslt', 'js', 'mjs', 'cjs', 'mht', 'mhtml',
]);

function isSafeOriginMatch(targetUrl: string, apiUrl: string): boolean {
  try {
    return new URL(targetUrl).origin === new URL(apiUrl).origin;
  } catch {
    return false;
  }
}

function findMediaFileByStem(dir: string, targetId: string): string | null {
  if (!isSafeMediaId(targetId) || !fs.existsSync(dir)) {
    return null;
  }
  const resolvedDir = path.resolve(dir);
  for (const ext of KNOWN_MEDIA_EXTENSIONS) {
    const candidate = path.resolve(resolvedDir, `${targetId}.${ext}`);
    if (isContainedRealPath(resolvedDir, candidate)) {
      return candidate;
    }
  }
  return null;
}

function applySafeMediaHeaders(response: Response, filePath: string): Response {
  const headers = new Headers(response.headers);
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Content-Security-Policy', "sandbox; default-src 'none'");
  const ext = path.extname(filePath).replace(/^\./, '').toLowerCase();
  const contentType = (headers.get('content-type') || '').toLowerCase();
  if (
    UNSAFE_INLINE_MEDIA_EXTENSIONS.has(ext) ||
    contentType.includes('text/html') ||
    contentType.includes('image/svg+xml') ||
    contentType.includes('javascript') ||
    contentType.includes('xml')
  ) {
    headers.set(
      'Content-Disposition',
      `attachment; filename="${encodeURIComponent(path.basename(filePath))}"`,
    );
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export class MediaManager {
  private baseDir: string;

  constructor(
    private dbManager: DatabaseManager,
    customBaseDir?: string
  ) {
    this.baseDir = customBaseDir || getMediaBaseDir();
  }

  public getUserMediaDir(userId: string, ensureExists = true): string {
    if (!userId || !/^[a-zA-Z0-9_-]+$/.test(userId)) {
      throw new Error('Invalid userId for media directory');
    }
    const resolvedBase = path.resolve(this.baseDir);
    const dir = path.resolve(resolvedBase, userId);
    if (!dir.startsWith(`${resolvedBase}${path.sep}`)) {
      throw new Error('Media directory path escapes root directory');
    }
    if (ensureExists && !fs.existsSync(dir)) {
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

    const activeUserId = this.dbManager.getActiveUserId();
    if (!activeUserId || object.user_id !== activeUserId) {
      return { success: false, error: 'Access denied for this media object.' };
    }

    const userDir = this.getUserMediaDir(activeUserId, false);
    if (!isContainedRealPath(userDir, object.local_path)) {
      return { success: false, error: 'Media path is outside the active user directory or missing.' };
    }
    const resolvedPath = fs.realpathSync(object.local_path);

    try {
      const errorStr = await shell.openPath(resolvedPath);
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
    getCookieHeader?: () => Promise<string>,
    options?: { method?: string },
  ): Promise<Response> {
    const isHeadRequest = options?.method?.toUpperCase() === 'HEAD';
    const normalizedApiUrl = apiUrl ? apiUrl.replace(/\/+$/, '') : undefined;
    const activeUserId = this.dbManager.getActiveUserId();
    const activeUserDir = activeUserId ? this.getUserMediaDir(activeUserId, false) : null;
    const object = this.dbManager.objects.get(idOrObjectId);

    // Case 1: Local file specified in object record exists strictly inside active user's media dir
    if (
      object?.local_path &&
      activeUserDir &&
      object.user_id === activeUserId &&
      isContainedRealPath(activeUserDir, object.local_path)
    ) {
      try {
        const res = await net.fetch(pathToFileURL(fs.realpathSync(object.local_path)).href);
        return applySafeMediaHeaders(res, object.local_path);
      } catch (err) {
        console.warn(`[MediaManager] Error fetching local media ${object.id}:`, err);
      }
    }

    // Case 2: Probe known extensions directly in the active user's media directory (avoids O(N) readdirSync)
    const searchDirs = activeUserDir ? [activeUserDir] : [];

    for (const dir of searchDirs) {
      try {
        const foundPath = findMediaFileByStem(dir, idOrObjectId);
        if (foundPath) {
          if (object && !object.local_path) {
            this.dbManager.objects.updateStatus(object.id, object.upload_status, { localPath: foundPath });
          }
          const res = await net.fetch(pathToFileURL(fs.realpathSync(foundPath)).href);
          return applySafeMediaHeaders(res, foundPath);
        }
      } catch {
        // Continue searching next directory
      }
    }

    // Case 3: Remote lazy caching (if online)
    if (normalizedApiUrl) {
      const rawResource = this.dbManager.resources.findByObjectOrId(idOrObjectId);
      const resource =
        rawResource && (!activeUserId || rawResource.user_id === activeUserId) ? rawResource : null;

      // Check if resource already has a matching object on disk under resource.object_id
      if (resource?.object_id && resource.object_id !== idOrObjectId) {
        const linkedObj = this.dbManager.objects.get(resource.object_id);
        if (
          linkedObj?.local_path &&
          activeUserDir &&
          linkedObj.user_id === activeUserId &&
          isContainedRealPath(activeUserDir, linkedObj.local_path)
        ) {
          const res = await net.fetch(pathToFileURL(fs.realpathSync(linkedObj.local_path)).href);
          return applySafeMediaHeaders(res, linkedObj.local_path);
        }
        for (const dir of searchDirs) {
          try {
            const foundPath = findMediaFileByStem(dir, resource.object_id);
            if (foundPath) {
              const res = await net.fetch(pathToFileURL(fs.realpathSync(foundPath)).href);
              return applySafeMediaHeaders(res, foundPath);
            }
          } catch {
            // Ignore search error
          }
        }
      }

      // Avoid downloading and caching full remote binaries on HEAD probes
      if (isHeadRequest) {
        return new Response(null, {
          status: 404,
          headers: {
            'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': "sandbox; default-src 'none'",
          },
        });
      }

      // Determine the valid remote URL to fetch (only allow direct external URLs for media resource types)
      const isMediaResource =
        !resource ||
        resource.type === 'IMAGE' ||
        resource.type === 'FILE' ||
        resource.type === 'VIDEO';
      let remoteUrl: string | null = null;
      if (
        isMediaResource &&
        (resource?.url?.startsWith('http://') || resource?.url?.startsWith('https://'))
      ) {
        remoteUrl = resource.url;
      } else if (isMediaResource && resource?.url?.startsWith('/api/v1/')) {
        remoteUrl = `${normalizedApiUrl}${resource.url}`;
      } else if (resource?.id && isMediaResource) {
        remoteUrl = `${normalizedApiUrl}/api/v1/resources/${resource.id}/file`;
      } else if (object?.object_key || !resource) {
        remoteUrl = `${normalizedApiUrl}/api/v1/media/objects/${idOrObjectId}/file`;
      }

      if (remoteUrl) {
        try {
          const sameApiOrigin = isSafeOriginMatch(remoteUrl, normalizedApiUrl);
          const headers: Record<string, string> = {};
          // Only attach MindSpace session cookies when fetching from the trusted API origin
          if (sameApiOrigin && getCookieHeader) {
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
            credentials: sameApiOrigin ? 'include' : 'omit',
          });

          if (res.ok) {
            const contentType =
              res.headers.get('content-type') ||
              resource?.mime_type ||
              object?.mime_type ||
              'image/png';
            if (shouldSkipHtmlCache(contentType, resource?.type)) {
              res.body?.cancel().catch(() => {});
              return new Response('Unexpected HTML response for media resource', {
                status: 502,
                headers: {
                  'X-Content-Type-Options': 'nosniff',
                  'Content-Security-Policy': "sandbox; default-src 'none'",
                },
              });
            }

            const effectiveUserId =
              activeUserId || resource?.user_id || object?.user_id || 'default';
            const userDir = this.getUserMediaDir(effectiveUserId);
            const ext = getExtensionFromMime(
              contentType,
              resource?.title || object?.original_filename
            );
            const rawTargetId = resource?.object_id || object?.id || idOrObjectId;
            if (!isSafeMediaId(rawTargetId)) {
              res.body?.cancel().catch(() => {});
              return new Response('Invalid media identifier', { status: 400 });
            }
            const targetId = rawTargetId;
            const cachePath = path.join(userDir, `${targetId}.${ext}`);
            if (!isContainedWritablePath(userDir, cachePath)) {
              res.body?.cancel().catch(() => {});
              return new Response('Invalid media cache path', { status: 403 });
            }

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
            const cachedRes = await net.fetch(pathToFileURL(path.resolve(cachePath)).href);
            return applySafeMediaHeaders(cachedRes, cachePath);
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

  private deleteFilesInDir(dir: string, removeDir: boolean): { deletedFiles: number; freedBytes: number } {
    let deletedFiles = 0;
    let freedBytes = 0;
    if (!fs.existsSync(dir)) return { deletedFiles, freedBytes };

    const files = fs.readdirSync(dir);
    for (const file of files) {
      try {
        const filePath = path.join(dir, file);
        const stat = fs.lstatSync(filePath);
        if (!stat.isFile() && !stat.isSymbolicLink()) continue;
        fs.unlinkSync(filePath);
        freedBytes += stat.size;
        deletedFiles++;
      } catch {
        // Ignore individual delete errors
      }
    }
    if (removeDir) {
      try {
        fs.rmdirSync(dir);
      } catch {
        // Ignore rmdir error if directory not empty
      }
    }
    return { deletedFiles, freedBytes };
  }

  public clearCache(): { deletedFiles: number; freedBytes: number } {
    try {
      const activeUserId = this.dbManager.getActiveUserId();
      if (!activeUserId) return { deletedFiles: 0, freedBytes: 0 };
      return this.deleteFilesInDir(this.getUserMediaDir(activeUserId, false), false);
    } catch (err) {
      console.error('[MediaManager] Failed to clear media cache:', err);
      return { deletedFiles: 0, freedBytes: 0 };
    }
  }

  public purgeUserMedia(userId: string): { deletedFiles: number; freedBytes: number } {
    try {
      return this.deleteFilesInDir(this.getUserMediaDir(userId, false), true);
    } catch (err) {
      console.error(`[MediaManager] Failed to purge user media for ${userId}:`, err);
      return { deletedFiles: 0, freedBytes: 0 };
    }
  }
}
