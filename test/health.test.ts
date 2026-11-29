import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { openDatabase, seedDatabaseDefaults, type DatabaseContext } from '../src/db/index.js';
import * as schema from '../src/db/schema.js';
import { loadEnv } from '../src/env.js';
import { hashPassword, verifyPassword } from '../src/services/password.js';

describe('peekbit-cloud M1 基础能力', () => {
  const contexts: DatabaseContext[] = [];

  afterEach(() => {
    while (contexts.length > 0) {
      contexts.pop()?.close();
    }
  });

  it('GET /v1/health 返回正常状态并完成默认数据初始化', async () => {
    const dbCtx = openDatabase(':memory:');
    contexts.push(dbCtx);

    await seedDatabaseDefaults(dbCtx, {
      adminUsername: 'admin_test',
      adminPassword: 'secret-password',
    });

    const env = loadEnv({ DB_PATH: ':memory:', NODE_ENV: 'test' });
    const app = createApp({ env, dbCtx, version: '0.1.0' });

    const res = await app.request('/v1/health');
    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.service).toBe('peekbit-cloud');
    expect(body.db).toBe('ok');

    const apps = dbCtx.db.select().from(schema.firmwareApps).all();
    expect(apps).toHaveLength(1);
    expect(apps[0]?.firmwareId).toBe('AgentTick_NV3007_279_428x142_USB');

    const admins = dbCtx.db.select().from(schema.users).all();
    expect(admins).toHaveLength(1);
    expect(admins[0]?.username).toBe('admin_test');
    expect(admins[0]?.role).toBe('admin');
  });

  it('scrypt 密码加盐哈希与校验工作正常', async () => {
    const hash = await hashPassword('peekbit-123456');
    expect(hash.startsWith('scrypt$')).toBe(true);
    expect(await verifyPassword('peekbit-123456', hash)).toBe(true);
    expect(await verifyPassword('wrong-password', hash)).toBe(false);
  });
});
