import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { openDatabase, seedDatabaseDefaults, type DatabaseContext } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';

function buildValidPbTheme(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1,
    targetBoards: ['bar-279'],
    title: '极简白块主题',
    clock: {
      skin: 0,
      cardEnabled: true,
      cardBgHex: '#ffffff',
      defaultColorHex: '#111111',
    },
    tags: { homeTags: [1, 2] },
    faceAppearance: { faceFgHex: '#ff6d00' },
    statusStyle: {},
    ...overrides,
  };
}

function buildValidSgpkBody(): Uint8Array {
  // 1 slot (slotIndex=0), 1 frame, fps=0, RAW_4BPP (5733 B)
  // dir = 4 + 12 = 16 B, pal = 32 B (off 16), ft = 8 B (off 48), data = 5733 B (off 56)
  const total = 56 + 5733;
  const buf = new Uint8Array(total);
  const view = new DataView(buf.buffer);
  view.setUint8(0, 1); // slotCount
  view.setUint8(4, 0); // slotIndex
  view.setUint8(5, 1); // frameCount
  view.setUint8(6, 0); // fps
  view.setUint32(8, 16, true); // palOff
  view.setUint32(12, 48, true); // ftOff
  view.setUint32(48, 56, true); // dataOff
  view.setUint16(52, 5733, true); // dataLen
  view.setUint8(54, 0); // RAW_4BPP
  return buf;
}

