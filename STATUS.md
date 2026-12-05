# STATUS.md — peekbit-cloud

> 本文件保持精简（不超过 80 行）。

## 当前状态（2026-12-06）

- **所处阶段**：API 已上线，`/v1/health` 正常；GitHub Actions 构建 GHCR 镜像 + Docker Compose 部署链路已跑通。
- **已上线接口**：`/v1/health`、`/v1/auth/{register,login,me}`、`/v1/firmware-apps`、`/v1/firmwares`、`/v1/community/items`（含 `like`/`download`/`payload`）、`/v1/admin/{firmware-apps,firmwares,community/items,users}`。
- **静态分发**：`public-dist/registry/` 与 `public-dist/updates/runtime/` 为手动 `scp`；`public-dist/updates/daemon/` 由 `peekbit-daemon` release workflow 独占，禁止整目录同步。
- **CI 备注**：2026-12-06 完成 CI 部署钥轮换；截至该日 cloud workflow 尚未重跑，首次 push 前建议手动 `workflow_dispatch` 验证一次。

## 后续里程碑

- **M4 运维交付**：Hermes 巡检/备份 runbook 已落地；待补 `public-dist` 同步自动化与服务器 `releases/` 保留策略。
- **发布流程**：见 [`../peekbit-spec/docs/RELEASE_AND_UPDATE.md`](../peekbit-spec/docs/RELEASE_AND_UPDATE.md)。
