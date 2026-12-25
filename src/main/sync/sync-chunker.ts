export const DEFAULT_SYNC_BATCH_MAX_BYTES = 512 * 1024; // 512 KiB

/**
 * Partitions sync operations into sequential batches whose serialized JSON size
 * stays within `maxBytes`. Guarantees at least 1 operation per chunk so an
 * individually large vector-only operation still transmits independently.
 */
export function chunkOperationsByByteSize<T>(
  operations: T[],
  maxBytes = DEFAULT_SYNC_BATCH_MAX_BYTES
): T[][] {
  if (operations.length === 0) return [];

  const envelopeBytes = Buffer.byteLength('{"operations":[]}', 'utf8');
  const chunks: T[][] = [];
  let currentChunk: T[] = [];
  let currentBytes = envelopeBytes;

  for (const op of operations) {
    const serializedOp = JSON.stringify(op);
    const opBytes = Buffer.byteLength(serializedOp, 'utf8') + (currentChunk.length > 0 ? 1 : 0);

    if (currentChunk.length > 0 && currentBytes + opBytes > maxBytes) {
      chunks.push(currentChunk);
      currentChunk = [op];
      currentBytes = envelopeBytes + Buffer.byteLength(serializedOp, 'utf8');
    } else {
      currentChunk.push(op);
      currentBytes += opBytes;
    }
  }

  if (currentChunk.length > 0) {
    chunks.push(currentChunk);
  }

  return chunks;
}
