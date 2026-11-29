# STATUS.md — peekbit-cloud

> 本文件保持精简（不超过 80 行）。

## 当前状态（2026-11-29）

- **所处阶段**：M1 工程骨架与自动部署流水线搭建中。
- **已完成选型**：`Node.js 22 LTS + TypeScript + Hono + Zod + SQLite (WAL) + Drizzle ORM`，GitHub **Private** 仓库 + GHCR 私有镜像拉取，宿主机 `caddy.service` 反向代理 `127.0.0.1:3000` 并直出 `/srv/peekbit/storage`。

## 后续里程碑

- **M1**：初始化仓库骨架、SQLite WAL + Drizzle Schema、`/v1/health`、`Dockerfile`、`deploy/compose.yaml`、GitHub Actions CI/CD 跑通 `https://api.peekbit.aoangen.top/v1/health`。
- **M2**：`firmware_apps` × `firmwares`（`boardId × firmwareId × panelId`）分级管理、`.ufs2` 144 B 头解析校验与 `/srv/peekbit/storage` 内容寻址分发。
- **M3**：极简用户名密码注册/登录（`scrypt` + JWT）、解耦社区资源（`theme` / `font` / `gif` / `pack`）发布/点赞/下载计数，对接 `peekbit-studio`。
- **M4**：管理员内容删隐/精选、用户列表改密/封禁管理台与 `HERMES_RUNBOOK.md` 巡检备份交付。
