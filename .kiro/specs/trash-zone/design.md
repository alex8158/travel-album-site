# 设计文档：待删除区改进（trash-zone）

完整设计（四项功能）见证据目录 `round55-trash/design.md`，用户在第 56 轮确认（D0–D8）。本文件记录已实施部分的实际做法和与原设计的差异。

## 需求 1：人工恢复保护（已实施，第 56 轮）

### 数据

```sql
CREATE TABLE IF NOT EXISTS media_user_keeps (
  media_id TEXT PRIMARY KEY REFERENCES media_items(id) ON DELETE CASCADE,
  trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  kept_by TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('restore', 'batch_restore', 'manual_protect')),
  prev_reason TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_media_user_keeps_trip ON media_user_keeps(trip_id);
```

- 位置：`server/src/database.ts` 的 `initTables()`，在 tier slideshow 迁移之后。
- `batch_restore` 留给需求 3，`manual_protect` 是预留值（裁定 D4：本轮不提供主动设置）。
- 永久删除（`status = 'deleted'`）保留媒体行，所以保护记录不会因为永久删除被级联删除。但手动删除时已经清除了保护，自动移走又不能作用于受保护照片，因此待删除区和已删除的照片不会带保护记录。

### 代码

- `server/src/services/userKeeps.ts`：`loadUserKeptIds`、`isUserKept`、`addUserKeep`（重复写入保留第一条）、`removeUserKeep`、`overrideUserKeptTrash`、`logUserKeptOverride`；SQL 片段 `NOT_USER_KEPT_SQL`、`IS_USER_KEPT_SQL`。
- 路由（`server/src/routes/trash.ts`）：
  - 恢复：在事务中执行 `UPDATE … WHERE id = ? AND status = 'trashed'`，再调用 `addUserKeep`，响应中增加 `userKept: true`。
  - 手动删除：在事务中逐张改为 `manual` 并调用 `removeUserKeep`。
  - 新增 `DELETE /api/media/:id/keep`，响应 `{ id, userKept: false, wasKept }`。
- `GET /api/my/trips/:id/gallery`（`server/src/routes/my.ts`）：每张图片增加 `userKept`。

### 自动移走位置（B 版 `31f18c0`）

| 编号 | 位置 | 处理逻辑层 | 数据库层 | 生产流程是否调用 |
| --- | --- | --- | --- | --- |
| W1 | `blurDetector.ts` `detectBlurry`、`applyBlurResult` | 保护时只写测量值 | 守卫 | 否（仅测试） |
| W2 | `runTripProcessingPipeline.ts` `applyOverexposureTrash` | 按实际改动计数 | 守卫 | 是 |
| W3 | `runTripProcessingPipeline.ts` `applyBlurTrash` | 保护时只写测量值 | 守卫 | 是 |
| W4 | `resultReducer.ts` `reduce` + `resultWriter.ts` | reducer 清空移走原因 | `status`、`trashed_reason` 用 CASE，其余字段照常写 | 是 |
| W5 | 读不到文件时放回（`runTripProcessingPipeline.ts`） | — | 守卫 | 是 |
| W6 | `hybridDedupEngine.ts` `runLayer3` | 受保护照片不计入 removed | 守卫 | 否（仅测试） |
| W7 | `qualitySelector.ts` `selectBest` | — | 守卫 | 否（仅测试） |
| W8 | `aiImageScreener.ts` `runAiScreening` | 跳过 | 守卫 | 否（导入但未调用） |
| W9 | `aiImageOptimizer.ts` `runAiRefinement` | 忽略移走结论，继续精修 | 守卫 | 是（由 `AI_REFINEMENT_ENABLED` 控制） |
| W10 | `aiReview.ts` | 结论改为保留 | 守卫 | 是 |
| W11 | `sceneDedup.ts` 第一轮和接缝复核 | `overrideUserKeptParts` 在任何后续逻辑之前改为保留 | 守卫 | 是 |
| W12 | `survivorDedup.ts` | 跳过 | 守卫 | 是（精选内部） |
| W13 | `smartCurationEngine.ts` | `overrideUserKeptTrash` | 守卫 | 否 |
| W14 | `highlightService.ts` 相似组 | 跳过 | 守卫 | 是 |
| W15 | `highlightService.ts` 过曝 | 跳过 | 守卫 | 是 |
| W16 | `aiFinalDedup.ts` | `overrideUserKeptTrash` | 守卫 | 否 |

遗漏核查：在 `server/src` 中搜索所有写 `status = 'trashed'` 的语句，以及 `status = ?` 这种参数写法，只找到以上位置，另外还有两个用户操作（手动删除、取消上传）。`globalSimilarity` 只返回结果，不写数据库，由 W4 处理。测试 `userKeeps.test.ts` 的"guard inventory"会扫描源码：新增的自动移走语句如果不带守卫，测试会失败。

### 与原设计（round55 §3.3）的差异

- 原设计：本地去重组和精选相似组里有受保护照片时，"必须选它作保留照片"。
- 实际做法：保护只撤销对受保护照片本身的移走结论，保留照片仍按原规则选择。如果原规则选中的保留照片是另一张，两张都会留下，而不是把原保留照片移走。
- 理由：
  - 用户的优先级是"先避免误删"。
  - 第 56 轮要求"未受保护照片的处理结果与 B 版一致"。
  - 原设计会让一张 B 版保留的照片因为另一张照片被恢复而被新移走。
- 场景去重中，AI 指向受保护照片的 `sameAs` 照常生效，所以受保护照片仍可作为其他照片的保留照片（需求 1.6）。
- 例外是旧数据：`duplicate_groups` 的展示规则是每组只显示 `default_image_id`。生产流程已不再写入 `duplicate_groups`，影响仅限旧数据，本轮未处理。

### 兼容与回滚

- 升级：启动时自动建表，可重复执行，不回填任何记录。
- 回滚到 `31f18c0`：旧代码不读这张表，可以照常启动。但回滚期间重新处理相册时，受保护照片可能再次被移走，所以回滚期间应避免重新处理。保护记录本身保留，再次升级后继续生效。
- 彻底撤销：`DROP TABLE media_user_keeps;`，需用户另行批准。
- 测试机数据库迁移：随功能部署另行确认，本轮未部署。

### 测试

- `server/src/services/userKeeps.test.ts`：迁移、重复迁移、B 数据库升级、B 语句兼容、级联、约束、helper、源码守卫清单，以及 W1–W4、W6。
- `server/src/routes/userKeepsRoutes.test.ts`：恢复（各种原因）、重复和并发恢复、写保护失败回滚、手动删除取消保护和失败保留、批量删除、取消保护、权限矩阵（三种可见性 × 匿名、其他用户、上传者、所有者、管理员）、相册标记。
- `server/src/services/smartCuration/__tests__/userKeepsStages.test.ts`：W8–W16 用模拟模型回复真实运行，每例同时对比 B 结果。
- `server/src/services/pipeline/userKeepsPipeline.test.ts`：整条流程。B 结果；恢复后连续两次重新处理；作为保留照片；同组多张受保护；处理中恢复（数据库守卫）；取消保护和手动删除。
- `server/src/services/qualitySelector.test.ts`：W7。
- `client/src/pages/MyGalleryPage.userKeeps.test.tsx`：标识、取消确认、恢复提示、失败提示、删除前提示。
