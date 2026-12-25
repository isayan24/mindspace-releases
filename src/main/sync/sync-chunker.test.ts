import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chunkOperationsByByteSize } from './sync-chunker';
import { parseImageDataUrl } from './outbox-sanitizer';

describe('chunkOperationsByByteSize', () => {
  it('partitions operations within maxBytes while keeping single oversized ops solo', () => {
    const ops = [
      { opId: '1', payload: 'a'.repeat(300) },
      { opId: '2', payload: 'b'.repeat(300) },
      { opId: '3', payload: 'c'.repeat(900) }, // > 600 limit on its own
      { opId: '4', payload: 'd'.repeat(100) },
    ];

    const chunks = chunkOperationsByByteSize(ops, 600);
    assert.equal(chunks.length, 4);
    assert.deepEqual(
      chunks.map((c) => c.map((x) => x.opId)),
      [['1'], ['2'], ['3'], ['4']]
    );
  });

  it('packs multiple small operations into a single chunk when under maxBytes', () => {
    const ops = [
      { opId: '1', payload: 'small' },
      { opId: '2', payload: 'small' },
      { opId: '3', payload: 'small' },
    ];

    const chunks = chunkOperationsByByteSize(ops, 1024);
    assert.equal(chunks.length, 1);
    assert.equal(chunks[0]?.length, 3);
  });
});

describe('parseImageDataUrl', () => {
  it('parses base64 data:image URLs into Buffer and MIME type', () => {
    const parsed = parseImageDataUrl('data:image/png;base64,aGVsbG8=');
    assert.ok(parsed);
    assert.equal(parsed.mimeType, 'image/png');
    assert.equal(parsed.buffer.toString('utf8'), 'hello');
  });

  it('returns null for non-image or malformed data URLs', () => {
    assert.equal(parseImageDataUrl('saveme-media://obj-1'), null);
    assert.equal(parseImageDataUrl('data:text/plain;base64,aGVsbG8='), null);
  });
});
