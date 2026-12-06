import {
  index,
  integer,
  primaryKey,
  sqliteTable,
  text,
} from 'drizzle-orm/sqlite-core';

/**
 * 极简用户表：登录名与发布署名二合一，仅用于署名与防滥用控制。
 */
export const users = sqliteTable('users', {
  id: integer('id').primaryKey({ autoIncrement: true }),
  username: text('username').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  role: text('role', { enum: ['user', 'admin'] })
    .notNull()
    .default('user'),
  isBanned: integer('is_banned').notNull().default(0),
  createdAt: integer('created_at').notNull(),
  lastLoginAt: integer('last_login_at'),
});

/**
 * 硬件 × 功能固件 × 控制面板注册表：
 * 同一硬件（boardId）可对应多种不同功能固件（appId / firmwareId），各自绑定独立控制面板（panelId）。
 */
export const firmwareApps = sqliteTable(
  'firmware_apps',
  {
    firmwareId: text('firmware_id').primaryKey(),
    boardId: text('board_id').notNull(),
    appId: text('app_id').notNull(),
    panelId: text('panel_id').notNull(),
    displayName: text('display_name').notNull(),
    summary: text('summary').notNull().default(''),
    sortOrder: integer('sort_order').notNull().default(0),
    isActive: integer('is_active').notNull().default(1),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('idx_firmware_apps_board').on(t.boardId, t.appId)],
);

/**
 * 官方签名 .ufs2 固件版本包索引：
 * 严格挂载在指定的 (boardId, firmwareId) 下，仅管理员可发布与撤回。
 */
export const firmwares = sqliteTable(
  'firmwares',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    firmwareId: text('firmware_id')
      .notNull()
      .references(() => firmwareApps.firmwareId, { onDelete: 'cascade' }),
    boardId: text('board_id').notNull(),
    appId: text('app_id').notNull(),
    channel: text('channel', { enum: ['stable', 'beta'] })
      .notNull()
      .default('stable'),
    version: text('version').notNull(),
    buildVer: integer('build_ver').notNull(),
    securityVer: integer('security_ver').notNull(),
    minBootVer: integer('min_boot_ver').notNull(),
    series: integer('series').notNull(),
    hardware: integer('hardware').notNull(),
    layout: integer('layout').notNull(),
    keyId: integer('key_id').notNull(),
    imageLen: integer('image_len').notNull(),
    declaredImageLimit: integer('declared_image_limit').notNull(),
    fileSha256: text('file_sha256').notNull(),
    fileSize: integer('file_size').notNull(),
    summary: text('summary').notNull().default(''),
    releaseNotes: text('release_notes').notNull().default(''),
    isLatest: integer('is_latest').notNull().default(0),
    status: text('status', { enum: ['published', 'yanked'] })
      .notNull()
      .default('published'),
    publishedBy: integer('published_by').references(() => users.id),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [
    index('idx_firmwares_lookup').on(t.boardId, t.firmwareId, t.channel, t.status),
    index('idx_firmwares_sha256').on(t.fileSha256),
  ],
);

/**
 * 社区分享条目（theme / font / gif / pack）：
 * 不存储静态预览图，由前端依据 metaJson 或二进制实体实时参数化绘制；上传即展示。
 */
export const communityItems = sqliteTable(
  'community_items',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    type: text('type', { enum: ['theme', 'font', 'gif', 'pack'] }).notNull(),
    title: text('title').notNull(),
    desc: text('desc').notNull().default(''),
    authorId: integer('author_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    boardScope: text('board_scope').notNull().default('bar-279'),
    appScope: text('app_scope').notNull().default('all'),
    metaJson: text('meta_json').notNull().default('{}'),
    payloadSha256: text('payload_sha256').notNull(),
    payloadSize: integer('payload_size').notNull(),
    likesCount: integer('likes_count').notNull().default(0),
    downloadsCount: integer('downloads_count').notNull().default(0),
    featured: integer('featured').notNull().default(0),
    status: text('status', { enum: ['published', 'hidden'] })
      .notNull()
      .default('published'),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [
    index('idx_community_feed').on(t.status, t.type, t.boardScope, t.likesCount),
    index('idx_community_author').on(t.authorId),
  ],
);

/**
 * 社区点赞关系表（联合主键防刷赞，支持取消点赞）。
 */
export const communityLikes = sqliteTable(
  'community_likes',
  {
    userId: integer('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    itemId: integer('item_id')
      .notNull()
      .references(() => communityItems.id, { onDelete: 'cascade' }),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.itemId] })],
);

/**
 * 资源下载文件表（上位机、3D 外壳模型、说明书等）：
 * 仅管理员可上传、更新与删除，前端展示文件名（含后缀）与文件说明。
 */
export const downloadFiles = sqliteTable(
  'download_files',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    fileName: text('file_name').notNull(),
    description: text('description').notNull().default(''),
    mimeType: text('mime_type').notNull().default('application/octet-stream'),
    fileSha256: text('file_sha256').notNull(),
    fileSize: integer('file_size').notNull(),
    websiteUrl: text('website_url').notNull().default(''),
    githubUrl: text('github_url').notNull().default(''),
    linksJson: text('links_json').notNull().default('[]'),
    imagesJson: text('images_json').notNull().default('[]'),
    downloadsCount: integer('downloads_count').notNull().default(0),
    sortOrder: integer('sort_order').notNull().default(0),
    uploadedBy: integer('uploaded_by').references(() => users.id),
    createdAt: integer('created_at').notNull(),
    updatedAt: integer('updated_at').notNull(),
  },
  (t) => [index('idx_download_files_sort').on(t.sortOrder, t.createdAt)],
);

/**
 * 管理员操作留痕表。
 */
export const auditLogs = sqliteTable(
  'audit_logs',
  {
    id: integer('id').primaryKey({ autoIncrement: true }),
    actorId: integer('actor_id')
      .notNull()
      .references(() => users.id),
    action: text('action').notNull(),
    targetType: text('target_type').notNull(),
    targetId: text('target_id').notNull(),
    metaJson: text('meta_json').notNull().default('{}'),
    createdAt: integer('created_at').notNull(),
  },
  (t) => [index('idx_audit_created').on(t.createdAt)],
);
