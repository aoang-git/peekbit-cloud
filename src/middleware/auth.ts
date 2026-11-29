import { eq } from 'drizzle-orm';
import type { Context, MiddlewareHandler } from 'hono';
import type { DatabaseContext } from '../db/index.js';
import * as schema from '../db/schema.js';
import { verifyAuthToken } from '../services/jwt.js';

export interface AuthUser {
  id: number;
  username: string;
  role: 'user' | 'admin';
  isBanned: boolean;
}

export interface AuthVariables {
  user: AuthUser | null;
}

function extractBearerToken(c: Context): string | null {
  const auth = c.req.header('Authorization');
  if (!auth) return null;
  const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
  return match?.[1]?.trim() || null;
}

export function createOptionalAuthMiddleware(
  dbCtx: DatabaseContext,
  jwtSecret: string,
): MiddlewareHandler<{ Variables: AuthVariables }> {
  return async (c, next) => {
    const token = extractBearerToken(c);
    if (!token) {
      c.set('user', null);
      await next();
      return;
    }

    const payload = await verifyAuthToken(token, jwtSecret);
    if (!payload) {
      c.set('user', null);
      await next();
      return;
    }

    const userId = Number(payload.sub);
    if (!Number.isInteger(userId) || userId <= 0) {
      c.set('user', null);
      await next();
      return;
    }

    const row = dbCtx.db
      .select({
        id: schema.users.id,
        username: schema.users.username,
        role: schema.users.role,
        isBanned: schema.users.isBanned,
      })
      .from(schema.users)
      .where(eq(schema.users.id, userId))
      .get();

    if (!row) {
      c.set('user', null);
      await next();
      return;
    }

    c.set('user', {
      id: row.id,
      username: row.username,
      role: row.role,
      isBanned: row.isBanned === 1,
    });
    await next();
  };
}

export const requireAuth: MiddlewareHandler<{
  Variables: AuthVariables;
}> = async (c, next) => {
  const user = c.get('user');
  if (!user) {
    return c.json({ error: 'UNAUTHORIZED', message: '请先登录后再操作' }, 401);
  }
  if (user.isBanned) {
    return c.json({ error: 'ACCOUNT_BANNED', message: '该账号已被停用' }, 403);
  }
  await next();
};

export const requireAdmin: MiddlewareHandler<{
  Variables: AuthVariables;
}> = async (c, next) => {
  const user = c.get('user');
  if (!user) {
    return c.json({ error: 'UNAUTHORIZED', message: '请先登录管理员账号' }, 401);
  }
  if (user.isBanned) {
    return c.json({ error: 'ACCOUNT_BANNED', message: '该账号已被停用' }, 403);
  }
  if (user.role !== 'admin') {
    return c.json({ error: 'FORBIDDEN', message: '需要管理员权限' }, 403);
  }
  await next();
};
