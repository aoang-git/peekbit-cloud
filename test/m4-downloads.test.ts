import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { openDatabase, seedDatabaseDefaults, type DatabaseContext } from '../src/db/index.js';
import { loadEnv } from '../src/env.js';

describe('peekbit-cloud M4 资源下载文件上传与管理', () => {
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
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'peekbit-cloud-m4-'));
    tempDirs.push(tmpDir);
    const dbCtx = openDatabase(':memory:');
    contexts.push(dbCtx);

    await seedDatabaseDefaults(dbCtx, {
      adminUsername: 'admin',
      adminPassword: 'AdminPassword123',
    });

    const env = loadEnv({
      NODE_ENV: 'test',
      PORT: '8787',
      DB_PATH: ':memory:',
      STORAGE_DIR: path.join(tmpDir, 'storage'),
      JWT_SECRET: 'test-secret-0123456789-abcdef-0123456789',
      CORS_ORIGINS: 'https://peekbit.aoangen.top',
    });

    const app = createApp({ env, dbCtx, version: '0.1.0-test' });
    const loginRes = await app.request('/v1/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'AdminPassword123' }),
    });
    const loginJson = (await loginRes.json()) as { token: string };
    return { app, adminToken: loginJson.token };
  }

  it('支持管理员上传、公开列表、中文文件名下载、更新说明与删除', async () => {
    const { app, adminToken } = await setupTestApp();

    // 1. 初始公开列表为空
    const emptyRes = await app.request('/v1/downloads');
    expect(emptyRes.status).toBe(200);
    const emptyJson = (await emptyRes.json()) as { items: unknown[] };
    expect(emptyJson.items).toEqual([]);

    // 2. 管理员上传 STL 文件与说明
    const stlBytes = new TextEncoder().encode('solid peekbit_case\nendsolid peekbit_case\n');
    const form = new FormData();
    form.append('file', new File([stlBytes], '外壳.stl', { type: 'model/stl' }));
    form.append('description', '适用于3D打印加工的外壳模型');

    const uploadRes = await app.request('/v1/admin/downloads', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
      body: form,
    });
    expect(uploadRes.status).toBe(201);
    const uploadJson = (await uploadRes.json()) as {
      item: {
        id: number;
        fileName: string;
        description: string;
        fileSize: number;
        directDownloadPath: string;
      };
    };
    expect(uploadJson.item.fileName).toBe('外壳.stl');
    expect(uploadJson.item.description).toBe('适用于3D打印加工的外壳模型');
    expect(uploadJson.item.fileSize).toBe(stlBytes.byteLength);

    // 3. 公开下载并验证 UTF-8 文件名与下载次数累加
    const dlRes = await app.request(uploadJson.item.directDownloadPath);
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers.get('content-disposition')).toContain(
      encodeURIComponent('外壳.stl'),
    );
    const dlBuf = new Uint8Array(await dlRes.arrayBuffer());
    expect(dlBuf).toEqual(stlBytes);

    // 4. 更新文件名与说明
    const patchRes = await app.request(`/v1/admin/downloads/${uploadJson.item.id}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${adminToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        fileName: '外壳_v2.stl',
        description: '适用于3D打印加工的加厚外壳模型',
      }),
    });
    expect(patchRes.status).toBe(200);

    const listRes = await app.request('/v1/downloads');
    const listJson = (await listRes.json()) as {
      items: Array<{
        id: number;
        fileName: string;
        description: string;
        downloadsCount: number;
      }>;
    };
    expect(listJson.items).toHaveLength(1);
    expect(listJson.items[0]!.fileName).toBe('外壳_v2.stl');
    expect(listJson.items[0]!.description).toBe('适用于3D打印加工的加厚外壳模型');
    expect(listJson.items[0]!.downloadsCount).toBe(1);

    // 5. 删除文件
    const delRes = await app.request(`/v1/admin/downloads/${uploadJson.item.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(delRes.status).toBe(200);

    const afterDelRes = await app.request('/v1/downloads');
    const afterDelJson = (await afterDelRes.json()) as { items: unknown[] };
    expect(afterDelJson.items).toHaveLength(0);
  });
});
