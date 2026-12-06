import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import type { DatabaseContext } from '../db/index.js';
import * as schema from '../db/schema.js';
import { requireAdmin, type AuthVariables } from '../middleware/auth.js';
import { resolveBlobPaths, saveContentBlob } from '../services/storage.js';
import {
  formatDownloadImages,
  parseDownloadImagesJson,
  parseDownloadLinks,
  type StoredDownloadLink,
} from './downloads.js';
import { hashPassword } from '../services/password.js';
import { getBoardSpec } from '../validators/boards.js';
import { parseAndValidateUfs2 } from '../validators/ufs2.js';

const MAX_UFS2_UPLOAD_BYTES = 1024 * 1024; // 1 MiB
const MAX_DOWNLOAD_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MiB
const MAX_DOWNLOAD_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MiB
const MAX_DOWNLOAD_IMAGES = 6;
const MAX_DOWNLOAD_LINKS = 8;
const ALLOWED_IMAGE_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

function sanitizeOptionalHttpUrl(raw: string): string | null {
  const trimmed = raw.trim().slice(0, 500);
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function sanitizeDownloadLinks(
  raw: unknown,
): { ok: true; links: StoredDownloadLink[] } | { ok: false; message: string } {
  if (!Array.isArray(raw)) {
    return { ok: false, message: '跳转链接格式无效' };
  }
  const result: StoredDownloadLink[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') {
      return { ok: false, message: '跳转链接项格式无效' };
    }
    const label = String((entry as { label?: unknown }).label ?? '').trim().slice(0, 40);
    const urlRaw = String((entry as { url?: unknown }).url ?? '').trim();
    if (!label && !urlRaw) continue;
    if (!label || !urlRaw) {
      return { ok: false, message: '请同时填写链接名称与链接地址' };
    }
    const cleanUrl = sanitizeOptionalHttpUrl(urlRaw);
    if (!cleanUrl) {
      return { ok: false, message: `链接「${label}」的地址必须为合法的 http/https 地址` };
    }
    result.push({ label, url: cleanUrl });
    if (result.length > MAX_DOWNLOAD_LINKS) {
      return { ok: false, message: `最多添加 ${MAX_DOWNLOAD_LINKS} 个跳转链接` };
    }
  }
  return { ok: true, links: result };
}

function sanitizeDownloadFileName(raw: string): string {
  const base = raw.trim().replace(/^.*[/\\]/, '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_');
  return base.slice(0, 160);
}

const PatchDownloadFileSchema = z.object({
  fileName: z.string().trim().min(1).max(160).optional(),
  description: z.string().trim().max(300).optional(),
  websiteUrl: z.string().trim().max(500).optional(),
  githubUrl: z.string().trim().max(500).optional(),
  links: z
    .array(
      z.object({
        label: z.string().max(40),
        url: z.string().max(500),
      }),
    )
    .max(MAX_DOWNLOAD_LINKS)
    .optional(),
  sortOrder: z.number().int().min(0).max(1000).optional(),
});

const CreateFirmwareAppSchema = z.object({
  firmwareId: z
    .string()
    .trim()
    .min(3)
    .max(64)
    .regex(/^[a-zA-Z0-9._-]+$/, 'firmwareId 仅支持字母、数字、点、下划线和连字符'),
  boardId: z.string().trim().min(1),
  appId: z.string().trim().min(1),
  panelId: z.string().trim().min(1).max(64),
  displayName: z.string().trim().min(1).max(80),
  summary: z.string().trim().max(300).default(''),
  sortOrder: z.number().int().min(0).max(1000).default(0),
});

const PatchFirmwareAppSchema = z.object({
  panelId: z.string().trim().min(1).max(64).optional(),
  displayName: z.string().trim().min(1).max(80).optional(),
  summary: z.string().trim().max(300).optional(),
  sortOrder: z.number().int().min(0).max(1000).optional(),
  isActive: z.boolean().optional(),
});

const PatchFirmwareSchema = z.object({
  channel: z.enum(['stable', 'beta']).optional(),
  isLatest: z.boolean().optional(),
  status: z.enum(['published', 'yanked']).optional(),
  summary: z.string().trim().max(300).optional(),
  releaseNotes: z.string().trim().max(4000).optional(),
});

const PatchUserSchema = z.object({
  newPassword: z.string().min(6, '新密码至少 6 位').max(128).optional(),
  isBanned: z.boolean().optional(),
  role: z.enum(['user', 'admin']).optional(),
});

const PatchCommunityItemSchema = z.object({
  status: z.enum(['published', 'hidden']).optional(),
  featured: z.boolean().optional(),
});

function writeAudit(
  dbCtx: DatabaseContext,
  actorId: number,
  action: string,
  targetType: string,
  targetId: string,
  meta: Record<string, unknown> = {},
) {
  dbCtx.db
    .insert(schema.auditLogs)
    .values({
      actorId,
      action,
      targetType,
      targetId,
      metaJson: JSON.stringify(meta),
      createdAt: Date.now(),
    })
    .run();
}

