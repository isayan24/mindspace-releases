import type Database from 'better-sqlite3';

export interface ObjectRecord {
  id: string;
  user_id: string;
  storage_provider: string;
  bucket: string;
  object_key: string;
  original_filename: string;
  mime_type: string;
  size_bytes: number;
  checksum: string | null;
  local_path: string | null;
  upload_status: 'LOCAL' | 'SYNCED' | 'FAILED';
  created_at: number;
}

export class ObjectsRepository {
  constructor(private db: Database.Database) {}

  public create(data: {
    id: string;
    userId: string;
    storageProvider?: string;
    bucket?: string;
    objectKey?: string;
    originalFilename: string;
    mimeType: string;
    sizeBytes: number;
    checksum?: string | null;
    localPath?: string | null;
    uploadStatus?: 'LOCAL' | 'SYNCED' | 'FAILED';
    createdAt?: number;
  }): ObjectRecord {
    const now = data.createdAt ?? Date.now();
    const storageProvider = data.storageProvider ?? 's3';
    const bucket = data.bucket ?? 'saveme-media';
    const objectKey = data.objectKey ?? `${data.userId}/${data.id}/${data.originalFilename}`;
    const uploadStatus = data.uploadStatus ?? 'LOCAL';

    const stmt = this.db.prepare(`
      INSERT INTO objects (
        id, user_id, storage_provider, bucket, object_key,
        original_filename, mime_type, size_bytes, checksum,
        local_path, upload_status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        local_path = COALESCE(excluded.local_path, objects.local_path),
        upload_status = excluded.upload_status,
        checksum = COALESCE(excluded.checksum, objects.checksum)
    `);

    stmt.run(
      data.id,
      data.userId,
      storageProvider,
      bucket,
      objectKey,
      data.originalFilename,
      data.mimeType,
      data.sizeBytes,
      data.checksum ?? null,
      data.localPath ?? null,
      uploadStatus,
      now
    );

    return this.get(data.id)!;
  }

  public get(id: string): ObjectRecord | null {
    const stmt = this.db.prepare('SELECT * FROM objects WHERE id = ?');
    const row = stmt.get(id) as ObjectRecord | undefined;
    return row ?? null;
  }

  public getByChecksum(userId: string, checksum: string): ObjectRecord | null {
    const stmt = this.db.prepare('SELECT * FROM objects WHERE user_id = ? AND checksum = ? LIMIT 1');
    const row = stmt.get(userId, checksum) as ObjectRecord | undefined;
    return row ?? null;
  }

  public updateStatus(
    id: string,
    status: 'LOCAL' | 'SYNCED' | 'FAILED',
    patch?: { bucket?: string; objectKey?: string; localPath?: string }
  ): void {
    const updates: string[] = ['upload_status = ?'];
    const values: any[] = [status];

    if (patch?.bucket) {
      updates.push('bucket = ?');
      values.push(patch.bucket);
    }
    if (patch?.objectKey) {
      updates.push('object_key = ?');
      values.push(patch.objectKey);
    }
    if (patch?.localPath !== undefined) {
      updates.push('local_path = ?');
      values.push(patch.localPath);
    }

    values.push(id);
    const stmt = this.db.prepare(`UPDATE objects SET ${updates.join(', ')} WHERE id = ?`);
    stmt.run(...values);
  }

  public listPendingUploads(limit = 20): ObjectRecord[] {
    const stmt = this.db.prepare(
      "SELECT * FROM objects WHERE upload_status = 'LOCAL' ORDER BY created_at ASC LIMIT ?"
    );
    return stmt.all(limit) as ObjectRecord[];
  }

  public listFailedUploads(limit = 20, excludeIds: string[] = []): ObjectRecord[] {
    if (excludeIds.length === 0) {
      const stmt = this.db.prepare(
        "SELECT * FROM objects WHERE upload_status = 'FAILED' ORDER BY created_at ASC LIMIT ?"
      );
      return stmt.all(limit) as ObjectRecord[];
    }
    const placeholders = excludeIds.map(() => '?').join(', ');
    const stmt = this.db.prepare(
      `SELECT * FROM objects WHERE upload_status = 'FAILED' AND id NOT IN (${placeholders}) ORDER BY created_at ASC LIMIT ?`
    );
    return stmt.all(...excludeIds, limit) as ObjectRecord[];
  }

  public delete(id: string): boolean {
    const stmt = this.db.prepare('DELETE FROM objects WHERE id = ?');
    const result = stmt.run(id);
    return result.changes > 0;
  }
}
