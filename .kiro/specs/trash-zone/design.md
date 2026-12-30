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

### 第 57 轮补齐

- **历史重复组可见性**（第 58 轮改为脱离分组）：
  - 原因：B 版相册只列出每个重复组的 `default_image_id`，以及 `duplicate_group_id IS NULL` 的照片。
  - 第 57 轮的做法是按保护记录列出。第 58 轮核查发现，取消保护后照片会立刻消失，因此改为：在恢复事务中，被恢复的非默认成员脱离历史重复组（`duplicate_group_id = NULL`，组的 `image_count` 减 1），作为单独照片列出。
  - 取消保护后照片仍然可见；之后再处理，按普通规则判断。
  - 列表查询恢复为 B 版规则。用户通过"更换默认展示图"隐藏的成员（从未被移走）不受影响。
  - 只修改被恢复的这一张照片，不批量修改历史数据。
- **文件状态**：
  - 判断工具是 `helpers/fileStatus.ts`：`exists()` 返回 false 记为 `missing`；`exists()` 抛出异常记为 `unavailable`（暂时）。
  - 处理流程里区分 `read_failed`（文件存在但读取失败）。
  - 只检查受保护照片，不对整本相册逐张查询存储。
  - 不改数据库结构：标记写在已有的 `processing_error` 列中。
- **并发**：
  - 恢复和手动删除都使用 `BEGIN IMMEDIATE`（better-sqlite3 的 `.immediate()`），先取得写锁，再在锁内重新读取状态。
  - 如果使用 DEFERRED 事务，事务开始时读到的快照可能已经过时，写入时会直接报 SQLITE_BUSY（500 错误），不会等待。
  - 跨进程测试见 `routes/userKeepsRace.test.ts`：两个子进程各自用独立连接连到同一个数据库文件，测试用第三个连接持有写锁来安排竞争顺序。

## 需求 2：去重对应关系（第 57 轮实施）

### 数据

`media_trash_links`（`server/src/database.ts`）：每张被自动去重移走的照片一行，字段如下：

- `removed_id`：被移走的照片，主键，外键级联删除；
- `trip_id`；
- `keeper_id`：保留照片，外键，删除时置空；
- `keeper_recorded`：0 或 1；
- `reason`、`stage`、`run_id`、`created_at`。

约束：

- CHECK：不允许自引用；`keeper_recorded = 0` 时 `keeper_id` 必须为空。
- 触发器：被移走照片和保留照片都必须属于 `trip_id` 指定的相册（插入和更新都检查）。

代码在 `services/trashLinks.ts`：`recordTrashLink` 负责写入时校验，校验内容包括自引用、存在性、同相册和循环；`resolveTrashLinks` 负责读取时解析，最多追 20 步，遇到循环报 unresolved。

### 去重路径核查（B 版 `31f18c0` 代码）

| 路径 | 生产流程是否调用 | 保留照片来自 | 是否总能得到 |
| --- | --- | --- | --- |
| 本地去重（`assessDedup` → reducer → `writeDecisions`） | 是 | `groups[].keepIndex`，由 `runDedupStage` 映射为媒体 id | 是 |
| 全局相似（`runGlobalSimilarity` → reducer） | 是 | `ClusterDecision.selectedMediaId` | 为空时记"未知" |
| AI 场景去重第一轮 | 是 | AI 返回的 `sameAs` | AI 没给时记"未知"；指向同一回复里另一张被移走的照片时按原样记录（形成链） |
| AI 场景去重接缝复核 | 是 | 被接受的 `sameAs`（B 规则要求 sameAs 是保留照片） | 是 |
| 幸存照片去重 | 是（精选内部） | `clusterAndResolve` 的 keeper；新增的 `clusterAndResolveWithKeepers` 结论相同 | 是 |
| 精选相似组 | 是 | `bestId` | 是 |
| hybrid `runLayer3` | 否 | `keepIndex` | 是 |
| `qualitySelector.selectBest` | 否 | best | 是 |
| `smartCurationEngine` | 否 | 组内唯一的保留照片 | 组内有多张保留照片时记"未知" |
| `aiFinalDedup` | 否 | 无 | 总是"未知" |
| `aiImageScreener`（ai_screening） | 否 | 有保留列表，但移走原因不区分重复和质量 | 不建立对应关系 |
| 模糊、过曝（本地和精选）、AI 审片、AI 精修 | 是 | — | 质量原因，不建立对应关系 |

为了获取对应关系，没有修改提示词，没有增加 AI 调用，也没有改变任何结论。新增的只是在已有结果上读出保留照片 id。

### 维护

| 事件 | 这张照片自己的对应关系 | 以它为保留照片的其他照片 |
| --- | --- | --- |
| 恢复 | 删除 | 不变，它成为那些照片的最终保留照片 |
| 重新处理时放回相册（reopen） | 删除，由本次处理重新写入 | 不变 |
| 读不到文件、放回待删除区（W5） | 恢复处理前的快照 | 不变 |
| 手动删除时接管了自动结论 | 删除 | 不变 |
| 永久删除（清空，或单张删除） | 删除 | 不变，显示"已被永久删除" |
| 删除相册 | 级联删除 | — |

### 已知限制

- `smartCurationEngine` 是旧路径，未被调用。它在人工保护的照片被改为保留之后才统计"组内唯一保留照片"，所以组内有受保护照片时会记为"未知"。
- 文件状态只对受保护照片和待删除区内的照片检查。S3 存储下，一次待删除区列表最多发出"待删除照片数 + 保留照片数"次 HEAD 请求，每次并发 8 个。

### 第 58 轮核查修正

- **对应关系写入失败**：每张照片的移入和对应关系写入是一个单元（`trashWithRelation`，在外层事务中是一个保存点）。失败时只撤销这一张照片，写错误日志 `[trashLinks] … relation write failed: the trash was undone and the photo stays in the album`，不记为"未知"。
- **链上的停止点**：解析结果增加 `stopAt`，即链在没到达相册时停下的那张照片，并带文件状态。页面提示指名这张照片，不再笼统写"当时保留的照片"。
- **页面文字**：保留照片的文件缺失或无法读取时，提示"相册里没有可用的替代照片"。不在相册中的对应照片，标签显示"当时对应（已不在相册）"，不显示"保留"。
- **打开对比时**：重新读取待删除区列表；照片已离开待删除区时，显示提示并禁用恢复按钮。
