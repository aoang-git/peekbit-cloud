# peekbit-cloud

PeekBit 平台的云端后端与部署仓库（**Public** 仓库），为 `peekbit-studio` 与 `peekbit-daemon` 提供官方 `.ufs2` 固件分发、解耦社区资源分享（主题 / 字库 / 媒体）及极简用户与后台管理能力。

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

## 部署与发布

- **API**：push `main` 触发 GitHub Actions 测试、构建 `linux/amd64` 镜像推送到 `ghcr.io/aoang-git/peekbit-cloud:latest`，再 SSH 到服务器执行 `docker compose pull api && up -d`。
- **静态分发**：`public-dist/registry/` 与 `public-dist/updates/runtime/` 仍为手动 `scp`；`public-dist/updates/daemon/` 由 `peekbit-daemon` release workflow 独占，**禁止整目录同步**（会回退线上 `latest.json`）。
- 运维细节见 [`deploy/HERMES_RUNBOOK.md`](./deploy/HERMES_RUNBOOK.md)，发布规则见 [`../peekbit-spec/docs/RELEASE_AND_UPDATE.md`](../peekbit-spec/docs/RELEASE_AND_UPDATE.md)。
