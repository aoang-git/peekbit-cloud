import { and, asc, desc, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import type { DatabaseContext } from '../db/index.js';
import * as schema from '../db/schema.js';
import { readContentBlob, resolveBlobPaths } from '../services/storage.js';

export function createFirmwareRoutes(deps: {
  dbCtx: DatabaseContext;
  storageDir: string;
}): Hono {
  const router = new Hono();

  /**
   * 硬件 × 功能固件 × 控制面板注册列表（供 Studio 与后台分级展示）。
   */
  router.get('/firmware-apps', (c) => {
    const boardId = c.req.query('boardId')?.trim();
    const conditions = [eq(schema.firmwareApps.isActive, 1)];
    if (boardId) {
      conditions.push(eq(schema.firmwareApps.boardId, boardId));
    }

    const items = deps.dbCtx.db
      .select()
      .from(schema.firmwareApps)
      .where(and(...conditions))
      .orderBy(asc(schema.firmwareApps.sortOrder), asc(schema.firmwareApps.firmwareId))
      .all();

    return c.json({ items });
  });

  /**
   * 官方已发布的 .ufs2 固件版本列表（支持按 boardId / appId / firmwareId / channel / latestOnly 筛选）。
   */
  router.get('/firmwares', (c) => {
    const boardId = c.req.query('boardId')?.trim();
    const appId = c.req.query('appId')?.trim();
    const firmwareId = c.req.query('firmwareId')?.trim();
    const channel = c.req.query('channel')?.trim();
    const latestOnly = c.req.query('latestOnly') === 'true';

    const conditions = [
      eq(schema.firmwares.status, 'published'),
      eq(schema.firmwareApps.isActive, 1),
    ];

    if (boardId) conditions.push(eq(schema.firmwares.boardId, boardId));
    if (appId) conditions.push(eq(schema.firmwares.appId, appId));
    if (firmwareId) conditions.push(eq(schema.firmwares.firmwareId, firmwareId));
    if (channel === 'stable' || channel === 'beta') {
      conditions.push(eq(schema.firmwares.channel, channel));
    }
    if (latestOnly) conditions.push(eq(schema.firmwares.isLatest, 1));

    const rows = deps.dbCtx.db
      .select({
        id: schema.firmwares.id,
        firmwareId: schema.firmwares.firmwareId,
        boardId: schema.firmwares.boardId,
        appId: schema.firmwares.appId,
        panelId: schema.firmwareApps.panelId,
        name: schema.firmwareApps.displayName,
        channel: schema.firmwares.channel,
        version: schema.firmwares.version,
        buildVer: schema.firmwares.buildVer,
        securityVer: schema.firmwares.securityVer,
        minBootVer: schema.firmwares.minBootVer,
        series: schema.firmwares.series,
        hardware: schema.firmwares.hardware,
        layout: schema.firmwares.layout,
        keyId: schema.firmwares.keyId,
        imageLen: schema.firmwares.imageLen,
        declaredImageLimit: schema.firmwares.declaredImageLimit,
        fileSha256: schema.firmwares.fileSha256,
        fileSize: schema.firmwares.fileSize,
        summary: schema.firmwares.summary,
        releaseNotes: schema.firmwares.releaseNotes,
        isLatest: schema.firmwares.isLatest,
        createdAt: schema.firmwares.createdAt,
      })
      .from(schema.firmwares)
      .innerJoin(
        schema.firmwareApps,
        eq(schema.firmwares.firmwareId, schema.firmwareApps.firmwareId),
      )
      .where(and(...conditions))
      .orderBy(
        desc(schema.firmwares.isLatest),
        desc(schema.firmwares.buildVer),
        desc(schema.firmwares.createdAt),
      )
      .all();

    const items = rows.map((row) => ({
      ...row,
      isLatest: row.isLatest === 1,
      downloadUrl: resolveBlobPaths(deps.storageDir, row.fileSha256).publicUrlPath,
      directDownloadPath: `/v1/firmwares/${row.id}/download`,
    }));

    return c.json({ items });
  });

  /**
   * 附带友好文件名的 .ufs2 下载端点（同时支持前端通过 Caddy /storage/blobs/... 直接拉取）。
   */
  router.get('/firmwares/:id/download', (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0) {
      return c.json({ error: 'INVALID_ID', message: '非法的固件 ID' }, 400);
    }

    const fw = deps.dbCtx.db
      .select()
      .from(schema.firmwares)
      .where(
        and(
          eq(schema.firmwares.id, id),
          eq(schema.firmwares.status, 'published'),
        ),
      )
      .get();

    if (!fw) {
      return c.json({ error: 'NOT_FOUND', message: '固件版本不存在或已下架' }, 404);
    }

    const blob = readContentBlob(deps.storageDir, fw.fileSha256);
    if (!blob) {
      return c.json({ error: 'BLOB_MISSING', message: '固件实体文件缺失' }, 500);
    }

    const safeName = `${fw.firmwareId}-${fw.version}`.replace(/[^a-zA-Z0-9._-]/g, '_');
    return new Response(new Uint8Array(blob), {
      status: 200,
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(blob.byteLength),
        'Content-Disposition': `attachment; filename="${safeName}.ufs2"`,
        'ETag': `"${fw.fileSha256}"`,
        'Cache-Control': 'public, max-age=31536000, immutable',
      },
    });
  });

  return router;
}
