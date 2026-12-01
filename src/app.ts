import { Hono } from 'hono';
import { cors } from 'hono/cors';
import type { DatabaseContext } from './db/index.js';
import type { AppEnv } from './env.js';
import {
  createOptionalAuthMiddleware,
  type AuthVariables,
} from './middleware/auth.js';
import { createAdminRoutes } from './routes/admin.js';
import { createAuthRoutes } from './routes/auth.js';
import { createCommunityRoutes } from './routes/community.js';
import { createDownloadRoutes } from './routes/downloads.js';
import { createFirmwareRoutes } from './routes/firmwares.js';

export interface AppDependencies {
  env: AppEnv;
  dbCtx: DatabaseContext;
  version: string;
}

export function createApp(deps: AppDependencies): Hono<{ Variables: AuthVariables }> {
  const app = new Hono<{ Variables: AuthVariables }>();
  const allowedOrigins = deps.env.CORS_ORIGINS.split(',')
    .map((o) => o.trim())
    .filter(Boolean);

  app.use(
    '/v1/*',
    cors({
      origin: (origin) => {
        if (!origin) return allowedOrigins[0] ?? '*';
        return allowedOrigins.includes(origin) ? origin : '';
      },
      allowMethods: ['GET', 'POST', 'PATCH', 'DELETE', 'OPTIONS'],
      allowHeaders: ['Content-Type', 'Authorization'],
      maxAge: 86400,
    }),
  );

  app.use(
    '/v1/*',
    createOptionalAuthMiddleware(deps.dbCtx, deps.env.JWT_SECRET),
  );

  app.get('/v1/health', (c) => {
    const row = deps.dbCtx.sqlite.prepare('SELECT 1 AS ok').get() as
      | { ok: number }
      | undefined;

    return c.json({
      ok: row?.ok === 1,
      service: 'peekbit-cloud',
      version: deps.version,
      db: row?.ok === 1 ? 'ok' : 'error',
      timestamp: new Date().toISOString(),
    });
  });

  app.route(
    '/v1/auth',
    createAuthRoutes({
      dbCtx: deps.dbCtx,
      jwtSecret: deps.env.JWT_SECRET,
    }),
  );

  app.route(
    '/v1',
    createFirmwareRoutes({
      dbCtx: deps.dbCtx,
      storageDir: deps.env.STORAGE_DIR,
    }),
  );

  app.route(
    '/v1',
    createCommunityRoutes({
      dbCtx: deps.dbCtx,
      storageDir: deps.env.STORAGE_DIR,
    }),
  );

  app.route(
    '/v1',
    createDownloadRoutes({
      dbCtx: deps.dbCtx,
      storageDir: deps.env.STORAGE_DIR,
    }),
  );

  app.route(
    '/v1/admin',
    createAdminRoutes({
      dbCtx: deps.dbCtx,
      storageDir: deps.env.STORAGE_DIR,
    }),
  );

  app.notFound((c) => {
    return c.json({ error: 'NOT_FOUND', message: '接口不存在' }, 404);
  });

  app.onError((err, c) => {
    console.error('[peekbit-cloud] 未捕获异常:', err);
    return c.json({ error: 'INTERNAL_ERROR', message: '服务器内部错误' }, 500);
  });

  return app;
}
