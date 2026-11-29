import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { openDatabase, seedDatabaseDefaults, type DatabaseContext } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';

function buildSyntheticUfs2(options: {
  imageLen: number;
  declaredImageLimit: number;
  buildVer?: number;
  series?: number;
  hardware?: number;
}): Uint8Array {
  const fullRecords = Math.floor(options.imageLen / 1024);
  const tailCipher = options.imageLen % 1024;
  const bodyLen = fullRecords * 1040 + (tailCipher > 0 ? tailCipher + 16 : 0);
  const raw = new Uint8Array(144 + bodyLen);
  raw[0] = 'U'.charCodeAt(0);
  raw[1] = 'F'.charCodeAt(0);
  raw[2] = 'S'.charCodeAt(0);
  raw[3] = '2'.charCodeAt(0);

  const view = new DataView(raw.buffer);
  view.setUint32(4, options.series ?? 1, true);
  view.setUint32(8, options.hardware ?? 279, true);
  view.setUint32(12, 2, true);
  view.setUint32(16, 1, true);
  view.setUint32(20, options.buildVer ?? 240, true);
  view.setUint32(24, 1, true);
  view.setUint32(28, options.imageLen, true);
  view.setUint32(32, 1, true);
  view.setUint32(76, options.declaredImageLimit, true);

  for (let i = 144; i < raw.length; i += 1) {
    raw[i] = (i * 17) & 0xff;
  }
  return raw;
}

