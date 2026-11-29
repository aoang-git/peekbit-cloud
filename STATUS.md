# STATUS.md — peekbit-cloud

> 本文件保持精简（不超过 80 行）。

## 当前状态（2026-11-29）

- **所处阶段**：M2 已完成并验证通过（极简用户认证与后台改密/封禁、硬件×固件×面板分级管理、`.ufs2` 144 B 头校验与 SHA256 内容寻址分发）。
- **已上线接口**：`/v1/health`、`/v1/auth/{register,login,me}`、`/v1/firmware-apps`、`/v1/firmwares`、`/v1/firmwares/:id/download`、`/v1/admin/{firmware-apps,firmwares,users}`。

## 后续里程碑

- **M3**：解耦社区资源校验（`theme` / `font` / `gif` / `pack`，无预览图存储）与投稿/列表/点赞/下载计数接口，并在 `peekbit-studio` 新增 `httpProvider.ts` 接入真实后端与增量写入。
- **M4**：在 `peekbit-studio` 落地管理员后台抽屉（硬件固件管理、社区作品删隐/精选、用户列表改密/封禁）与服务器 Hermes Agent 巡检备份交接。