export function createAdminRoutes(deps: {
  dbCtx: DatabaseContext;
  storageDir: string;
}): Hono<{ Variables: AuthVariables }> {
  const router = new Hono<{ Variables: AuthVariables }>();
  router.use('*', requireAdmin);

  // ---------- 1. 硬件 × 功能固件 × 面板注册管理 ----------

  router.get('/firmware-apps', (c) => {
    const boardId = c.req.query('boardId')?.trim();
    const items = boardId
      ? deps.dbCtx.db
          .select()
          .from(schema.firmwareApps)
          .where(eq(schema.firmwareApps.boardId, boardId))
          .orderBy(asc(schema.firmwareApps.sortOrder), asc(schema.firmwareApps.firmwareId))
          .all()
      : deps.dbCtx.db
          .select()
          .from(schema.firmwareApps)
          .orderBy(
            asc(schema.firmwareApps.boardId),
            asc(schema.firmwareApps.sortOrder),
            asc(schema.firmwareApps.firmwareId),
          )
          .all();

    return c.json({ items });
  });

  router.post('/firmware-apps', async (c) => {
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ error: 'INVALID_JSON', message: '请求体必须为 JSON' }, 400);
    }

    const parsed = CreateFirmwareAppSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        {
          error: 'VALIDATION_ERROR',
          message: parsed.error.issues[0]?.message ?? '参数不合法',
        },
        400,
      );
    }

    const data = parsed.data;
    const board = getBoardSpec(data.boardId);
    if (!board) {
      return c.json({ error: 'UNKNOWN_BOARD', message: `未知硬件型号: ${data.boardId}` }, 400);
    }
    if (!board.supportedApps.includes(data.appId)) {
      return c.json(
        {
          error: 'UNSUPPORTED_APP',
          message: `${board.displayName} 不支持固件形态 ${data.appId}`,
        },
        400,
      );
    }

    const exists = deps.dbCtx.db
      .select({ firmwareId: schema.firmwareApps.firmwareId })
      .from(schema.firmwareApps)
      .where(eq(schema.firmwareApps.firmwareId, data.firmwareId))
      .get();
    if (exists) {
      return c.json({ error: 'DUPLICATE_FIRMWARE_APP', message: 'firmwareId 已存在' }, 409);
    }

    const now = Date.now();
    deps.dbCtx.db
      .insert(schema.firmwareApps)
      .values({
        firmwareId: data.firmwareId,
        boardId: data.boardId,
        appId: data.appId,
        panelId: data.panelId,
        displayName: data.displayName,
        summary: data.summary,
        sortOrder: data.sortOrder,
        isActive: 1,
        createdAt: now,
      })
      .run();

    const admin = c.get('user')!;
    writeAudit(deps.dbCtx, admin.id, 'firmware_app.create', 'firmware_app', data.firmwareId, {
      boardId: data.boardId,
      appId: data.appId,
      panelId: data.panelId,
    });

    const created = deps.dbCtx.db
      .select()
      .from(schema.firmwareApps)
      .where(eq(schema.firmwareApps.firmwareId, data.firmwareId))
      .get();

    return c.json({ item: created }, 201);
  });

  router.patch('/firmware-apps/:firmwareId', async (c) => {
    const firmwareId = c.req.param('firmwareId');
    const existing = deps.dbCtx.db
      .select()
      .from(schema.firmwareApps)
      .where(eq(schema.firmwareApps.firmwareId, firmwareId))
      .get();
    if (!existing) {
      return c.json({ error: 'NOT_FOUND', message: '固件形态不存在' }, 404);
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ error: 'INVALID_JSON', message: '请求体必须为 JSON' }, 400);
    }

    const parsed = PatchFirmwareAppSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        { error: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '参数不合法' },
        400,
      );
    }

    const patch = parsed.data;
    deps.dbCtx.db
      .update(schema.firmwareApps)
      .set({
        panelId: patch.panelId ?? existing.panelId,
        displayName: patch.displayName ?? existing.displayName,
        summary: patch.summary ?? existing.summary,
        sortOrder: patch.sortOrder ?? existing.sortOrder,
        isActive:
          patch.isActive === undefined ? existing.isActive : patch.isActive ? 1 : 0,
      })
      .where(eq(schema.firmwareApps.firmwareId, firmwareId))
      .run();

    const admin = c.get('user')!;
    writeAudit(deps.dbCtx, admin.id, 'firmware_app.update', 'firmware_app', firmwareId, patch);

    const updated = deps.dbCtx.db
      .select()
      .from(schema.firmwareApps)
      .where(eq(schema.firmwareApps.firmwareId, firmwareId))
      .get();
    return c.json({ item: updated });
  });

  // ---------- 2. .ufs2 固件版本发布与下架 ----------

  router.get('/firmwares', (c) => {
    const boardId = c.req.query('boardId')?.trim();
    const firmwareId = c.req.query('firmwareId')?.trim();

    const conditions = [];
    if (boardId) conditions.push(eq(schema.firmwares.boardId, boardId));
    if (firmwareId) conditions.push(eq(schema.firmwares.firmwareId, firmwareId));

    const query = deps.dbCtx.db
      .select({
        id: schema.firmwares.id,
        firmwareId: schema.firmwares.firmwareId,
        boardId: schema.firmwares.boardId,
        appId: schema.firmwares.appId,
        panelId: schema.firmwareApps.panelId,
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
        status: schema.firmwares.status,
        createdAt: schema.firmwares.createdAt,
      })
      .from(schema.firmwares)
      .innerJoin(
        schema.firmwareApps,
        eq(schema.firmwares.firmwareId, schema.firmwareApps.firmwareId),
      );

    const rows = (
      conditions.length > 0 ? query.where(and(...conditions)) : query
    )
      .orderBy(desc(schema.firmwares.createdAt))
      .all();

    return c.json({
      items: rows.map((row) => ({
        ...row,
        isLatest: row.isLatest === 1,
        downloadUrl: resolveBlobPaths(deps.storageDir, row.fileSha256).publicUrlPath,
      })),
    });
  });

  router.post('/firmwares', async (c) => {
    let form: FormData;
    try {
      form = await c.req.formData();
    } catch {
      return c.json(
        { error: 'INVALID_MULTIPART', message: '请使用 multipart/form-data 上传 .ufs2 文件' },
        400,
      );
    }

    const file = form.get('file');
    if (!(file instanceof File)) {
      return c.json({ error: 'MISSING_FILE', message: '缺少 file 字段' }, 400);
    }
    if (file.size === 0 || file.size > MAX_UFS2_UPLOAD_BYTES) {
      return c.json(
        { error: 'INVALID_FILE_SIZE', message: '.ufs2 文件大小必须在 1 B ~ 1 MiB 之间' },
        400,
      );
    }

    const metaParsed = z
      .object({
        firmwareId: z.string().trim().min(1),
        channel: z.enum(['stable', 'beta']).default('stable'),
        version: z.string().trim().min(1).max(32),
        summary: z.string().trim().max(300).default(''),
        releaseNotes: z.string().trim().max(4000).default(''),
        setLatest: z
          .enum(['true', 'false'])
          .default('true')
          .transform((v) => v === 'true'),
      })
      .safeParse({
        firmwareId: form.get('firmwareId'),
        channel: form.get('channel') ?? 'stable',
        version: form.get('version'),
        summary: form.get('summary') ?? '',
        releaseNotes: form.get('releaseNotes') ?? '',
        setLatest: form.get('setLatest') ?? 'true',
      });

    if (!metaParsed.success) {
      return c.json(
        { error: 'VALIDATION_ERROR', message: metaParsed.error.issues[0]?.message ?? '参数不合法' },
        400,
      );
    }

    const meta = metaParsed.data;
    const app = deps.dbCtx.db
      .select()
      .from(schema.firmwareApps)
      .where(eq(schema.firmwareApps.firmwareId, meta.firmwareId))
      .get();

    if (!app) {
      return c.json(
        { error: 'UNKNOWN_FIRMWARE_APP', message: `未注册的 firmwareId: ${meta.firmwareId}` },
        404,
      );
    }

    const bytes = new Uint8Array(await file.arrayBuffer());
    let parsedUfs2;
    try {
      parsedUfs2 = parseAndValidateUfs2(bytes, app.boardId);
    } catch (err) {
      return c.json(
        {
          error: 'INVALID_UFS2',
          message: err instanceof Error ? err.message : '.ufs2 校验失败',
        },
        400,
      );
    }

    const stored = saveContentBlob(deps.storageDir, bytes);
    const admin = c.get('user')!;
    const now = Date.now();

    const createdId = deps.dbCtx.sqlite.transaction(() => {
      if (meta.setLatest) {
        deps.dbCtx.db
          .update(schema.firmwares)
          .set({ isLatest: 0 })
          .where(
            and(
              eq(schema.firmwares.firmwareId, app.firmwareId),
              eq(schema.firmwares.channel, meta.channel),
            ),
          )
          .run();
      }

      const insertRes = deps.dbCtx.db
        .insert(schema.firmwares)
        .values({
          firmwareId: app.firmwareId,
          boardId: app.boardId,
          appId: app.appId,
          channel: meta.channel,
          version: meta.version,
          buildVer: parsedUfs2.buildVer,
          securityVer: parsedUfs2.securityVer,
          minBootVer: parsedUfs2.minBootVer,
          series: parsedUfs2.series,
          hardware: parsedUfs2.hardware,
          layout: parsedUfs2.layout,
          keyId: parsedUfs2.keyId,
          imageLen: parsedUfs2.imageLen,
          declaredImageLimit: parsedUfs2.declaredImageLimit,
          fileSha256: stored.sha256,
          fileSize: stored.size,
          summary: meta.summary,
          releaseNotes: meta.releaseNotes,
          isLatest: meta.setLatest ? 1 : 0,
          status: 'published',
          publishedBy: admin.id,
          createdAt: now,
        })
        .run();

      const id = Number(insertRes.lastInsertRowid);
      writeAudit(deps.dbCtx, admin.id, 'firmware.publish', 'firmware', String(id), {
        firmwareId: app.firmwareId,
        boardId: app.boardId,
        version: meta.version,
        channel: meta.channel,
        sha256: stored.sha256,
      });
      return id;
    })();

    const created = deps.dbCtx.db
      .select()
      .from(schema.firmwares)
      .where(eq(schema.firmwares.id, createdId))
      .get();

    return c.json(
      {
        item: {
          ...created,
          isLatest: created?.isLatest === 1,
          downloadUrl: stored.publicUrlPath,
        },
      },
      201,
    );
  });

  router.patch('/firmwares/:id', async (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0) {
      return c.json({ error: 'INVALID_ID', message: '非法的固件 ID' }, 400);
    }

    const existing = deps.dbCtx.db
      .select()
      .from(schema.firmwares)
      .where(eq(schema.firmwares.id, id))
      .get();
    if (!existing) {
      return c.json({ error: 'NOT_FOUND', message: '固件记录不存在' }, 404);
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ error: 'INVALID_JSON', message: '请求体必须为 JSON' }, 400);
    }

    const parsed = PatchFirmwareSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        { error: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '参数不合法' },
        400,
      );
    }

    const patch = parsed.data;
    const nextChannel = patch.channel ?? existing.channel;
    const nextStatus = patch.status ?? existing.status;
    const nextIsLatest =
      nextStatus === 'yanked'
        ? 0
        : patch.isLatest === undefined
          ? existing.isLatest
          : patch.isLatest
            ? 1
            : 0;

    const admin = c.get('user')!;
    deps.dbCtx.sqlite.transaction(() => {
      if (nextIsLatest === 1) {
        deps.dbCtx.db
          .update(schema.firmwares)
          .set({ isLatest: 0 })
          .where(
            and(
              eq(schema.firmwares.firmwareId, existing.firmwareId),
              eq(schema.firmwares.channel, nextChannel),
            ),
          )
          .run();
      }

      deps.dbCtx.db
        .update(schema.firmwares)
        .set({
          channel: nextChannel,
          status: nextStatus,
          isLatest: nextIsLatest,
          summary: patch.summary ?? existing.summary,
          releaseNotes: patch.releaseNotes ?? existing.releaseNotes,
        })
        .where(eq(schema.firmwares.id, id))
        .run();

      writeAudit(deps.dbCtx, admin.id, 'firmware.update', 'firmware', String(id), patch);
    })();

    const updated = deps.dbCtx.db
      .select()
      .from(schema.firmwares)
      .where(eq(schema.firmwares.id, id))
      .get();

    return c.json({
      item: updated
        ? {
            ...updated,
            isLatest: updated.isLatest === 1,
            downloadUrl: resolveBlobPaths(deps.storageDir, updated.fileSha256).publicUrlPath,
          }
        : null,
    });
  });

  // ---------- 3. 极简用户管理（列表、改密、封禁） ----------

  router.get('/users', (c) => {
    const rows = deps.dbCtx.db
      .select({
        id: schema.users.id,
        username: schema.users.username,
        role: schema.users.role,
        isBanned: schema.users.isBanned,
        createdAt: schema.users.createdAt,
        lastLoginAt: schema.users.lastLoginAt,
        itemsCount: sql<number>`(SELECT COUNT(*) FROM community_items WHERE community_items.author_id = users.id)`,
      })
      .from(schema.users)
      .orderBy(desc(schema.users.createdAt))
      .all();

    return c.json({
      items: rows.map((u) => ({
        ...u,
        isBanned: u.isBanned === 1,
      })),
    });
  });

  router.patch('/users/:id', async (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0) {
      return c.json({ error: 'INVALID_ID', message: '非法的用户 ID' }, 400);
    }

    const target = deps.dbCtx.db
      .select()
      .from(schema.users)
      .where(eq(schema.users.id, id))
      .get();
    if (!target) {
      return c.json({ error: 'NOT_FOUND', message: '用户不存在' }, 404);
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ error: 'INVALID_JSON', message: '请求体必须为 JSON' }, 400);
    }

    const parsed = PatchUserSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        { error: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '参数不合法' },
        400,
      );
    }

    const admin = c.get('user')!;
    const patch = parsed.data;
    if (target.id === admin.id && (patch.isBanned === true || patch.role === 'user')) {
      return c.json(
        { error: 'SELF_LOCKOUT', message: '不可封禁或降级当前登录管理员自己' },
        400,
      );
    }

    const nextPasswordHash = patch.newPassword
      ? await hashPassword(patch.newPassword)
      : target.passwordHash;

    deps.dbCtx.db
      .update(schema.users)
      .set({
        passwordHash: nextPasswordHash,
        isBanned:
          patch.isBanned === undefined ? target.isBanned : patch.isBanned ? 1 : 0,
        role: patch.role ?? target.role,
      })
      .where(eq(schema.users.id, id))
      .run();

    writeAudit(deps.dbCtx, admin.id, 'user.update', 'user', String(id), {
      passwordChanged: Boolean(patch.newPassword),
      isBanned: patch.isBanned,
      role: patch.role,
    });

    const updated = deps.dbCtx.db
      .select({
        id: schema.users.id,
        username: schema.users.username,
        role: schema.users.role,
        isBanned: schema.users.isBanned,
        createdAt: schema.users.createdAt,
        lastLoginAt: schema.users.lastLoginAt,
      })
      .from(schema.users)
      .where(eq(schema.users.id, id))
      .get();

    return c.json({
      user: updated ? { ...updated, isBanned: updated.isBanned === 1 } : null,
    });
  });

  // ---------- 4. 社区内容管理（显示/隐藏、精选、删除） ----------

  router.get('/community/items', (c) => {
    const statusFilter = c.req.query('status')?.trim();
    const typeFilter = c.req.query('type')?.trim();
    const q = c.req.query('q')?.trim().toLowerCase();

    const conditions = [];
    if (statusFilter === 'published' || statusFilter === 'hidden') {
      conditions.push(eq(schema.communityItems.status, statusFilter));
    }
    if (
      typeFilter === 'theme' ||
      typeFilter === 'font' ||
      typeFilter === 'gif' ||
      typeFilter === 'pack'
    ) {
      conditions.push(eq(schema.communityItems.type, typeFilter));
    }

    const baseQuery = deps.dbCtx.db
      .select({
        id: schema.communityItems.id,
        type: schema.communityItems.type,
        title: schema.communityItems.title,
        desc: schema.communityItems.desc,
        authorId: schema.communityItems.authorId,
        user: schema.users.username,
        boardScope: schema.communityItems.boardScope,
        appScope: schema.communityItems.appScope,
        payloadSha256: schema.communityItems.payloadSha256,
        payloadSize: schema.communityItems.payloadSize,
        likesCount: schema.communityItems.likesCount,
        downloadsCount: schema.communityItems.downloadsCount,
        featured: schema.communityItems.featured,
        status: schema.communityItems.status,
        createdAt: schema.communityItems.createdAt,
        updatedAt: schema.communityItems.updatedAt,
      })
      .from(schema.communityItems)
      .innerJoin(schema.users, eq(schema.communityItems.authorId, schema.users.id));

    const rows = (
      conditions.length > 0 ? baseQuery.where(and(...conditions)) : baseQuery
    )
      .orderBy(desc(schema.communityItems.createdAt))
      .all();

    const filtered = q
      ? rows.filter((r) => `${r.title} ${r.desc} ${r.user}`.toLowerCase().includes(q))
      : rows;

    return c.json({
      items: filtered.map((r) => ({
        ...r,
        featured: r.featured === 1,
        payloadUrl: resolveBlobPaths(deps.storageDir, r.payloadSha256).publicUrlPath,
      })),
    });
  });

  router.patch('/community/items/:id', async (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0) {
      return c.json({ error: 'INVALID_ID', message: '非法的作品 ID' }, 400);
    }

    const existing = deps.dbCtx.db
      .select()
      .from(schema.communityItems)
      .where(eq(schema.communityItems.id, id))
      .get();
    if (!existing) {
      return c.json({ error: 'NOT_FOUND', message: '作品不存在' }, 404);
    }

    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ error: 'INVALID_JSON', message: '请求体必须为 JSON' }, 400);
    }

    const parsed = PatchCommunityItemSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        { error: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '参数不合法' },
        400,
      );
    }

    const patch = parsed.data;
    deps.dbCtx.db
      .update(schema.communityItems)
      .set({
        status: patch.status ?? existing.status,
        featured:
          patch.featured === undefined ? existing.featured : patch.featured ? 1 : 0,
        updatedAt: Date.now(),
      })
      .where(eq(schema.communityItems.id, id))
      .run();

    const admin = c.get('user')!;
    writeAudit(deps.dbCtx, admin.id, 'community.moderate', 'community_item', String(id), patch);

    const updated = deps.dbCtx.db
      .select()
      .from(schema.communityItems)
      .where(eq(schema.communityItems.id, id))
      .get();

    return c.json({
      item: updated
        ? {
            ...updated,
            featured: updated.featured === 1,
            payloadUrl: resolveBlobPaths(deps.storageDir, updated.payloadSha256).publicUrlPath,
          }
        : null,
    });
  });

  router.delete('/community/items/:id', (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0) {
      return c.json({ error: 'INVALID_ID', message: '非法的作品 ID' }, 400);
    }

    const existing = deps.dbCtx.db
      .select()
      .from(schema.communityItems)
      .where(eq(schema.communityItems.id, id))
      .get();
    if (!existing) {
      return c.json({ error: 'NOT_FOUND', message: '作品不存在' }, 404);
    }

    deps.dbCtx.db
      .delete(schema.communityItems)
      .where(eq(schema.communityItems.id, id))
      .run();

    const admin = c.get('user')!;
    writeAudit(deps.dbCtx, admin.id, 'community.delete', 'community_item', String(id), {
      title: existing.title,
    });

    return c.json({ deleted: true, id });
  });

  // ---------- 5. 资源下载文件管理（上传 / 更新 / 删除） ----------

  router.get('/downloads', (c) => {
    const rows = deps.dbCtx.db
      .select()
      .from(schema.downloadFiles)
      .orderBy(asc(schema.downloadFiles.sortOrder), desc(schema.downloadFiles.createdAt))
      .all();

    const items = rows.map((row) => ({
      ...row,
      links: parseDownloadLinks(row),
      images: formatDownloadImages(deps.storageDir, row.id, row.imagesJson),
      downloadUrl: resolveBlobPaths(deps.storageDir, row.fileSha256).publicUrlPath,
      directDownloadPath: `/v1/downloads/${row.id}/download`,
    }));

    return c.json({ items });
  });

  router.post('/downloads', async (c) => {
    let formData: FormData;
    try {
      formData = await c.req.formData();
    } catch {
      return c.json(
        { error: 'INVALID_FORM', message: '请使用 multipart/form-data 上传资源文件' },
        400,
      );
    }

    const fileEntry = formData.get('file');
    if (!(fileEntry instanceof File)) {
      return c.json({ error: 'FILE_REQUIRED', message: '请选择要上传的资源文件' }, 400);
    }
    if (fileEntry.size <= 0) {
      return c.json({ error: 'EMPTY_FILE', message: '上传文件不能为空' }, 400);
    }
    if (fileEntry.size > MAX_DOWNLOAD_UPLOAD_BYTES) {
      return c.json(
        { error: 'FILE_TOO_LARGE', message: '单文件大小不能超过 50 MB' },
        413,
      );
    }

    const customName = String(formData.get('fileName') ?? '').trim();
    const fileName = sanitizeDownloadFileName(customName || fileEntry.name || 'resource.bin');
    if (!fileName) {
      return c.json({ error: 'INVALID_FILENAME', message: '文件名无效' }, 400);
    }

    const description = String(formData.get('description') ?? '').trim().slice(0, 300);
    let storedLinks: StoredDownloadLink[] = [];
    if (formData.has('links')) {
      let parsedLinksRaw: unknown;
      try {
        parsedLinksRaw = JSON.parse(String(formData.get('links') ?? '[]'));
      } catch {
        return c.json({ error: 'INVALID_LINKS', message: '跳转链接参数格式无效' }, 400);
      }
      const checked = sanitizeDownloadLinks(parsedLinksRaw);
      if (!checked.ok) {
        return c.json({ error: 'INVALID_LINKS', message: checked.message }, 400);
      }
      storedLinks = checked.links;
    } else {
      const websiteUrl = sanitizeOptionalHttpUrl(String(formData.get('websiteUrl') ?? ''));
      if (websiteUrl === null) {
        return c.json({ error: 'INVALID_WEBSITE_URL', message: '官网链接必须为合法的 http/https 地址' }, 400);
      }
      const githubUrl = sanitizeOptionalHttpUrl(String(formData.get('githubUrl') ?? ''));
      if (githubUrl === null) {
        return c.json({ error: 'INVALID_GITHUB_URL', message: 'GitHub 地址必须为合法的 http/https 地址' }, 400);
      }
      if (websiteUrl) storedLinks.push({ label: '官网', url: websiteUrl });
      if (githubUrl) storedLinks.push({ label: 'GitHub', url: githubUrl });
    }

    const imageEntries: File[] = [];
    for (const entry of formData.getAll('images')) {
      if (entry instanceof File && entry.size > 0) {
        imageEntries.push(entry);
      }
    }
    if (imageEntries.length > MAX_DOWNLOAD_IMAGES) {
      return c.json(
        { error: 'TOO_MANY_IMAGES', message: `最多上传 ${MAX_DOWNLOAD_IMAGES} 张附加图片` },
        400,
      );
    }
    const storedImages: Array<{ sha256: string; mimeType: string }> = [];
    for (const imgFile of imageEntries) {
      if (imgFile.size > MAX_DOWNLOAD_IMAGE_BYTES) {
        return c.json(
          { error: 'IMAGE_TOO_LARGE', message: '单张附加图片不能超过 5 MB' },
          413,
        );
      }
      const mime = imgFile.type || 'image/png';
      if (!ALLOWED_IMAGE_MIME_TYPES.has(mime)) {
        return c.json(
          { error: 'INVALID_IMAGE_TYPE', message: '附加图片仅支持 PNG / JPG / WebP / GIF 格式' },
          400,
        );
      }
      const imgBytes = new Uint8Array(await imgFile.arrayBuffer());
      const storedImg = saveContentBlob(deps.storageDir, imgBytes);
      storedImages.push({ sha256: storedImg.sha256, mimeType: mime });
    }

    const sortOrderRaw = Number(formData.get('sortOrder') ?? 0);
    const sortOrder =
      Number.isInteger(sortOrderRaw) && sortOrderRaw >= 0 && sortOrderRaw <= 1000
        ? sortOrderRaw
        : 0;

    const bytes = new Uint8Array(await fileEntry.arrayBuffer());
    const stored = saveContentBlob(deps.storageDir, bytes);
    const admin = c.get('user')!;
    const now = Date.now();

    const inserted = deps.dbCtx.db
      .insert(schema.downloadFiles)
      .values({
        fileName,
        description,
        mimeType: fileEntry.type || 'application/octet-stream',
        fileSha256: stored.sha256,
        fileSize: stored.size,
        websiteUrl: '',
        githubUrl: '',
        linksJson: JSON.stringify(storedLinks),
        imagesJson: JSON.stringify(storedImages),
        downloadsCount: 0,
        sortOrder,
        uploadedBy: admin.id,
        createdAt: now,
        updatedAt: now,
      })
      .returning()
      .get();

    writeAudit(deps.dbCtx, admin.id, 'download.upload', 'download_file', String(inserted.id), {
      fileName: inserted.fileName,
      fileSize: inserted.fileSize,
    });

    return c.json(
      {
        item: {
          ...inserted,
          links: parseDownloadLinks(inserted),
          images: formatDownloadImages(deps.storageDir, inserted.id, inserted.imagesJson),
          downloadUrl: stored.publicUrlPath,
          directDownloadPath: `/v1/downloads/${inserted.id}/download`,
        },
      },
      201,
    );
  });

  router.patch('/downloads/:id', async (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0) {
      return c.json({ error: 'INVALID_ID', message: '非法的资源文件 ID' }, 400);
    }

    const existing = deps.dbCtx.db
      .select()
      .from(schema.downloadFiles)
      .where(eq(schema.downloadFiles.id, id))
      .get();
    if (!existing) {
      return c.json({ error: 'NOT_FOUND', message: '资源文件不存在' }, 404);
    }

    const contentType = c.req.header('content-type') ?? '';
    const updates: Partial<typeof schema.downloadFiles.$inferInsert> = {
      updatedAt: Date.now(),
    };

    if (contentType.includes('multipart/form-data')) {
      let formData: FormData;
      try {
        formData = await c.req.formData();
      } catch {
        return c.json({ error: 'INVALID_FORM', message: '表单解析失败' }, 400);
      }

      const fileEntry = formData.get('file');
      if (fileEntry instanceof File && fileEntry.size > 0) {
        if (fileEntry.size > MAX_DOWNLOAD_UPLOAD_BYTES) {
          return c.json(
            { error: 'FILE_TOO_LARGE', message: '单文件大小不能超过 50 MB' },
            413,
          );
        }
        const bytes = new Uint8Array(await fileEntry.arrayBuffer());
        const stored = saveContentBlob(deps.storageDir, bytes);
        updates.fileSha256 = stored.sha256;
        updates.fileSize = stored.size;
        updates.mimeType = fileEntry.type || 'application/octet-stream';
        if (!formData.has('fileName') && fileEntry.name) {
          const clean = sanitizeDownloadFileName(fileEntry.name);
          if (clean) updates.fileName = clean;
        }
      }

      if (formData.has('fileName')) {
        const clean = sanitizeDownloadFileName(String(formData.get('fileName') ?? ''));
        if (!clean) {
          return c.json({ error: 'INVALID_FILENAME', message: '文件名不能为空' }, 400);
        }
        updates.fileName = clean;
      }
      if (formData.has('description')) {
        updates.description = String(formData.get('description') ?? '').trim().slice(0, 300);
      }
      if (formData.has('links')) {
        let parsedLinksRaw: unknown;
        try {
          parsedLinksRaw = JSON.parse(String(formData.get('links') ?? '[]'));
        } catch {
          return c.json({ error: 'INVALID_LINKS', message: '跳转链接参数格式无效' }, 400);
        }
        const checked = sanitizeDownloadLinks(parsedLinksRaw);
        if (!checked.ok) {
          return c.json({ error: 'INVALID_LINKS', message: checked.message }, 400);
        }
        updates.linksJson = JSON.stringify(checked.links);
        updates.websiteUrl = '';
        updates.githubUrl = '';
      } else {
        if (formData.has('websiteUrl')) {
          const cleanUrl = sanitizeOptionalHttpUrl(String(formData.get('websiteUrl') ?? ''));
          if (cleanUrl === null) {
            return c.json({ error: 'INVALID_WEBSITE_URL', message: '官网链接必须为合法的 http/https 地址' }, 400);
          }
          updates.websiteUrl = cleanUrl;
        }
        if (formData.has('githubUrl')) {
          const cleanUrl = sanitizeOptionalHttpUrl(String(formData.get('githubUrl') ?? ''));
          if (cleanUrl === null) {
            return c.json({ error: 'INVALID_GITHUB_URL', message: 'GitHub 地址必须为合法的 http/https 地址' }, 400);
          }
          updates.githubUrl = cleanUrl;
        }
      }

      const newImageEntries: File[] = [];
      for (const entry of formData.getAll('images')) {
        if (entry instanceof File && entry.size > 0) {
          newImageEntries.push(entry);
        }
      }
      if (formData.has('keepImageSha256s') || newImageEntries.length > 0) {
        const currentImages = parseDownloadImagesJson(existing.imagesJson);
        let keptImages = currentImages;
        if (formData.has('keepImageSha256s')) {
          try {
            const parsedKeep = JSON.parse(String(formData.get('keepImageSha256s') ?? '[]'));
            if (Array.isArray(parsedKeep)) {
              const bySha = new Map(currentImages.map((img) => [img.sha256, img]));
              const seen = new Set<string>();
              keptImages = [];
              for (const shaRaw of parsedKeep) {
                const sha = String(shaRaw);
                const found = bySha.get(sha);
                if (found && !seen.has(sha)) {
                  seen.add(sha);
                  keptImages.push(found);
                }
              }
            }
          } catch {
            return c.json({ error: 'INVALID_KEEP_IMAGES', message: '保留图片参数格式无效' }, 400);
          }
        }
        if (keptImages.length + newImageEntries.length > MAX_DOWNLOAD_IMAGES) {
          return c.json(
            { error: 'TOO_MANY_IMAGES', message: `最多保留 ${MAX_DOWNLOAD_IMAGES} 张附加图片` },
            400,
          );
        }
        const merged = [...keptImages];
        for (const imgFile of newImageEntries) {
          if (imgFile.size > MAX_DOWNLOAD_IMAGE_BYTES) {
            return c.json(
              { error: 'IMAGE_TOO_LARGE', message: '单张附加图片不能超过 5 MB' },
              413,
            );
          }
          const mime = imgFile.type || 'image/png';
          if (!ALLOWED_IMAGE_MIME_TYPES.has(mime)) {
            return c.json(
              { error: 'INVALID_IMAGE_TYPE', message: '附加图片仅支持 PNG / JPG / WebP / GIF 格式' },
              400,
            );
          }
          const imgBytes = new Uint8Array(await imgFile.arrayBuffer());
          const storedImg = saveContentBlob(deps.storageDir, imgBytes);
          merged.push({ sha256: storedImg.sha256, mimeType: mime });
        }
        updates.imagesJson = JSON.stringify(merged);
      }

      if (formData.has('sortOrder')) {
        const s = Number(formData.get('sortOrder'));
        if (Number.isInteger(s) && s >= 0 && s <= 1000) {
          updates.sortOrder = s;
        }
      }
    } else {
      let rawBody: unknown;
      try {
        rawBody = await c.req.json();
      } catch {
        return c.json({ error: 'INVALID_JSON', message: '请求体必须为 JSON' }, 400);
      }
      const parsed = PatchDownloadFileSchema.safeParse(rawBody);
      if (!parsed.success) {
        return c.json(
          {
            error: 'VALIDATION_ERROR',
            message: parsed.error.issues[0]?.message ?? '参数不合法',
          },
          400,
        );
      }
      if (parsed.data.fileName !== undefined) {
        const clean = sanitizeDownloadFileName(parsed.data.fileName);
        if (!clean) {
          return c.json({ error: 'INVALID_FILENAME', message: '文件名无效' }, 400);
        }
        updates.fileName = clean;
      }
      if (parsed.data.description !== undefined) {
        updates.description = parsed.data.description;
      }
      if (parsed.data.links !== undefined) {
        const checked = sanitizeDownloadLinks(parsed.data.links);
        if (!checked.ok) {
          return c.json({ error: 'INVALID_LINKS', message: checked.message }, 400);
        }
        updates.linksJson = JSON.stringify(checked.links);
        updates.websiteUrl = '';
        updates.githubUrl = '';
      } else {
        if (parsed.data.websiteUrl !== undefined) {
          const cleanUrl = sanitizeOptionalHttpUrl(parsed.data.websiteUrl);
          if (cleanUrl === null) {
            return c.json({ error: 'INVALID_WEBSITE_URL', message: '官网链接必须为合法的 http/https 地址' }, 400);
          }
          updates.websiteUrl = cleanUrl;
        }
        if (parsed.data.githubUrl !== undefined) {
          const cleanUrl = sanitizeOptionalHttpUrl(parsed.data.githubUrl);
          if (cleanUrl === null) {
            return c.json({ error: 'INVALID_GITHUB_URL', message: 'GitHub 地址必须为合法的 http/https 地址' }, 400);
          }
          updates.githubUrl = cleanUrl;
        }
      }
      if (parsed.data.sortOrder !== undefined) {
        updates.sortOrder = parsed.data.sortOrder;
      }
    }

    deps.dbCtx.db
      .update(schema.downloadFiles)
      .set(updates)
      .where(eq(schema.downloadFiles.id, id))
      .run();

    const admin = c.get('user')!;
    writeAudit(deps.dbCtx, admin.id, 'download.update', 'download_file', String(id), {
      fileName: updates.fileName ?? existing.fileName,
    });

    const updated = deps.dbCtx.db
      .select()
      .from(schema.downloadFiles)
      .where(eq(schema.downloadFiles.id, id))
      .get()!;

    return c.json({
      item: {
        ...updated,
        links: parseDownloadLinks(updated),
        images: formatDownloadImages(deps.storageDir, updated.id, updated.imagesJson),
        downloadUrl: resolveBlobPaths(deps.storageDir, updated.fileSha256).publicUrlPath,
        directDownloadPath: `/v1/downloads/${updated.id}/download`,
      },
    });
  });

  router.delete('/downloads/:id', (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0) {
      return c.json({ error: 'INVALID_ID', message: '非法的资源文件 ID' }, 400);
    }

    const existing = deps.dbCtx.db
      .select()
      .from(schema.downloadFiles)
      .where(eq(schema.downloadFiles.id, id))
      .get();
    if (!existing) {
      return c.json({ error: 'NOT_FOUND', message: '资源文件不存在' }, 404);
    }

    deps.dbCtx.db
      .delete(schema.downloadFiles)
      .where(eq(schema.downloadFiles.id, id))
      .run();

    const admin = c.get('user')!;
    writeAudit(deps.dbCtx, admin.id, 'download.delete', 'download_file', String(id), {
      fileName: existing.fileName,
    });

    return c.json({ deleted: true, id });
  });

  return router;
}
