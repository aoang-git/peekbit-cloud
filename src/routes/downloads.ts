import { asc, desc, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import type { DatabaseContext } from '../db/index.js';
import * as schema from '../db/schema.js';
import { readContentBlob, resolveBlobPaths } from '../services/storage.js';

interface StoredDownloadImage {
  sha256: string;
  mimeType: string;
}

export interface StoredDownloadLink {
  label: string;
  url: string;
}

export function parseDownloadLinks(row: {
  linksJson?: string | null;
  websiteUrl?: string | null;
  githubUrl?: string | null;
}): StoredDownloadLink[] {
  if (row.linksJson) {
    try {
      const parsed = JSON.parse(row.linksJson);
      if (Array.isArray(parsed) && parsed.length > 0) {
        return parsed
          .filter(
            (x): x is StoredDownloadLink =>
              Boolean(x) &&
              typeof x === 'object' &&
              typeof (x as StoredDownloadLink).label === 'string' &&
              (x as StoredDownloadLink).label.trim().length > 0 &&
              typeof (x as StoredDownloadLink).url === 'string' &&
              (x as StoredDownloadLink).url.trim().length > 0,
          )
          .map((x) => ({ label: x.label.trim(), url: x.url.trim() }));
      }
    } catch {
      // ignore malformed json
    }
  }
  const fallback: StoredDownloadLink[] = [];
  if (row.websiteUrl?.trim()) fallback.push({ label: '官网', url: row.websiteUrl.trim() });
  if (row.githubUrl?.trim()) fallback.push({ label: 'GitHub', url: row.githubUrl.trim() });
  return fallback;
}

export function parseDownloadImagesJson(raw: string | null | undefined): StoredDownloadImage[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (x): x is StoredDownloadImage =>
        Boolean(x) &&
        typeof x === 'object' &&
        typeof (x as StoredDownloadImage).sha256 === 'string' &&
        (x as StoredDownloadImage).sha256.length > 0 &&
        typeof (x as StoredDownloadImage).mimeType === 'string',
    );
  } catch {
    return [];
  }
}

export function formatDownloadImages(
  storageDir: string,
  downloadId: number,
  imagesJson: string | null | undefined,
) {
  return parseDownloadImagesJson(imagesJson).map((img) => ({
    sha256: img.sha256,
    mimeType: img.mimeType,
    url: resolveBlobPaths(storageDir, img.sha256).publicUrlPath,
    directPath: `/v1/downloads/${downloadId}/images/${img.sha256}`,
  }));
}

function sanitizeAsciiFallback(fileName: string): string {
  const ascii = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return ascii || 'download.bin';
}

export function createDownloadRoutes(deps: {
  dbCtx: DatabaseContext;
  storageDir: string;
}): Hono {
  const router = new Hono();

  /**
   * 公开资源下载列表（上位机、3D 外壳模型等）。
   */
  router.get('/downloads', (c) => {
    const rows = deps.dbCtx.db
      .select()
      .from(schema.downloadFiles)
      .orderBy(asc(schema.downloadFiles.sortOrder), desc(schema.downloadFiles.createdAt))
      .all();

    const items = rows.map((row) => ({
      id: row.id,
      fileName: row.fileName,
      description: row.description,
      mimeType: row.mimeType,
      fileSha256: row.fileSha256,
      fileSize: row.fileSize,
      websiteUrl: row.websiteUrl,
      githubUrl: row.githubUrl,
      links: parseDownloadLinks(row),
      images: formatDownloadImages(deps.storageDir, row.id, row.imagesJson),
      downloadsCount: row.downloadsCount,
      sortOrder: row.sortOrder,
      downloadUrl: resolveBlobPaths(deps.storageDir, row.fileSha256).publicUrlPath,
      directDownloadPath: `/v1/downloads/${row.id}/download`,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    }));

    return c.json({ items });
  });

  /**
   * 带原始文件名（含 UTF-8 后缀）的资源文件下载端点，自动递增下载计数。
   */
  router.get('/downloads/:id/download', (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0) {
      return c.json({ error: 'INVALID_ID', message: '非法的资源文件 ID' }, 400);
    }

    const item = deps.dbCtx.db
      .select()
      .from(schema.downloadFiles)
      .where(eq(schema.downloadFiles.id, id))
      .get();

    if (!item) {
      return c.json({ error: 'NOT_FOUND', message: '资源文件不存在' }, 404);
    }

    const blob = readContentBlob(deps.storageDir, item.fileSha256);
    if (!blob) {
      return c.json({ error: 'BLOB_MISSING', message: '文件实体缺失，请联系管理员重新上传' }, 404);
    }

    deps.dbCtx.db
      .update(schema.downloadFiles)
      .set({
        downloadsCount: sql`${schema.downloadFiles.downloadsCount} + 1`,
      })
      .where(eq(schema.downloadFiles.id, id))
      .run();

    const fallbackName = sanitizeAsciiFallback(item.fileName);
    const encodedName = encodeURIComponent(item.fileName);

    return new Response(new Uint8Array(blob), {
      status: 200,
      headers: {
        'Content-Type': item.mimeType || 'application/octet-stream',
        'Content-Length': String(blob.byteLength),
        'Content-Disposition': `attachment; filename="${fallbackName}"; filename*=UTF-8''${encodedName}`,
        'Cache-Control': 'no-cache',
      },
    });
  });

  /**
   * 资源附加图片（实物图、二维码等）读取端点。
   */
  router.get('/downloads/:id/images/:sha256', (c) => {
    const id = Number(c.req.param('id'));
    const sha256 = c.req.param('sha256')?.trim() ?? '';
    if (!Number.isInteger(id) || id <= 0 || !/^[a-f0-9]{64}$/i.test(sha256)) {
      return c.json({ error: 'INVALID_PARAMS', message: '非法的图片参数' }, 400);
    }

    const item = deps.dbCtx.db
      .select({ imagesJson: schema.downloadFiles.imagesJson })
      .from(schema.downloadFiles)
      .where(eq(schema.downloadFiles.id, id))
      .get();

    if (!item) {
      return c.json({ error: 'NOT_FOUND', message: '资源文件不存在' }, 404);
    }

    const matched = parseDownloadImagesJson(item.imagesJson).find(
      (img) => img.sha256.toLowerCase() === sha256.toLowerCase(),
    );
    if (!matched) {
      return c.json({ error: 'IMAGE_NOT_FOUND', message: '图片不存在' }, 404);
    }

    const blob = readContentBlob(deps.storageDir, matched.sha256);
    if (!blob) {
      return c.json({ error: 'BLOB_MISSING', message: '图片实体缺失' }, 404);
    }

    return new Response(new Uint8Array(blob), {
      status: 200,
      headers: {
        'Content-Type': matched.mimeType || 'image/png',
        'Content-Length': String(blob.byteLength),
        ETag: `"${matched.sha256}"`,
        'Cache-Control': 'public, max-age=31536000, immutable',
      },
    });
  });

  return router;
}
