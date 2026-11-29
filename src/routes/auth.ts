import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { z } from 'zod';
import type { DatabaseContext } from '../db/index.js';
import * as schema from '../db/schema.js';
import { requireAuth, type AuthVariables } from '../middleware/auth.js';
import { createRateLimiter } from '../middleware/rateLimit.js';
import { signAuthToken } from '../services/jwt.js';
import { hashPassword, verifyPassword } from '../services/password.js';

const CredentialsSchema = z.object({
  username: z
    .string()
    .trim()
    .min(3, '用户名至少 3 个字符')
    .max(24, '用户名最多 24 个字符')
    .regex(
      /^[a-zA-Z0-9_\-\u4e00-\u9fa5]+$/,
      '用户名仅支持中英文、数字、下划线和连字符',
    ),
  password: z
    .string()
    .min(6, '密码至少 6 位')
    .max(128, '密码最多 128 位'),
});

export function createAuthRoutes(deps: {
  dbCtx: DatabaseContext;
  jwtSecret: string;
}): Hono<{ Variables: AuthVariables }> {
  const router = new Hono<{ Variables: AuthVariables }>();

  const authRateLimit = createRateLimiter({
    windowMs: 60_000,
    maxRequests: 30,
    keyPrefix: 'auth',
  });

  router.post('/register', authRateLimit, async (c) => {
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ error: 'INVALID_JSON', message: '请求体必须为 JSON' }, 400);
    }

    const parsed = CredentialsSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        {
          error: 'VALIDATION_ERROR',
          message: parsed.error.issues[0]?.message ?? '参数不合法',
        },
        400,
      );
    }

    const { username, password } = parsed.data;
    const existing = deps.dbCtx.db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(sql`lower(${schema.users.username}) = lower(${username})`)
      .get();

    if (existing) {
      return c.json({ error: 'USERNAME_TAKEN', message: '用户名已被占用' }, 409);
    }

    const now = Date.now();
    const passwordHash = await hashPassword(password);
    const result = deps.dbCtx.db
      .insert(schema.users)
      .values({
        username,
        passwordHash,
        role: 'user',
        isBanned: 0,
        createdAt: now,
        lastLoginAt: now,
      })
      .run();

    const userId = Number(result.lastInsertRowid);
    const token = await signAuthToken(
      { userId, username, role: 'user' },
      deps.jwtSecret,
    );

    return c.json(
      {
        token,
        user: { id: userId, username, role: 'user' as const },
      },
      201,
    );
  });

  router.post('/login', authRateLimit, async (c) => {
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ error: 'INVALID_JSON', message: '请求体必须为 JSON' }, 400);
    }

    const parsed = CredentialsSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        {
          error: 'VALIDATION_ERROR',
          message: parsed.error.issues[0]?.message ?? '参数不合法',
        },
        400,
      );
    }

    const { username, password } = parsed.data;
    const user = deps.dbCtx.db
      .select()
      .from(schema.users)
      .where(sql`lower(${schema.users.username}) = lower(${username})`)
      .get();

    if (!user) {
      return c.json(
        { error: 'INVALID_CREDENTIALS', message: '用户名或密码错误' },
        401,
      );
    }

    const valid = await verifyPassword(password, user.passwordHash);
    if (!valid) {
      return c.json(
        { error: 'INVALID_CREDENTIALS', message: '用户名或密码错误' },
        401,
      );
    }

    if (user.isBanned === 1) {
      return c.json({ error: 'ACCOUNT_BANNED', message: '该账号已被停用' }, 403);
    }

    deps.dbCtx.db
      .update(schema.users)
      .set({ lastLoginAt: Date.now() })
      .where(sql`${schema.users.id} = ${user.id}`)
      .run();

    const token = await signAuthToken(
      { userId: user.id, username: user.username, role: user.role },
      deps.jwtSecret,
    );

    return c.json({
      token,
      user: {
        id: user.id,
        username: user.username,
        role: user.role,
      },
    });
  });

  router.get('/me', requireAuth, (c) => {
    const user = c.get('user')!;
    return c.json({
      user: {
        id: user.id,
        username: user.username,
        role: user.role,
      },
    });
  });

  return router;
}
