import { and, desc, eq, or, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import type { DatabaseContext } from '../db/index.js';
import * as schema from '../db/schema.js';
import { requireAuth, type AuthVariables } from '../middleware/auth.js';
import { createRateLimiter } from '../middleware/rateLimit.js';
import {
  readContentBlob,
  resolveBlobPaths,
  saveContentBlob,
} from '../services/storage.js';
import {
  MAX_PACK_JSON_BYTES,
  validateCommunityPayload,
  type BoardScope,
  type CommunityItemType,
} from '../validators/resources.js';

const ItemMetaFieldsSchema = z.object({
  type: z.enum(['theme', 'font', 'gif', 'pack']),
  title: z.string().trim().min(2, '标题至少 2 个字符').max(60, '标题最多 60 个字符'),
  desc: z.string().trim().max(300, '简介最多 300 个字符').default(''),
  boardScope: z.enum(['bar-279', 'mini-169', 'both']).default('bar-279'),
  appScope: z.string().trim().max(120).default('all'),
  meta: z.record(z.unknown()).optional(),
});

function safeParseMeta(metaJson: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(metaJson);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function appScopeMatches(appScope: string, targetAppId: string): boolean {
  if (appScope === 'all') return true;
  return appScope
    .split(',')
    .map((s) => s.trim())
    .includes(targetAppId);
}

export function createCommunityRoutes(deps: {
  dbCtx: DatabaseContext;
  storageDir: string;
}): Hono<{ Variables: AuthVariables }> {
  const router = new Hono<{ Variables: AuthVariables }>();

  const publishRateLimit = createRateLimiter({
    windowMs: 60_000,
    maxRequests: 20,
    keyPrefix: 'community-publish',
  });

  const actionRateLimit = createRateLimiter({
    windowMs: 60_000,
    maxRequests: 120,
    keyPrefix: 'community-action',
  });

  router.get('/community/items', (c) => {
    const typeFilter = c.req.query('type')?.trim();
    const boardId = c.req.query('boardId')?.trim();
    const appId = c.req.query('appId')?.trim();
    const q = c.req.query('q')?.trim().toLowerCase();
    const sort = c.req.query('sort')?.trim() ?? 'likes';
    const limit = Math.min(100, Math.max(1, Number(c.req.query('limit') ?? 50) || 50));
    const offset = Math.max(0, Number(c.req.query('offset') ?? 0) || 0);

    const conditions = [eq(schema.communityItems.status, 'published')];
    if (
      typeFilter === 'theme' ||
      typeFilter === 'font' ||
      typeFilter === 'gif' ||
      typeFilter === 'pack'
    ) {
      conditions.push(eq(schema.communityItems.type, typeFilter));
    }
    if (boardId === 'bar-279' || boardId === 'mini-169') {
      conditions.push(
        or(
          eq(schema.communityItems.boardScope, boardId),
          eq(schema.communityItems.boardScope, 'both'),
        )!,
      );
    }

    const orderBy =
      sort === 'downloads'
        ? [desc(schema.communityItems.downloadsCount), desc(schema.communityItems.createdAt)]
        : sort === 'latest'
          ? [desc(schema.communityItems.createdAt)]
          : [
              desc(schema.communityItems.featured),
              desc(schema.communityItems.likesCount),
              desc(schema.communityItems.createdAt),
            ];

    const rows = deps.dbCtx.db
      .select({
        id: schema.communityItems.id,
        type: schema.communityItems.type,
        title: schema.communityItems.title,
        desc: schema.communityItems.desc,
        authorId: schema.communityItems.authorId,
        user: schema.users.username,
        boardScope: schema.communityItems.boardScope,
        appScope: schema.communityItems.appScope,
        metaJson: schema.communityItems.metaJson,
        payloadSha256: schema.communityItems.payloadSha256,
        payloadSize: schema.communityItems.payloadSize,
        likesCount: schema.communityItems.likesCount,
        downloadsCount: schema.communityItems.downloadsCount,
        featured: schema.communityItems.featured,
        createdAt: schema.communityItems.createdAt,
        updatedAt: schema.communityItems.updatedAt,
      })
      .from(schema.communityItems)
      .innerJoin(schema.users, eq(schema.communityItems.authorId, schema.users.id))
      .where(and(...conditions))
      .orderBy(...orderBy)
      .all();

    const filtered = rows.filter((row) => {
      if (appId && !appScopeMatches(row.appScope, appId)) return false;
      if (q) {
        const hay = `${row.title} ${row.desc} ${row.user}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const sliced = filtered.slice(offset, offset + limit);
    const currentUser = c.get('user');
    const likedSet = new Set<number>();
    if (currentUser && sliced.length > 0) {
      const likes = deps.dbCtx.db
        .select({ itemId: schema.communityLikes.itemId })
        .from(schema.communityLikes)
        .where(eq(schema.communityLikes.userId, currentUser.id))
        .all();
      for (const l of likes) likedSet.add(l.itemId);
    }

    return c.json({
      total: filtered.length,
      items: sliced.map((row) => ({
        id: row.id,
        type: row.type,
        title: row.title,
        desc: row.desc,
        authorId: row.authorId,
        user: row.user,
        boardScope: row.boardScope,
        appScope: row.appScope,
        meta: safeParseMeta(row.metaJson),
        payloadSha256: row.payloadSha256,
        payloadSize: row.payloadSize,
        payloadUrl: resolveBlobPaths(deps.storageDir, row.payloadSha256).publicUrlPath,
        directPayloadPath: `/v1/community/items/${row.id}/payload`,
        likesCount: row.likesCount,
        downloadsCount: row.downloadsCount,
        featured: row.featured === 1,
        likedByMe: likedSet.has(row.id),
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      })),
    });
  });

  router.get('/community/items/:id', (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0) {
      return c.json({ error: 'INVALID_ID', message: '非法的作品 ID' }, 400);
    }

    const row = deps.dbCtx.db
      .select({
        id: schema.communityItems.id,
        type: schema.communityItems.type,
        title: schema.communityItems.title,
        desc: schema.communityItems.desc,
        authorId: schema.communityItems.authorId,
        user: schema.users.username,
        boardScope: schema.communityItems.boardScope,
        appScope: schema.communityItems.appScope,
        metaJson: schema.communityItems.metaJson,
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
      .innerJoin(schema.users, eq(schema.communityItems.authorId, schema.users.id))
      .where(eq(schema.communityItems.id, id))
      .get();

    const currentUser = c.get('user');
    const canSeeHidden =
      currentUser &&
      (currentUser.role === 'admin' || currentUser.id === row?.authorId);
    if (!row || (row.status !== 'published' && !canSeeHidden)) {
      return c.json({ error: 'NOT_FOUND', message: '作品不存在或已隐藏' }, 404);
    }

    const likedByMe = currentUser
      ? Boolean(
          deps.dbCtx.db
            .select({ userId: schema.communityLikes.userId })
            .from(schema.communityLikes)
            .where(
              and(
                eq(schema.communityLikes.userId, currentUser.id),
                eq(schema.communityLikes.itemId, row.id),
              ),
            )
            .get(),
        )
      : false;

    return c.json({
      item: {
        id: row.id,
        type: row.type,
        title: row.title,
        desc: row.desc,
        authorId: row.authorId,
        user: row.user,
        boardScope: row.boardScope,
        appScope: row.appScope,
        meta: safeParseMeta(row.metaJson),
        payloadSha256: row.payloadSha256,
        payloadSize: row.payloadSize,
        payloadUrl: resolveBlobPaths(deps.storageDir, row.payloadSha256).publicUrlPath,
        directPayloadPath: `/v1/community/items/${row.id}/payload`,
        likesCount: row.likesCount,
        downloadsCount: row.downloadsCount,
        featured: row.featured === 1,
        status: row.status,
        likedByMe,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
      },
    });
  });

  router.get('/community/items/:id/payload', (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0) {
      return c.json({ error: 'INVALID_ID', message: '非法的作品 ID' }, 400);
    }

    const row = deps.dbCtx.db
      .select()
      .from(schema.communityItems)
      .where(eq(schema.communityItems.id, id))
      .get();

    const currentUser = c.get('user');
    const canSeeHidden =
      currentUser &&
      (currentUser.role === 'admin' || currentUser.id === row?.authorId);
    if (!row || (row.status !== 'published' && !canSeeHidden)) {
      return c.json({ error: 'NOT_FOUND', message: '作品不存在或已隐藏' }, 404);
    }

    const blob = readContentBlob(deps.storageDir, row.payloadSha256);
    if (!blob) {
      return c.json({ error: 'BLOB_MISSING', message: '资源实体缺失' }, 500);
    }

    const isJson = row.type === 'theme' || row.type === 'pack';
    return new Response(new Uint8Array(blob), {
      status: 200,
      headers: {
        'Content-Type': isJson
          ? 'application/json; charset=utf-8'
          : 'application/octet-stream',
        'Content-Length': String(blob.byteLength),
        ETag: `"${row.payloadSha256}"`,
        'Cache-Control': 'public, max-age=31536000, immutable',
      },
    });
  });

  router.post('/community/items', requireAuth, publishRateLimit, async (c) => {
    const contentType = c.req.header('content-type') ?? '';
    let fields: z.infer<typeof ItemMetaFieldsSchema>;
    let rawBytes: Uint8Array;

    if (contentType.includes('multipart/form-data')) {
      let form: FormData;
      try {
        form = await c.req.formData();
      } catch {
        return c.json(
          { error: 'INVALID_MULTIPART', message: '非法的 multipart 请求' },
          400,
        );
      }

      const file = form.get('file');
      if (!(file instanceof File) || file.size === 0 || file.size > MAX_PACK_JSON_BYTES) {
        return c.json(
          {
            error: 'INVALID_FILE',
            message: `资源文件不能为空且不得超过 ${MAX_PACK_JSON_BYTES} B`,
          },
          400,
        );
      }

      let metaObj: Record<string, unknown> | undefined;
      const metaRaw = form.get('metaJson');
      if (typeof metaRaw === 'string' && metaRaw.trim()) {
        try {
          metaObj = JSON.parse(metaRaw) as Record<string, unknown>;
        } catch {
          return c.json({ error: 'INVALID_META_JSON', message: 'metaJson 必须为合法 JSON' }, 400);
        }
      }

      const parsed = ItemMetaFieldsSchema.safeParse({
        type: form.get('type'),
        title: form.get('title'),
        desc: form.get('desc') ?? '',
        boardScope: form.get('boardScope') ?? 'bar-279',
        appScope: form.get('appScope') ?? 'all',
        meta: metaObj,
      });
      if (!parsed.success) {
        return c.json(
          { error: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '参数不合法' },
          400,
        );
      }

      fields = parsed.data;
      rawBytes = new Uint8Array(await file.arrayBuffer());
    } else {
      let body: Record<string, unknown>;
      try {
        body = (await c.req.json()) as Record<string, unknown>;
      } catch {
        return c.json({ error: 'INVALID_JSON', message: '请求体必须为 JSON' }, 400);
      }

      const parsed = ItemMetaFieldsSchema.safeParse(body);
      if (!parsed.success) {
        return c.json(
          { error: 'VALIDATION_ERROR', message: parsed.error.issues[0]?.message ?? '参数不合法' },
          400,
        );
      }
      fields = parsed.data;

      if (typeof body.payloadBase64 === 'string' && body.payloadBase64.trim()) {
        rawBytes = new Uint8Array(Buffer.from(body.payloadBase64.trim(), 'base64'));
      } else if (body.payload !== undefined) {
        const str =
          typeof body.payload === 'string'
            ? body.payload
            : JSON.stringify(body.payload);
        rawBytes = new TextEncoder().encode(str);
      } else {
        return c.json(
          { error: 'MISSING_PAYLOAD', message: '缺少 payload 或 payloadBase64 字段' },
          400,
        );
      }
    }

    let validated;
    try {
      validated = validateCommunityPayload({
        type: fields.type as CommunityItemType,
        boardScope: fields.boardScope as BoardScope,
        appScope: fields.appScope,
        rawBytes,
        meta: fields.meta,
      });
    } catch (err) {
      return c.json(
        {
          error: 'INVALID_RESOURCE',
          message: err instanceof Error ? err.message : '资源格式校验失败',
        },
        400,
      );
    }

    const stored = saveContentBlob(deps.storageDir, validated.payloadBytes);
    const user = c.get('user')!;
    const now = Date.now();

    const insertRes = deps.dbCtx.db
      .insert(schema.communityItems)
      .values({
        type: fields.type,
        title: fields.title,
        desc: fields.desc,
        authorId: user.id,
        boardScope: validated.boardScope,
        appScope: validated.appScope,
        metaJson: validated.metaJson,
        payloadSha256: stored.sha256,
        payloadSize: stored.size,
        likesCount: 0,
        downloadsCount: 0,
        featured: 0,
        status: 'published',
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const id = Number(insertRes.lastInsertRowid);
    return c.json(
      {
        item: {
          id,
          type: fields.type,
          title: fields.title,
          desc: fields.desc,
          authorId: user.id,
          user: user.username,
          boardScope: validated.boardScope,
          appScope: validated.appScope,
          meta: safeParseMeta(validated.metaJson),
          payloadSha256: stored.sha256,
          payloadSize: stored.size,
          payloadUrl: stored.publicUrlPath,
          directPayloadPath: `/v1/community/items/${id}/payload`,
          likesCount: 0,
          downloadsCount: 0,
          featured: false,
          likedByMe: false,
          createdAt: now,
          updatedAt: now,
        },
      },
      201,
    );
  });

  router.delete('/community/items/:id', requireAuth, (c) => {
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

    const user = c.get('user')!;
    if (existing.authorId !== user.id && user.role !== 'admin') {
      return c.json({ error: 'FORBIDDEN', message: '无权删除他人作品' }, 403);
    }

    deps.dbCtx.db
      .delete(schema.communityItems)
      .where(eq(schema.communityItems.id, id))
      .run();

    if (user.role === 'admin' && existing.authorId !== user.id) {
      deps.dbCtx.db
        .insert(schema.auditLogs)
        .values({
          actorId: user.id,
          action: 'community.delete',
          targetType: 'community_item',
          targetId: String(id),
          metaJson: JSON.stringify({ title: existing.title }),
          createdAt: Date.now(),
        })
        .run();
    }

    return c.json({ deleted: true, id });
  });

  router.post(
    '/community/items/:id/like',
    requireAuth,
    actionRateLimit,
    (c) => {
      const id = Number(c.req.param('id'));
      if (!Number.isInteger(id) || id <= 0) {
        return c.json({ error: 'INVALID_ID', message: '非法的作品 ID' }, 400);
      }

      const item = deps.dbCtx.db
        .select({
          id: schema.communityItems.id,
          status: schema.communityItems.status,
        })
        .from(schema.communityItems)
        .where(eq(schema.communityItems.id, id))
        .get();

      if (!item || item.status !== 'published') {
        return c.json({ error: 'NOT_FOUND', message: '作品不存在或已隐藏' }, 404);
      }

      const user = c.get('user')!;
      const result = deps.dbCtx.sqlite.transaction(() => {
        const existingLike = deps.dbCtx.db
          .select()
          .from(schema.communityLikes)
          .where(
            and(
              eq(schema.communityLikes.userId, user.id),
              eq(schema.communityLikes.itemId, id),
            ),
          )
          .get();

        if (existingLike) {
          deps.dbCtx.db
            .delete(schema.communityLikes)
            .where(
              and(
                eq(schema.communityLikes.userId, user.id),
                eq(schema.communityLikes.itemId, id),
              ),
            )
            .run();
          deps.dbCtx.db
            .update(schema.communityItems)
            .set({
              likesCount: sql`MAX(0, ${schema.communityItems.likesCount} - 1)`,
            })
            .where(eq(schema.communityItems.id, id))
            .run();
        } else {
          deps.dbCtx.db
            .insert(schema.communityLikes)
            .values({ userId: user.id, itemId: id, createdAt: Date.now() })
            .run();
          deps.dbCtx.db
            .update(schema.communityItems)
            .set({
              likesCount: sql`${schema.communityItems.likesCount} + 1`,
            })
            .where(eq(schema.communityItems.id, id))
            .run();
        }

        const updated = deps.dbCtx.db
          .select({ likesCount: schema.communityItems.likesCount })
          .from(schema.communityItems)
          .where(eq(schema.communityItems.id, id))
          .get();

        return {
          liked: !existingLike,
          likesCount: updated?.likesCount ?? 0,
        };
      })();

      return c.json(result);
    },
  );

  router.post('/community/items/:id/download', actionRateLimit, (c) => {
    const id = Number(c.req.param('id'));
    if (!Number.isInteger(id) || id <= 0) {
      return c.json({ error: 'INVALID_ID', message: '非法的作品 ID' }, 400);
    }

    const existing = deps.dbCtx.db
      .select()
      .from(schema.communityItems)
      .where(
        and(
          eq(schema.communityItems.id, id),
          eq(schema.communityItems.status, 'published'),
        ),
      )
      .get();

    if (!existing) {
      return c.json({ error: 'NOT_FOUND', message: '作品不存在或已隐藏' }, 404);
    }

    deps.dbCtx.db
      .update(schema.communityItems)
      .set({
        downloadsCount: sql`${schema.communityItems.downloadsCount} + 1`,
      })
      .where(eq(schema.communityItems.id, id))
      .run();

    const updated = deps.dbCtx.db
      .select({ downloadsCount: schema.communityItems.downloadsCount })
      .from(schema.communityItems)
      .where(eq(schema.communityItems.id, id))
      .get();

    return c.json({
      downloadsCount: updated?.downloadsCount ?? existing.downloadsCount + 1,
      payloadUrl: resolveBlobPaths(deps.storageDir, existing.payloadSha256).publicUrlPath,
      directPayloadPath: `/v1/community/items/${id}/payload`,
    });
  });

  return router;
}
