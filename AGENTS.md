# AGENTS.md — peekbit-cloud

`peekbit-cloud` 负责 PeekBit 云端 API、SQLite 数据模型、`.ufs2`/社区资源校验与容器化部署编排。

## 边界规则

- **契约真源**：硬件板卡、`.ufs2`、`.pbtheme`、`SFNT v2`、`SGPK v3` 格式定义以 `../peekbit-spec` 为唯一真源；不可在本仓库复制契约正文或放宽安全红线。
- **严禁事项**：
  - 严禁在仓库中存放签名私钥、生产 `.env`、数据库文件或真实用户密码。
  - 严禁允许社区用户上传 `.ufs2` 固件或含裸 `0x3F`/`0x5B` 256 B Flash 镜像的包体。
  - 严禁在服务器直接改源码；所有版本由 GitHub Actions 构建镜像推 GHCR 后经 `docker compose` 交付。
- **中文约定**：面向用户的说明、文档、注释与错误提示统一使用中文；代码标识符、JSON 键与 API 路径保持英文。
- **静态分发边界**：`public-dist/updates/daemon/` 由 `peekbit-daemon` release workflow 独占；禁止 `scp -r public-dist/*` 整目录覆盖 `/srv/peekbit/dist/`，registry/runtime 只按子目录同步。详见 `../peekbit-spec/docs/RELEASE_AND_UPDATE.md`。

## 常用检查

- `npm run check`（`typecheck` + `test` + `build`）
