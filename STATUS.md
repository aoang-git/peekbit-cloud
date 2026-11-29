# STATUS.md — peekbit-cloud

> 本文件保持精简（不超过 80 行）。

## 当前状态（2026-11-29）

- **所处阶段**：M3 后端能力已完成并验证通过（解耦社区资源校验与读写 API、点赞/下载计数、管理员隐藏/精选/删除接口）。
- **已上线接口**：`/v1/health`、`/v1/auth/{register,login,me}`、`/v1/firmware-apps`、`/v1/firmwares`、`/v1/community/items`（含 `like`/`download`/`payload`）、`/v1/admin/{firmware-apps,firmwares,community/items,users}`。

## 后续里程碑

- **M3 前端对接**：在 `peekbit-studio` 新增 `httpProvider.ts` 接通真实后端（登录、固件列表、社区参数化预览、全量/单项增量写入与管理员后台抽屉）。
- **M4 运维交付**：配合服务器 Hermes Agent 按 `deploy/HERMES_RUNBOOK.md` 落地上线巡检与 SQLite 定时热备份。
