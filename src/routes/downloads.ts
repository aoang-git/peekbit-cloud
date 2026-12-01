import { asc, desc, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import type { DatabaseContext } from '../db/index.js';
import * as schema from '../db/schema.js';
import { readContentBlob, resolveBlobPaths } from '../services/storage.js';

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

  return router;
}
