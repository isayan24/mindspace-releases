import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isContainedRealPath,
  isContainedWritablePath,
  isSafeMediaId,
  shouldSkipHtmlCache,
} from './path-containment';

describe('media path containment & caching guards', () => {
  it('rejects dot segments and unsafe characters in media IDs', () => {
    assert.equal(isSafeMediaId('abc-123_def.png'), true);
    assert.equal(isSafeMediaId('.'), false);
    assert.equal(isSafeMediaId('..'), false);
    assert.equal(isSafeMediaId('../secret'), false);
    assert.equal(isSafeMediaId(''), false);
  });

  it('blocks symlink escapes outside user media dir', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-media-test-'));
    try {
      const userDir = path.join(tmpRoot, 'user-a');
      const outsideFile = path.join(tmpRoot, 'outside.txt');
      const insideFile = path.join(userDir, 'safe.png');
      const escapeLink = path.join(userDir, 'evil.png');

      fs.mkdirSync(userDir, { recursive: true });
      fs.writeFileSync(outsideFile, 'secret');
      fs.writeFileSync(insideFile, 'ok');
      fs.symlinkSync(outsideFile, escapeLink);

      assert.equal(isContainedRealPath(userDir, insideFile), true);
      assert.equal(isContainedRealPath(userDir, escapeLink), false);
      assert.equal(isContainedRealPath(userDir, outsideFile), false);
      assert.equal(isContainedWritablePath(userDir, path.join(userDir, 'new.png')), true);
      assert.equal(isContainedWritablePath(userDir, escapeLink), false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('skips caching HTML error responses for IMAGE and VIDEO resources only', () => {
    assert.equal(shouldSkipHtmlCache('text/html; charset=utf-8', 'IMAGE'), true);
    assert.equal(shouldSkipHtmlCache('text/html', 'VIDEO'), true);
    assert.equal(shouldSkipHtmlCache('text/html', 'FILE'), false);
    assert.equal(shouldSkipHtmlCache('image/png', 'IMAGE'), false);
  });
});
