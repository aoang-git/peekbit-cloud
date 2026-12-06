import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import { drizzle, type BetterSQLite3Database } from 'drizzle-orm/better-sqlite3';
import { hashPassword } from '../services/password.js';
import * as schema from './schema.js';

export type PeekBitDb = BetterSQLite3Database<typeof schema>;

export interface DatabaseContext {
  sqlite: Database.Database;
  db: PeekBitDb;
  close: () => void;
}

const BOOTSTRAP_DDL = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user',
  is_banned INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  last_login_at INTEGER
);

CREATE TABLE IF NOT EXISTS firmware_apps (
  firmware_id TEXT PRIMARY KEY,
  board_id TEXT NOT NULL,
  app_id TEXT NOT NULL,
  panel_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_firmware_apps_board ON firmware_apps(board_id, app_id);

CREATE TABLE IF NOT EXISTS firmwares (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  firmware_id TEXT NOT NULL REFERENCES firmware_apps(firmware_id) ON DELETE CASCADE,
  board_id TEXT NOT NULL,
  app_id TEXT NOT NULL,
  channel TEXT NOT NULL DEFAULT 'stable',
  version TEXT NOT NULL,
  build_ver INTEGER NOT NULL,
  security_ver INTEGER NOT NULL,
  min_boot_ver INTEGER NOT NULL,
  series INTEGER NOT NULL,
  hardware INTEGER NOT NULL,
  layout INTEGER NOT NULL,
  key_id INTEGER NOT NULL,
  image_len INTEGER NOT NULL,
  declared_image_limit INTEGER NOT NULL,
  file_sha256 TEXT NOT NULL,
  file_size INTEGER NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  release_notes TEXT NOT NULL DEFAULT '',
  is_latest INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'published',
  published_by INTEGER REFERENCES users(id),
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_firmwares_lookup ON firmwares(board_id, firmware_id, channel, status);
CREATE INDEX IF NOT EXISTS idx_firmwares_sha256 ON firmwares(file_sha256);

CREATE TABLE IF NOT EXISTS community_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  title TEXT NOT NULL,
  desc TEXT NOT NULL DEFAULT '',
  author_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  board_scope TEXT NOT NULL DEFAULT 'bar-279',
  app_scope TEXT NOT NULL DEFAULT 'all',
  meta_json TEXT NOT NULL DEFAULT '{}',
  payload_sha256 TEXT NOT NULL,
  payload_size INTEGER NOT NULL,
  likes_count INTEGER NOT NULL DEFAULT 0,
  downloads_count INTEGER NOT NULL DEFAULT 0,
  featured INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'published',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_community_feed ON community_items(status, type, board_scope, likes_count);
CREATE INDEX IF NOT EXISTS idx_community_author ON community_items(author_id);

CREATE TABLE IF NOT EXISTS community_likes (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_id INTEGER NOT NULL REFERENCES community_items(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, item_id)
);

CREATE TABLE IF NOT EXISTS download_files (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
  file_sha256 TEXT NOT NULL,
  file_size INTEGER NOT NULL,
  website_url TEXT NOT NULL DEFAULT '',
  github_url TEXT NOT NULL DEFAULT '',
  links_json TEXT NOT NULL DEFAULT '[]',
  images_json TEXT NOT NULL DEFAULT '[]',
  downloads_count INTEGER NOT NULL DEFAULT 0,
  sort_order INTEGER NOT NULL DEFAULT 0,
  uploaded_by INTEGER REFERENCES users(id),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_download_files_sort ON download_files(sort_order, created_at);

CREATE TABLE IF NOT EXISTS audit_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  actor_id INTEGER NOT NULL REFERENCES users(id),
  action TEXT NOT NULL,
  target_type TEXT NOT NULL,
  target_id TEXT NOT NULL,
  meta_json TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at);
`;

export function openDatabase(dbPath: string): DatabaseContext {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const sqlite = new Database(dbPath);
  sqlite.pragma('journal_mode = WAL');
  sqlite.pragma('synchronous = NORMAL');
  sqlite.pragma('foreign_keys = ON');
  sqlite.pragma('busy_timeout = 5000');
  sqlite.exec(BOOTSTRAP_DDL);

  // 幂等补齐 download_files 新增可选列（兼容已有数据库）
  const dlCols = new Set(
    (sqlite.prepare('PRAGMA table_info(download_files)').all() as Array<{ name: string }>).map(
      (col) => col.name,
    ),
  );
  if (!dlCols.has('website_url')) {
    sqlite.exec("ALTER TABLE download_files ADD COLUMN website_url TEXT NOT NULL DEFAULT ''");
  }
  if (!dlCols.has('github_url')) {
    sqlite.exec("ALTER TABLE download_files ADD COLUMN github_url TEXT NOT NULL DEFAULT ''");
  }
  if (!dlCols.has('links_json')) {
    sqlite.exec("ALTER TABLE download_files ADD COLUMN links_json TEXT NOT NULL DEFAULT '[]'");
  }
  if (!dlCols.has('images_json')) {
    sqlite.exec("ALTER TABLE download_files ADD COLUMN images_json TEXT NOT NULL DEFAULT '[]'");
  }

  const db = drizzle(sqlite, { schema });
  return {
    sqlite,
    db,
    close: () => sqlite.close(),
  };
}

/**
 * 幂等初始化默认固件形态与首个管理员账号（若配置了环境变量且尚无管理员）。
 */
export async function seedDatabaseDefaults(
  ctx: DatabaseContext,
  options?: { adminUsername?: string; adminPassword?: string },
): Promise<void> {
  const now = Date.now();
  const existingApp = ctx.db
    .select({ firmwareId: schema.firmwareApps.firmwareId })
    .from(schema.firmwareApps)
    .where(eq(schema.firmwareApps.firmwareId, 'AgentTick_NV3007_279_428x142_USB'))
    .get();

  if (!existingApp) {
    ctx.db
      .insert(schema.firmwareApps)
      .values({
        firmwareId: 'AgentTick_NV3007_279_428x142_USB',
        boardId: 'bar-279',
        appId: 'clock-agent-frames',
        panelId: 'AgentTick_NV3007_279_428x142_USB',
        displayName: 'AgentTick 主时钟 / 表情 / Agent 三态固件',
        summary: '支持 SGPK v3 32 槽媒体、双槽 SFNT v2 字库、Agent Group v2 TLV 与持久化标签。',
        sortOrder: 1,
        isActive: 1,
        createdAt: now,
      })
      .run();
  }

  if (options?.adminUsername && options?.adminPassword) {
    const existingAdmin = ctx.db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.role, 'admin'))
      .get();

    if (!existingAdmin) {
      const passwordHash = await hashPassword(options.adminPassword);
      ctx.db
        .insert(schema.users)
        .values({
          username: options.adminUsername,
          passwordHash,
          role: 'admin',
          isBanned: 0,
          createdAt: now,
        })
        .run();
    }
  }
}
