# 数据库变更记录

记录 `server/src/database.ts` 中所有已提交的结构变更：变更内容、所在分支和提交、迁移方式、兼容性、回滚方式，以及在哪个环境执行过。规则见 `change-boundaries.md`（数据库结构变更属于高风险，需要用户批准）。

| 日期 | 变更 | 分支 / 提交 | 批准 | 迁移 | 兼容与回滚 | 已执行的环境 |
| --- | --- | --- | --- | --- | --- | --- |
| 2026-12-27 | 新表 `media_user_keeps`（media_id 主键 → media_items ON DELETE CASCADE，trip_id → trips ON DELETE CASCADE，kept_by，source CHECK restore / batch_restore / manual_protect，prev_reason，created_at）和索引 `idx_media_user_keeps_trip`。用途：人工恢复保护（`.kiro/specs/trash-zone` 需求 1） | `feat/user-keeps`（基于 `31f18c0`），见交接文档第 55 行 | 用户第 56 轮裁定 D0：批准在本地开发和隔离环境实施及验证；测试机迁移随功能部署另行确认 | 启动时执行 `CREATE TABLE IF NOT EXISTS` 和 `CREATE INDEX IF NOT EXISTS`，可重复执行，不修改现有表，不回填 | 旧代码（`31f18c0` 及以前）不读这张表，可以照常运行；回滚期间重新处理相册，受保护照片可能再次被移走。彻底撤销：`DROP TABLE media_user_keeps;`（需批准） | 仅本地测试数据库（vitest 临时库）。测试机未执行 |

以前的结构变更没有单独的记录表；其中 G-3 的变更（`users.sessions_valid_after`、`revoked_sessions`）只在本地分支 `g3-server-sessions`，没有合并（交接文档第 23 行）。