describe('peekbit-cloud M3 解耦社区分享与内容管理', () => {
  const contexts: DatabaseContext[] = [];
  const tempDirs: string[] = [];

  afterEach(() => {
    while (contexts.length > 0) contexts.pop()?.close();
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  async function setupApp() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'peekbit-cloud-m3-'));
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
    return { app };
  }

  async function registerUser(
    app: ReturnType<typeof createApp>,
    username: string,
  ): Promise<string> {
    const res = await app.request('/v1/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password: 'user-pass-123' }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as { token: string };
    return body.token;
  }

  async function loginAdmin(app: ReturnType<typeof createApp>): Promise<string> {
    const res = await app.request('/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'renxi', password: 'admin-password-123' }),
    });
    expect(res.status).toBe(200);
    return ((await res.json()) as { token: string }).token;
  }

  it('拦截 .ufs2、裸 Flash 镜像及预览图字段', async () => {
    const { app } = await setupApp();
    const userToken = await registerUser(app, 'maker_01');

    // 1) 拦截 UFS2
    const ufs2Res = await app.request('/v1/community/items', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${userToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        type: 'font',
        title: '非法固件',
        boardScope: 'bar-279',
        payloadBase64: Buffer.from('UFS21234567890').toString('base64'),
      }),
    });
    expect(ufs2Res.status).toBe(400);

    // 2) 拦截裸 0x3F/0x5B Flash 镜像
    const flashRes = await app.request('/v1/community/items', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${userToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        type: 'theme',
        title: '非法裸镜像',
        boardScope: 'bar-279',
        payload: buildValidPbTheme({ rawTheme256: 'AAAA' }),
      }),
    });
    expect(flashRes.status).toBe(400);

    // 3) 拦截冗余 previewPng
    const previewRes = await app.request('/v1/community/items', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${userToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        type: 'theme',
        title: '带冗余截图的主题',
        boardScope: 'bar-279',
        payload: buildValidPbTheme({ previewPng: 'iVBORw0KGgo=' }),
      }),
    });
    expect(previewRes.status).toBe(400);
  });

  it('支持解耦发布 theme/font/gif、上传即显示、点赞下载排序与管理员删隐', async () => {
    const { app } = await setupApp();
    const userToken = await registerUser(app, 'designer');
    const adminToken = await loginAdmin(app);

    // 发布纯 theme
    const themeRes = await app.request('/v1/community/items', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${userToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        type: 'theme',
        title: '橙色工位主题',
        desc: '纯语义配置，可自由混搭字体与头像',
        boardScope: 'bar-279',
        appScope: 'clock-agent-frames',
        payload: buildValidPbTheme(),
      }),
    });
    expect(themeRes.status).toBe(201);
    const themeItem = ((await themeRes.json()) as { item: { id: number; user: string } }).item;
    expect(themeItem.user).toBe('designer');

    // 发布独立 SFNT v2 字体（5,740 B）
    const sfntBytes = new Uint8Array(5740).fill(0x55);
    const fontForm = new FormData();
    fontForm.set('type', 'font');
    fontForm.set('title', 'Pixel 粗体数字');
    fontForm.set('boardScope', 'both');
    fontForm.set('appScope', 'all');
    fontForm.set('file', new File([sfntBytes], 'pixel.sfnt'));

    const fontRes = await app.request('/v1/community/items', {
      method: 'POST',
      headers: { Authorization: `Bearer ${userToken}` },
      body: fontForm,
    });
    expect(fontRes.status).toBe(201);
    const fontId = ((await fontRes.json()) as { item: { id: number } }).item.id;

    // 发布独立 SGPK v3 GIF
    const sgpkBytes = buildValidSgpkBody();
    const gifForm = new FormData();
    gifForm.set('type', 'gif');
    gifForm.set('title', '幽灵循环头像');
    gifForm.set('boardScope', 'bar-279');
    gifForm.set('file', new File([sgpkBytes], 'ghost.sgpk'));

    const gifRes = await app.request('/v1/community/items', {
      method: 'POST',
      headers: { Authorization: `Bearer ${userToken}` },
      body: gifForm,
    });
    expect(gifRes.status).toBe(201);

    // 按硬件范围筛选 mini-169：仅返回 boardScope=both 的字体
    const miniList = await app.request('/v1/community/items?boardId=mini-169');
    expect(miniList.status).toBe(200);
    const miniBody = (await miniList.json()) as {
      items: Array<{ id: number; type: string }>;
    };
    expect(miniBody.items).toHaveLength(1);
    expect(miniBody.items[0]?.type).toBe('font');

    // 点赞与下载计数
    const likeRes = await app.request(`/v1/community/items/${fontId}/like`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${userToken}` },
    });
    expect(likeRes.status).toBe(200);
    expect(((await likeRes.json()) as { liked: boolean; likesCount: number })).toEqual({
      liked: true,
      likesCount: 1,
    });

    const dlCountRes = await app.request(`/v1/community/items/${fontId}/download`, {
      method: 'POST',
    });
    expect(dlCountRes.status).toBe(200);
    expect(((await dlCountRes.json()) as { downloadsCount: number }).downloadsCount).toBe(1);

    // 验证实体二进制下载完全一致
    const payloadRes = await app.request(`/v1/community/items/${fontId}/payload`);
    expect(payloadRes.status).toBe(200);
    expect(new Uint8Array(await payloadRes.arrayBuffer())).toEqual(sfntBytes);

    // 管理员隐藏 themeItem 并精选 fontId
    const hideRes = await app.request(`/v1/admin/community/items/${themeItem.id}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ status: 'hidden' }),
    });
    expect(hideRes.status).toBe(200);

    const featureRes = await app.request(`/v1/admin/community/items/${fontId}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ featured: true }),
    });
    expect(featureRes.status).toBe(200);

    const publicFeed = await app.request('/v1/community/items?sort=likes');
    expect(publicFeed.status).toBe(200);
    const feedBody = (await publicFeed.json()) as {
      items: Array<{ id: number; featured: boolean }>;
    };
    expect(feedBody.items).toHaveLength(2);
    expect(feedBody.items[0]?.id).toBe(fontId);
    expect(feedBody.items[0]?.featured).toBe(true);

    // 管理员删除作品
    const delRes = await app.request(`/v1/admin/community/items/${themeItem.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(delRes.status).toBe(200);
  });
});
