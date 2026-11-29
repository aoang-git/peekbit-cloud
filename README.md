# peekbit-cloud

PeekBit 平台的云端后端与部署仓库（**Private** 私有仓库），为 `peekbit-studio` 与 `peekbit-daemon` 提供官方 `.ufs2` 固件分发、解耦社区资源分享（主题 / 字库 / 媒体）及极简用户与后台管理能力。

## 技术栈

- **运行时与语言**：Node.js 22 LTS + TypeScript（ESM）
- **Web 与校验**：Hono + `@hono/node-server` + Zod
- **数据库与 ORM**：SQLite（`better-sqlite3` WAL 模式）+ Drizzle ORM
- **文件存储**：宿主机 `/srv/peekbit/storage/blobs/` SHA256 内容寻址 + Caddy 静态直出
- **认证与安全**：用户名/密码（`crypto.scrypt` 加盐哈希）+ JWT（`jose`）
- **部署形态**：Docker 单容器回环监听 `127.0.0.1:3000:3000` + 宿主机 Caddy 统一反向代理

## 本地开发

```bash
cp .env.example .env
npm ci
npm run check
npm run dev
```
