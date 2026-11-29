import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface StoredBlobResult {
  sha256: string;
  size: number;
  relativePath: string;
  absolutePath: string;
  publicUrlPath: string;
}

export function computeSha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function resolveBlobPaths(storageDir: string, sha256: string): {
  relativePath: string;
  absolutePath: string;
  publicUrlPath: string;
} {
  const normalized = sha256.toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(normalized)) {
    throw new Error(`非法的 SHA256 哈希: ${sha256}`);
  }
  const prefix = normalized.slice(0, 2);
  const relativePath = `blobs/${prefix}/${normalized}`;
  return {
    relativePath,
    absolutePath: path.join(storageDir, 'blobs', prefix, normalized),
    publicUrlPath: `/storage/${relativePath}`,
  };
}

/**
 * 按 SHA256 内容寻址原子写入 Blob；若相同哈希实体已存在则直接去重复用。
 */
export function saveContentBlob(
  storageDir: string,
  bytes: Uint8Array,
): StoredBlobResult {
  const sha256 = computeSha256Hex(bytes);
  const paths = resolveBlobPaths(storageDir, sha256);

  if (!fs.existsSync(paths.absolutePath)) {
    fs.mkdirSync(path.dirname(paths.absolutePath), { recursive: true });
    const tmpDir = path.join(storageDir, 'tmp');
    fs.mkdirSync(tmpDir, { recursive: true });
    const tmpPath = path.join(tmpDir, `${randomUUID()}.tmp`);
    fs.writeFileSync(tmpPath, bytes);
    try {
      fs.renameSync(tmpPath, paths.absolutePath);
    } catch (err) {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
      if (!fs.existsSync(paths.absolutePath)) {
        throw err;
      }
    }
  }

  return {
    sha256,
    size: bytes.byteLength,
    ...paths,
  };
}

export function readContentBlob(
  storageDir: string,
  sha256: string,
): Buffer | null {
  const { absolutePath } = resolveBlobPaths(storageDir, sha256);
  if (!fs.existsSync(absolutePath)) {
    return null;
  }
  return fs.readFileSync(absolutePath);
}
