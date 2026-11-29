import fs from 'node:fs';
import path from 'node:path';
import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { openDatabase, seedDatabaseDefaults } from './db/index.js';
import { loadEnv } from './env.js';

const APP_VERSION = '0.1.0';

async function main() {
  const env = loadEnv();
  fs.mkdirSync(path.join(env.STORAGE_DIR, 'blobs'), { recursive: true });
  fs.mkdirSync(path.join(env.STORAGE_DIR, 'tmp'), { recursive: true });

  const dbCtx = openDatabase(env.DB_PATH);
  await seedDatabaseDefaults(dbCtx, {
    adminUsername: env.BOOTSTRAP_ADMIN_USERNAME,
    adminPassword: env.BOOTSTRAP_ADMIN_PASSWORD,
  });

  const app = createApp({
    env,
    dbCtx,
    version: APP_VERSION,
  });

  const server = serve(
    {
      fetch: app.fetch,
      hostname: env.HOST,
      port: env.PORT,
    },
    (info) => {
      console.log(
        `[peekbit-cloud] 服务已启动: http://${info.address}:${info.port} (${env.NODE_ENV})`,
      );
    },
  );

  const shutdown = (signal: string) => {
    console.log(`[peekbit-cloud] 收到 ${signal}，正在优雅关闭...`);
    server.close(() => {
      dbCtx.close();
      process.exit(0);
    });
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('[peekbit-cloud] 启动失败:', err);
  process.exit(1);
});
