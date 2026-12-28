import fs from 'node:fs';
import path from 'node:path';

const SAFE_MEDIA_ID_RE = /^[a-zA-Z0-9._-]+$/;

/**
 * Validates that a media/object identifier is safe as a filename stem and
 * cannot traverse directories (explicitly rejects `.` and `..`).
 */
export function isSafeMediaId(id: string): boolean {
  return Boolean(id) && id !== '.' && id !== '..' && SAFE_MEDIA_ID_RE.test(id);
}

/**
 * Resolves symlinks on both `baseDir` and `targetPath` and returns `true`
 * only if `targetPath` exists strictly inside `baseDir`.
 */
export function isContainedRealPath(baseDir: string, targetPath: string): boolean {
  try {
    const realBase = fs.realpathSync(baseDir);
    const realTarget = fs.realpathSync(targetPath);
    return realTarget.startsWith(`${realBase}${path.sep}`);
  } catch {
    return false;
  }
}

/**
 * Validates a target path before writing a new file, resolving symlinks on its
 * parent directory (and ensuring no symlink escape if the file already exists).
 */
export function isContainedWritablePath(baseDir: string, targetPath: string): boolean {
  try {
    const realBase = fs.realpathSync(baseDir);
    const parentDir = path.dirname(targetPath);
    const realParent = fs.realpathSync(parentDir);
    const resolved = path.resolve(realParent, path.basename(targetPath));
    if (!resolved.startsWith(`${realBase}${path.sep}`)) {
      return false;
    }
    if (fs.existsSync(targetPath)) {
      return isContainedRealPath(baseDir, targetPath);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Prevents captive-portal or error-page HTML responses from being permanently
 * cached as `SYNCED` binaries for image/video resources.
 */
export function shouldSkipHtmlCache(contentType: string, resourceType?: string | null): boolean {
  if (resourceType !== 'IMAGE' && resourceType !== 'VIDEO') {
    return false;
  }
  return contentType.toLowerCase().includes('text/html');
}