describe('peekbit-cloud M2 认证、用户管理与固件分发', () => {
  const contexts: DatabaseContext[] = [];
  const tempDirs: string[] = [];

  afterEach(() => {
    while (contexts.length > 0) contexts.pop()?.close();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  async function setupTestApp() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'peekbit-cloud-m2-'));
    tempDirs.push(tmpDir);
    const dbCtx = openDatabase(':memory:');
    contexts.push(dbCtx);

    await seedDatabaseDefaults(dbCtx, {
      adminUsername: 'renxi',
      adminPassword: 'admin-password-123',
    });

    const env = loadEnv({
      DB_PATH: ':memory:',
      STORAGE_DIR: tmpDir,
      NODE_ENV: 'test',
      JWT_SECRET: 'test-jwt-secret-key-at-least-32-chars',
    });
    const app = createApp({ env, dbCtx, version: '0.1.0' });
    return { app, tmpDir, dbCtx };
  }

  async function loginAs(
    app: ReturnType<typeof createApp>,
    username: string,
    password: string,
  ): Promise<string> {
    const res = await app.request('/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { token: string };
    return body.token;
  }

  it('支持极简注册登录、管理员列表改密与封禁拦截', async () => {
    const { app } = await setupTestApp();

    const regRes = await app.request('/v1/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'Alice_01', password: 'user-pass-123' }),
    });
    expect(regRes.status).toBe(201);
    const regBody = (await regRes.json()) as {
      token: string;
      user: { id: number; username: string; role: string };
    };
    expect(regBody.user.username).toBe('Alice_01');
    expect(regBody.user.role).toBe('user');

    // 大小写不敏感重名拦截
    const dupRes = await app.request('/v1/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'alice_01', password: 'another-pass' }),
    });
    expect(dupRes.status).toBe(409);

    // 普通用户无权访问管理员接口
    const forbiddenRes = await app.request('/v1/admin/users', {
      headers: { Authorization: `Bearer ${regBody.token}` },
    });
    expect(forbiddenRes.status).toBe(403);

    const adminToken = await loginAs(app, 'renxi', 'admin-password-123');
    const listRes = await app.request('/v1/admin/users', {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      items: Array<{ id: number; username: string; role: string }>;
    };
    expect(listBody.items).toHaveLength(2);

    // 管理员重置普通用户密码
    const resetRes = await app.request(`/v1/admin/users/${regBody.user.id}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ newPassword: 'reset-pass-456' }),
    });
    expect(resetRes.status).toBe(200);

    const newUserToken = await loginAs(app, 'Alice_01', 'reset-pass-456');
    const meRes = await app.request('/v1/auth/me', {
      headers: { Authorization: `Bearer ${newUserToken}` },
    });
    expect(meRes.status).toBe(200);

    // 管理员封禁用户后，旧 Token 立即失效
    const banRes = await app.request(`/v1/admin/users/${regBody.user.id}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ isBanned: true }),
    });
    expect(banRes.status).toBe(200);

    const meAfterBan = await app.request('/v1/auth/me', {
      headers: { Authorization: `Bearer ${newUserToken}` },
    });
    expect(meAfterBan.status).toBe(403);
  });

  it('支持按硬件×固件×面板分级发布 .ufs2、强校验、版本轮换与撤回', async () => {
    const { app } = await setupTestApp();
    const adminToken = await loginAs(app, 'renxi', 'admin-password-123');

    // 新增 mini-169 固件形态，同时拦截 mini-169 不支持的 clock-agent-frames
    const badAppRes = await app.request('/v1/admin/firmware-apps', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        firmwareId: 'InvalidMiniFrames',
        boardId: 'mini-169',
        appId: 'clock-agent-frames',
        panelId: 'InvalidMiniFrames',
        displayName: '不支持的形态',
      }),
    });
    expect(badAppRes.status).toBe(400);

    const miniAppRes = await app.request('/v1/admin/firmware-apps', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        firmwareId: 'HwMon_ST7789_169_280x240_USB',
        boardId: 'mini-169',
        appId: 'hw-monitor',
        panelId: 'HwMon_ST7789_169_280x240_USB',
        displayName: 'PeekBit Mini 硬件监控固件',
        summary: '专用 PC 监控面板固件',
      }),
    });
    expect(miniAppRes.status).toBe(201);

    // 校验 .ufs2 超限拦截（给 mini-169 传超过 122880 B 的包）
    const oversizedUfs2 = buildSyntheticUfs2({
      imageLen: 150000,
      declaredImageLimit: 122880,
    });
    const oversizedForm = new FormData();
    oversizedForm.set('firmwareId', 'HwMon_ST7789_169_280x240_USB');
    oversizedForm.set('version', 'v1.0.0');
    oversizedForm.set('file', new File([oversizedUfs2], 'bad.ufs2'));

    const badUploadRes = await app.request('/v1/admin/firmwares', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: oversizedForm,
    });
    expect(badUploadRes.status).toBe(400);

    // 合法发布 bar-279 v2.4.0 与 v2.4.1，校验 isLatest 自动轮换
    const ufs2V1 = buildSyntheticUfs2({
      imageLen: 2048,
      declaredImageLimit: 225280,
      buildVer: 240,
    });
    const formV1 = new FormData();
    formV1.set('firmwareId', 'AgentTick_NV3007_279_428x142_USB');
    formV1.set('channel', 'stable');
    formV1.set('version', 'v2.4.0');
    formV1.set('summary', '首个正式版');
    formV1.set('file', new File([ufs2V1], 'agent-240.ufs2'));

    const upV1 = await app.request('/v1/admin/firmwares', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: formV1,
    });
    expect(upV1.status).toBe(201);
    const bodyV1 = (await upV1.json()) as {
      item: { id: number; isLatest: boolean; downloadUrl: string };
    };
    expect(bodyV1.item.isLatest).toBe(true);
    expect(bodyV1.item.downloadUrl.startsWith('/storage/blobs/')).toBe(true);

    const ufs2V2 = buildSyntheticUfs2({
      imageLen: 2500,
      declaredImageLimit: 0, // bar-279 允许 declaredImageLimit=0
      buildVer: 241,
    });
    const formV2 = new FormData();
    formV2.set('firmwareId', 'AgentTick_NV3007_279_428x142_USB');
    formV2.set('channel', 'stable');
    formV2.set('version', 'v2.4.1');
    formV2.set('summary', '支持持久化标签');
    formV2.set('file', new File([ufs2V2], 'agent-241.ufs2'));

    const upV2 = await app.request('/v1/admin/firmwares', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: formV2,
    });
    expect(upV2.status).toBe(201);

    const publicRes = await app.request('/v1/firmwares?boardId=bar-279');
    expect(publicRes.status).toBe(200);
    const publicBody = (await publicRes.json()) as {
      items: Array<{ id: number; version: string; isLatest: boolean; panelId: string }>;
    };
    expect(publicBody.items).toHaveLength(2);
    expect(publicBody.items[0]?.version).toBe('v2.4.1');
    expect(publicBody.items[0]?.isLatest).toBe(true);
    expect(publicBody.items[0]?.panelId).toBe('AgentTick_NV3007_279_428x142_USB');
    expect(publicBody.items[1]?.version).toBe('v2.4.0');
    expect(publicBody.items[1]?.isLatest).toBe(false);

    // 下载实测字节完全一致
    const dlRes = await app.request(`/v1/firmwares/${publicBody.items[0]!.id}/download`);
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers.get('content-disposition')).toContain('v2.4.1.ufs2');
    const dlBytes = new Uint8Array(await dlRes.arrayBuffer());
    expect(dlBytes).toEqual(ufs2V2);

    // 撤回 v2.4.1 后不再出现在公开列表且下载返回 404
    const yankRes = await app.request(`/v1/admin/firmwares/${publicBody.items[0]!.id}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ status: 'yanked' }),
    });
    expect(yankRes.status).toBe(200);

    const dlAfterYank = await app.request(`/v1/firmwares/${publicBody.items[0]!.id}/download`);
    expect(dlAfterYank.status).toBe(404);
  });
});
