# HERMES_RUNBOOK.md — `peekbit-cloud` 运维巡检与备份手册

> 本文档面向服务器上的 **Hermes Agent**，界定日常巡检、备份与告警边界（遵循 `ADR-012`：代码与镜像由 GitHub Actions 单向交付，不在服务器手动改代码）。

## 1. 关键路径与服务

- **Compose 文件**：`/srv/peekbit/compose.yaml`
- **环境变量（含 `JWT_SECRET`）**：`/srv/peekbit/.env`（权限保持 `600`，严禁外泄或提交）
- **持久化目录**：
  - `/srv/peekbit/db/`（SQLite WAL 主库 `peekbit.db`）
  - `/srv/peekbit/storage/`（SHA256 内容寻址 Blob）
  - `/srv/peekbit/studio/`（`peekbit.aoangen.top` 静态前端产物）
  - `/srv/peekbit/dist/`（`peekbit.aoangen.top/registry/` 与 `/updates/` 静态规则仓库与软件更新分发目录，源码位于 `peekbit-cloud/public-dist/`）
- **容器名**：`peekbit-api`（仅监听 `127.0.0.1:3000`）
- **公网路由**：宿主机 `caddy.service`（站点配置 `/etc/caddy/acli.d/sites/peekbit.caddy`，已关闭 `2019` 管理口，修改配置后使用 `sudo systemctl restart caddy`）

## 2. 日常巡检命令

```bash
# 1) 检查容器存活与健康状态
docker ps --filter "name=peekbit-api"
curl -fsS http://127.0.0.1:3000/v1/health

# 2) 检查公网 HTTPS 端到端响应
curl -fsSI https://peekbit.aoangen.top/
curl -fsS https://api.peekbit.aoangen.top/v1/health

# 3) 检查磁盘与容器内存水位
df -h /srv/peekbit
docker stats --no-stream peekbit-api
```

## 3. SQLite 定时热备份（推荐每日执行）

> 严禁直接 `cp` 正在写入 WAL 的 `.db` 文件，统一使用 SQLite `.backup` 或容器内在线快照：

```bash
mkdir -p /srv/peekbit/backups
STAMP=$(date +%Y%m%d-%H%M%S)
sqlite3 /srv/peekbit/db/peekbit.db ".backup '/srv/peekbit/backups/peekbit-${STAMP}.db'"
# 保留最近 14 天数据库备份
find /srv/peekbit/backups -name 'peekbit-*.db' -mtime +14 -delete
```

## 4. 异常处置边界

- **容器重启或健康异常**：执行 `docker logs --tail 100 peekbit-api` 收集错误，必要时 `docker compose -f /srv/peekbit/compose.yaml restart api`。
- **禁止操作**：不得在服务器上修改应用代码或手动 `docker build` 覆盖 GHCR 版本；不得使用 `docker-compose` 旧命令（统一 `docker compose`）。
