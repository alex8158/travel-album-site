# 需求文档：多用户系统

## 文档性质说明

本文档是**事后补写**（as-built）的需求文档。

多用户系统是本项目中唯一没有 spec 记录就已经实现的主要功能。主需求文档 `requirements.md` 第一部分曾把「多用户系统」列为"超出范围 / 后续版本规划"，但代码中实际已经落地。本文档的作用是把既有实现固化成可审查的验收标准，而不是描述一个待建的新功能。

因此：

- 下面每条验收标准描述的都是**当前代码已有的行为**，可以直接用来做回归测试的依据
- 文末「第二部分：已知缺口与不一致」记录的是实现中确实存在的问题，属于现状陈述，不是已批准的变更计划
- 与代码不符之处，以代码为准，并应回头修正本文档

事实来源（已逐一阅读）：

- 后端：`server/src/database.ts`、`server/src/types.ts`、`server/src/middleware/auth.ts`、`server/src/middleware/errorHandler.ts`、`server/src/services/authService.ts`、`server/src/services/userService.ts`、`server/src/routes/auth.ts`、`server/src/routes/admin.ts`、`server/src/routes/users.ts`、`server/src/routes/my.ts`、`server/src/routes/trips.ts`、`server/src/routes/gallery.ts`
- 前端：`client/src/App.tsx`、`client/src/contexts/AuthContext.tsx`、`client/src/components/ProtectedRoute.tsx`、`client/src/pages/LoginPage.tsx`、`client/src/pages/RegisterPage.tsx`、`client/src/pages/UserSpacePage.tsx`、`client/src/pages/AdminPage.tsx`

## 简介

多用户系统为旅行相册提供账户、会话、角色与资源归属能力。核心特征是**邀请/审批制**：任何人都可以提交注册申请，但账户默认处于待审批状态，必须由管理员批准后才能登录。系统内置一个用户名为 `admin` 的默认管理员账户，在数据库初始化时自动创建。

会话采用无状态 JWT。资源归属通过 `trips.user_id` 与 `media_items.user_id` 表达，所有写操作遵循"资源所有者或管理员"规则。未登录访问者可以浏览公开内容。

## 术语表

- **User**：`users` 表中的一条账户记录
- **Role**：账户角色，取值 `admin` 或 `regular`（注意：不是 `user`）
- **Status**：账户状态，取值 `pending`、`active`、`disabled`
- **Default_Admin**：数据库初始化时自动创建的用户名为 `admin` 的管理员账户
- **JWT_Token**：登录成功后签发的无状态令牌，载荷为 `{ userId, role }`
- **Auth_Middleware**：`authMiddleware`，解析令牌但不拒绝无令牌请求（可选登录）
- **Require_Auth**：`requireAuth`，强制要求已认证
- **Require_Admin**：`requireAdmin`，强制要求管理员角色
- **Require_Ownership**：`requireOwnership(getResourceUserId)`，工厂函数，生成"所有者或管理员"校验中间件
- **Owner_Or_Admin_Rule**：判定式 `role === 'admin' || userId === resource.user_id`
- **Personal_Scope**：`/api/my/*` 与 `/api/users/me/*` 前缀，表示当前登录用户自己的资源范围
- **Admin_Scope**：`/api/admin/*` 前缀，仅管理员可访问
- **Error_Envelope**：统一错误响应结构 `{ error: { code, message } }`
- **Orphan_Data_Migration**：`migrateOrphanedData()`，启动时把 `user_id` 为 NULL 的 trips 与 media_items 归属给 Default_Admin
- **Trip_Visibility**：`trips.visibility`，取值 `public` 或 `unlisted`。它是**可发现性（discovery）控制**，不是访问控制 —— 两个取值都允许持有直接链接的访问者访问，区别只在于是否出现在公开列表中。素材层面的访问控制由 `media_items.visibility` 独立负责（见需求 9 AC 4、AC 8），本术语不涉及其含义
- **Public_Trip**：`visibility = 'public'` 的旅行。出现在公开列表，且可通过直接链接访问
- **Unlisted_Trip**：`visibility = 'unlisted'` 的旅行。**不**出现在公开列表，但**仍可**通过直接链接访问。它不是 owner-only 或完全私有状态
- **Derived_Artifact**：由一个或多个 media 生成、且其内容已不可逆地烘入产物的文件。包括 tier slideshow 视频、photo slideshow 视频、merged 视频。判定要点是**不可逆**：产物生成后无法再按单条 source 的可见性过滤其内容。与之相对，`media_items.optimized_path` / `thumbnail_path` / `compiled_path` / `preview_proxy_path` **不是** Derived_Artifact —— 它们是同一 media 自身的不同表示，与 source 共享同一 `media_items` 行，可见性天然一致
- **Artifact_Provenance**：某个 Derived_Artifact 与其全部 source media 之间的持久化映射。`merged_video_sources` 是目前唯一已实现的例子；tier slideshow 没有（见 G-20）

---

# 第一部分：已实现行为

## 需求 1：用户数据模型

**用户故事：** 作为开发者，我需要一个明确的账户数据结构，以便账户状态与角色的判断在各处保持一致。

### 验收标准

1. THE 系统 SHALL 在 `users` 表中存储账户，字段为：`id TEXT PRIMARY KEY`、`username TEXT NOT NULL UNIQUE`、`password_hash TEXT NOT NULL`、`role TEXT NOT NULL DEFAULT 'regular'`、`status TEXT NOT NULL DEFAULT 'pending'`、`created_at TEXT NOT NULL`、`updated_at TEXT NOT NULL`
2. THE 系统 SHALL 限定 Role 取值为 `admin` 或 `regular`
3. THE 系统 SHALL 限定 Status 取值为 `pending`、`active` 或 `disabled`
4. THE 系统 SHALL 通过 `ALTER TABLE trips ADD COLUMN user_id TEXT REFERENCES users(id)` 表达旅行归属
5. THE 系统 SHALL 通过 `ALTER TABLE media_items ADD COLUMN user_id TEXT REFERENCES users(id)` 表达素材归属
6. THE 系统 SHALL 把用户级配置与用量记录关联到账户：`ai_usage_records.user_id`、`ai_budget_configs.user_id`（UNIQUE）、`audio_tracks.user_id`、`slideshow_jobs.user_id`（`ON DELETE CASCADE`）
7. THE 系统 SHALL 用 `audio_tracks.user_id = 'system'` 标识系统内置音频，而非关联到真实账户
8. THE 系统 SHALL 在 `database.ts` 的 `initTables()` 中以 `CREATE TABLE IF NOT EXISTS` 加 try/catch 包裹的 `ALTER TABLE` 方式完成建表与迁移，不使用独立迁移文件

## 需求 2：注册与管理员审批

**用户故事：** 作为站点管理员，我希望新用户注册后不能立即登录，以便我控制谁可以使用这个站点。

### 验收标准

1. THE 系统 SHALL 暴露 `POST /api/auth/register` 为公开接口，请求体为 `{ username, password }`
2. WHEN `username` 缺失、非字符串或去空格后为空字符串时, THE 系统 SHALL 返回 400，错误码 `VALIDATION_ERROR`
3. WHEN `password` 缺失、非字符串或长度小于 6 时, THE 系统 SHALL 返回 400，错误码 `VALIDATION_ERROR`
4. WHEN `username` 已存在时, THE 系统 SHALL 返回 409，错误码 `USERNAME_TAKEN`
5. THE 系统 SHALL 用 bcrypt 哈希密码，salt rounds 为 12
6. THE 系统 SHALL 以 `role = 'regular'`、`status = 'pending'` 写入新账户
7. THE 系统 SHALL 去除 `username` 首尾空格后再存储
8. WHEN 注册成功时, THE 系统 SHALL 返回 201 与 `{ message, user: { id, username, status: 'pending' } }`，且**不签发令牌、不自动登录**
9. THE 系统 SHALL NOT 提供任何"首个注册用户自动成为管理员"的逻辑
10. THE 前端 RegisterPage SHALL 在注册成功后展示"等待管理员审批"的提示界面，而非跳转到已登录状态
11. WHEN `username` 去除首尾空格后不区分大小写等于 `admin` 时, THE 系统 SHALL 返回 409，错误码 `USERNAME_TAKEN`。该名称保留给 Default_Admin：新库在设置初始密码前可以没有管理员（见需求 6 AC 2，2026-11-19 新增，G-4）

## 需求 3：登录与会话签发

**用户故事：** 作为已获批准的用户，我希望用用户名和密码登录并获得可用于后续请求的凭证。

### 验收标准

1. THE 系统 SHALL 暴露 `POST /api/auth/login` 为公开接口，请求体为 `{ username, password }`
2. WHEN 用户名不存在时, THE 系统 SHALL 返回 401，错误码 `INVALID_CREDENTIALS`
3. WHEN 账户 `status = 'pending'` 时, THE 系统 SHALL 返回 403，错误码 `ACCOUNT_PENDING`
4. WHEN 账户 `status = 'disabled'` 时, THE 系统 SHALL 返回 403，错误码 `ACCOUNT_DISABLED`
5. WHEN 密码比对失败时, THE 系统 SHALL 返回 401，错误码 `INVALID_CREDENTIALS`
6. WHEN 登录成功时, THE 系统 SHALL 返回 200 与 `{ token, user: { id, username, role } }`
7. THE 系统 SHALL 签发载荷为 `{ userId, role }` 的 JWT，有效期 7 天（`JWT_EXPIRES_IN = '7d'`）
8. THE 系统 SHALL 按以下优先级解析签名密钥：环境变量 `JWT_SECRET` 优先
9. IF `NODE_ENV = production` 且 `JWT_SECRET` 未设置, THEN THE 系统 SHALL 输出致命错误日志并以 `process.exit(1)` 终止启动
10. IF 非生产环境且 `JWT_SECRET` 未设置, THEN THE 系统 SHALL 读取 `server/data/.jwt-secret`；文件不存在时生成 32 字节随机密钥并以 `0600` 权限持久化
11. WHEN 已签发令牌对应的账户不存在或 Status 不是 `active` 时, THE 系统 SHALL 把该令牌当作未携带处理（受保护接口返回 401）；生效角色 SHALL 取账户当前的 `role`，不取令牌载荷中的 `role`（2026-11-19 修订，G-2，`4098d70`。原文：「THE 系统 SHALL 仅在登录时校验账户 Status；令牌签发后其有效性不再受 Status 变化影响（见缺口 G-2）」）
12. WHEN 登录失败（用户名不存在或密码错误）在 15 分钟内达到以下任一上限时, THE 系统 SHALL 对随后的登录请求返回 429，错误码 `TOO_MANY_ATTEMPTS`，带 `Retry-After`，且不读取账户、不比对密码，直到该窗口结束：同一客户端同一用户名（不区分大小写）5 次、同一客户端 20 次、同一用户名 50 次；登录成功时清除该客户端该用户名的计数（2026-11-19 新增，G-5，`1f2bcb4`）

## 需求 4：会话校验中间件

**用户故事：** 作为开发者，我需要可复用的中间件来区分"公开可读"、"必须登录"和"必须是管理员"三种路由。

### 验收标准

1. THE Auth_Middleware SHALL 从 `Authorization: Bearer <token>` 请求头解析令牌，校验通过后设置 `req.user = { userId, role }`
2. WHEN 请求头缺失或不以 `Bearer ` 开头时, THE Auth_Middleware SHALL 直接放行，`req.user` 保持未设置
3. WHEN 令牌校验失败时, THE Auth_Middleware SHALL 静默放行，`req.user` 保持未设置，不返回错误
4. WHEN `req.user` 未设置时, THE Require_Auth SHALL 返回 401 与 `{ error: { code: 'TOKEN_INVALID', message: '请先登录' } }`
5. WHEN `req.user` 未设置时, THE Require_Admin SHALL 返回 401，错误码 `TOKEN_INVALID`
6. WHEN `req.user.role !== 'admin'` 时, THE Require_Admin SHALL 返回 403 与 `{ error: { code: 'FORBIDDEN', message: '需要管理员权限' } }`
7. THE Require_Ownership SHALL 接收一个 `(req) => string | undefined` 取值函数，在 `role === 'admin'` 或 `userId === resourceUserId` 时放行
8. WHEN Require_Ownership 判定不通过时, THE 系统 SHALL 返回 403 与 `{ error: { code: 'FORBIDDEN', message: '无权操作此资源' } }`
9. THE 系统 SHALL 通过 Express 的 `Request` 类型扩展声明 `user?: { userId: string; role: 'admin' | 'regular' }`

## 需求 5：管理员用户管理

**用户故事：** 作为管理员，我需要审批注册申请并管理已有账户。

### 验收标准

1. THE 系统 SHALL 在 `/api/admin` 路由上统一应用 Auth_Middleware，并对每条路由单独应用 Require_Admin
2. THE 系统 SHALL 暴露 `GET /api/admin/users` 返回全部账户
3. THE 系统 SHALL 暴露 `GET /api/admin/users/pending` 返回 `status = 'pending'` 的账户
4. THE 系统 SHALL 暴露 `PUT /api/admin/users/:id/approve`，把账户 Status 置为 `active`
5. THE 系统 SHALL 暴露 `PUT /api/admin/users/:id/reject`，把账户 Status 置为 `disabled`
6. WHEN 审批或拒绝的目标账户 Status 不是 `pending` 时, THE 系统 SHALL 返回 400，错误码 `INVALID_STATUS`
7. WHEN 目标账户不存在时, THE 系统 SHALL 返回 404，错误码 `NOT_FOUND`
8. THE 系统 SHALL 暴露 `PUT /api/admin/users/:id/promote`，把账户 Role 置为 `admin`
9. THE 系统 SHALL 暴露 `PUT /api/admin/users/:id/password`，请求体 `{ password }`，用于重置任意账户密码（不需要旧密码）
10. THE 系统 SHALL 暴露 `DELETE /api/admin/users/:id`，其行为是把 Status 置为 `disabled`，**不删除数据行**
11. THE 系统 SHALL 暴露 `GET /api/admin/users/:id/trips`，返回指定用户的全部旅行及素材计数
12. THE 系统 SHALL 暴露 `GET /api/admin/storage/status` 与 `POST /api/admin/storage/migrate` 用于存储后端查看与迁移
13. THE 系统 SHALL 在所有涉密码的管理操作中沿用长度不少于 6 的校验规则

## 需求 6：启动期默认数据

**用户故事：** 作为部署者，我需要系统在空数据库上启动后就有一个可登录的管理员账户。

### 验收标准

1. WHEN 数据库中不存在用户名为 `admin` 的账户、且 AC 2 规定的初始密码有效时, THE `createDefaultAdmin()` SHALL 创建该账户，`role = 'admin'`、`status = 'active'`
2. THE 部署者 SHALL 在首次初始化时通过环境变量 `ADMIN_INITIAL_PASSWORD` 提供该实例专用的 Default_Admin 初始密码。THE `createDefaultAdmin()` SHALL 仅在用户名为 `admin` 的账户尚不存在、该值符合密码规则（长度不少于 6）且不同于历史默认值时创建 Default_Admin；WHEN 该值缺失或无效时, THE 系统 SHALL 跳过创建，日志只说明原因、不含密码值。源码中 SHALL NOT 存在可用于创建账户的默认密码。已有账户的密码与角色由原有账号管理流程维护，本条不修改
    > 2026-11-19 修订（G-4，用户批准）。原文：「THE 系统 SHALL 使用源码中的常量 `DEFAULT_ADMIN_PASSWORD`（位于 `server/src/services/userService.ts`）作为 Default_Admin 的初始密码」。
3. WHEN 用户名为 `admin` 的账户已存在时, THE `createDefaultAdmin()` SHALL 直接返回，不做任何修改；若该账户不是管理员角色，SHALL 只输出处理提示日志（2026-11-19 补充，G-4）
4. THE `migrateOrphanedData()` SHALL 把 `trips.user_id IS NULL` 与 `media_items.user_id IS NULL` 的记录归属给 Default_Admin
5. THE `initDefaultData()` SHALL 依次执行 `createDefaultAdmin()` 与 `migrateOrphanedData()`，并由 `getDb()` 在 `initTables()` 之后调用
6. THE 系统 SHALL NOT 强制 Default_Admin 在首次登录时修改密码（见缺口 G-4）

## 需求 7：资源归属与所有权校验

**用户故事：** 作为用户，我希望只有我自己（或管理员）能修改我的旅行和素材。

### 验收标准

1. WHEN 用户创建旅行（`POST /api/trips`）时, THE 系统 SHALL 要求已登录，并把 `trips.user_id` 设为 `req.user.userId`
2. THE 系统 SHALL 把新建旅行的 `visibility` 初始化为 `public`
3. THE 系统 SHALL 对 `PUT /api/trips/:id`、`PUT /api/trips/:id/visibility`、`PUT /api/trips/:id/cover`、`DELETE /api/trips/:id` 应用 Require_Auth 并执行 Owner_Or_Admin_Rule
4. WHEN Owner_Or_Admin_Rule 不通过时, THE 系统 SHALL 返回 403，错误码 `FORBIDDEN`
5. WHEN 目标旅行不存在时, THE 系统 SHALL 返回 404，错误码 `NOT_FOUND`
6. THE 系统 SHALL 在素材与回收站相关路由（`routes/media.ts`、`routes/trash.ts`）中同样执行 Owner_Or_Admin_Rule 并使用 `FORBIDDEN` 错误码
7. THE 系统 SHALL 统一以 `FORBIDDEN` 作为越权访问的错误码（不区分资源类型）
8. （2026-11-03 裁定，G-27）THE 系统 SHALL 只允许媒体所有者（`trips.user_id`）与管理员，对 `active` 媒体调用以下四条媒体处理写操作：`POST /api/media/:mediaId/clips`、`/merge`、`/re-edit`（`routes/clips.ts`）与 `POST /api/media/:mediaId/compile`（`routes/compile.ts`）。
    - 未认证（无令牌或令牌无效）：401 `TOKEN_INVALID`（Require_Auth）。
    - 媒体不存在、`status = 'deleted'` 或关联 trip 行缺失：对所有人（含管理员）返回 404 `NOT_FOUND`，沿用各路由原有文案。
    - 其余媒体（含 trashed）的普通非所有者：403 `FORBIDDEN`（`无权操作此资源`），即本需求 AC 4、AC 7 的写操作契约。需求 9 AC 20、AC 24 的 404 例外**不**适用于这四条路由。
    - 所有者与管理员请求 `trashed` 或其他非 `active` 媒体：404 `NOT_FOUND`。回收站媒体恢复为 `active` 后才可处理。
    - 判定只依据 URL 中的 `:mediaId`，在 Require_Auth 之后立即执行，先于参数校验、片段查询、任务冲突检查、任务创建与任何文件读写。请求体中的片段索引在该媒体自身的片段内解析。
    - 通过判定的请求保留既有业务响应（202、400、404 `NO_SEGMENTS`、409 任务冲突等）。
    - 实现：`server/src/helpers/ownerMediaWrite.ts` 的 `decideOwnerMediaWrite`（纯判定）与 `authorizeOwnerMediaWrite`（复用 `loadMediaFileAccessRow`）。

    > **AC 8 状态（2026-11-03）**：已实施、**未验收**。服务端回归与本地隔离浏览器回归已有证据，见 G-27 条目。

## 需求 8：个人空间接口

**用户故事：** 作为用户，我需要看到自己的全部旅行，包括未公开的内容。

### 验收标准

1. THE 系统 SHALL 在 `/api/users` 路由上统一应用 `authMiddleware` 与 `requireAuth`
2. THE 系统 SHALL 在 `/api/my` 路由上统一应用 `authMiddleware` 与 `requireAuth`
3. THE 系统 SHALL 暴露 `GET /api/users/me/trips` 返回当前用户的全部旅行（不按 visibility 过滤），按 `created_at DESC` 排序，并附带 active 素材计数
4. THE 系统 SHALL 暴露 `GET /api/users/me/trips/:id/gallery` 返回自有旅行的全部素材，**不应用任何可见性过滤**
5. WHEN 请求 `GET /api/users/me/trips/:id/gallery` 的用户既非所有者也非管理员时, THE 系统 SHALL 返回 403，错误码 `FORBIDDEN`
6. THE 系统 SHALL 在 `/api/my` 前缀下暴露 `GET /api/my/trips`、`GET /api/my/trips/:id/gallery`、`GET /api/my/trips/:id/tier-photos`、`GET /api/my/trips/:id/highlight-pool`、`PUT|DELETE /api/my/trips/:id/tier-photos/:photoId`、`POST /api/my/trips/:id/tier-slideshow/regenerate`
7. THE Personal_Scope 接口 SHALL 以 `req.user.userId` 而非请求参数确定数据范围

## 需求 9：公开访问与可见性过滤

**用户故事：** 作为未登录的访问者，我希望能浏览公开的旅行相册。

### 验收标准

1. THE 系统 SHALL 允许未登录访问者调用 `GET /api/trips`，并且 SQL 层固定过滤 `WHERE t.visibility = 'public'`
2. THE 系统 SHALL 对 `GET /api/trips` 应用 Auth_Middleware 但不因未登录而拒绝
3. THE 系统 SHALL 允许未登录访问者调用 `GET /api/trips/:id/gallery`
4. WHEN 请求者不是所有者也不是管理员时, THE 系统 SHALL 对素材查询追加 `AND m.visibility = 'public'`
5. WHEN 请求者是所有者或管理员时, THE 系统 SHALL 不追加素材可见性过滤
6. THE 系统 SHALL 在公开视频查询中额外要求 `compiled_path IS NOT NULL OR media_source = 'merged'`，即公开画廊只呈现剪辑后或合并后的视频（2026-10-29 限定：对非所有者另排除 merged 视频与空串 `compiled_path`，见 AC 18；展示资格不等于可曝光）
7. THE 系统 SHALL 限定 `trips.visibility` 的可写取值为 `public` 与 `unlisted`，非法值返回 400，错误码 `INVALID_VISIBILITY`
8. THE 系统 SHALL 限定 `media_items.visibility` 的可写取值为 `public` 与 `private`
9. THE 系统 SHALL 把 Trip_Visibility 视为可发现性控制而非访问控制：Public_Trip 既可从公开列表发现也可通过直接链接访问；Unlisted_Trip 不可从公开列表发现但可通过直接链接访问。公开列表的过滤由 AC 1 实现
10. WHEN 访问者持有 trip id 或直接链接时, THE 系统 SHALL 允许未认证访问该旅行的公开分享面，且 SHALL NOT 因 `trips.visibility = 'unlisted'` 而拒绝。公开分享面包含 `GET /api/trips/:id` 与 `GET /api/trips/:id/gallery`；后者对匿名与非所有者请求者暴露哪些素材，仍完全由 AC 4 与 AC 6 的既有策略决定，本条不改变之
11. WHEN 旅行的 `visibility` 由 `public` 改为 `unlisted` 时, THE 系统 SHALL 使其从公开列表消失，且 SHALL NOT 使既有直接链接失效

> **AC 9–11 的性质**：这三条是 2026-09-02 对 Trip_Visibility 语义的正式裁定，用于把既有实现固化为可测试契约，**不引入任何行为变更**。此前 `unlisted` 的访问语义在本文档中从未定义，只有 AC 7 约束了可写取值，导致 G-6 被误判为越权缺陷（见第二部分 G-6）。裁定依据是 AC 1、AC 3、AC 4 与 `routes/gallery.ts` 的既有行为：`GET /api/trips/:id/gallery` 一直对任意 trip 返回 trip metadata 并按素材可见性过滤素材，若 `unlisted` 意为完全私有，AC 3 这条 SHALL 将自相矛盾。

12. WHEN 请求者既不是所有者也不是管理员时（即 AC 4 所指的请求者）, THE 系统 SHALL 仅在 Derived_Artifact 的**每一条** source media 均满足 AC 4 曝光条件时才向其曝光该产物：单条 source 为 `private` 即足以使整个产物对该请求者不可曝光。`is_highlight` / `is_highlight_tier` / 产物文件已存在于磁盘，均不构成对本条的 override。所有者与管理员按 AC 5 不受本条限制；本条不改变其既有访问
13. WHEN 某条 source media 的 `visibility` 由 `public` 改为 `private`，或其 `status` 变为 `trashed`，或该 media 被永久删除时, THE 系统 SHALL 使依赖它的既有 Derived_Artifact 不再向 AC 12 所指的请求者曝光。本条规定的是结果，不规定机制：重新生成、删除、标记失效，或在每次请求时按当前状态拒绝，均可满足本条
14. THE 系统 SHALL 使 AC 12 与 AC 13 可被验证地成立：
    - 向 AC 12 所指请求者的曝光判定 SHALL 依据完整、可验证的 Artifact_Provenance 与各 source 的**当前**状态
    - provenance 缺失、不完整、任一 source 已不存在，或删除映射后剩下空 source 集合，SHALL 一律视为**不可曝光**，不得解释为可曝光
    - source 状态变更后，依赖它的既有产物 SHALL 停止任何不再被 AC 12 允许的曝光

    职责划分：**判定**（给定请求与当前状态，产物此刻是否可曝光）由每次请求的 runtime access check 承担；**生命周期处理**（产物在 source 变更后是否重新生成、删除或标记失效）属实现方案，本条不强制。只要上述三项结果成立，单一机制即可满足本条，本条不要求设立两套独立机制。AC 12/13 的可判定性以 Artifact_Provenance 存在为前置条件

> **AC 12–14 的性质**：这三条是 2026-09-10 对 Derived_Artifact 可见性的正式裁定，**与 AC 9–11 不同，它们描述的是目标契约而非既有行为**。当前实现不满足：tier slideshow 没有 Artifact_Provenance，因而 AC 12/13 对它在技术上不可判定（G-20）；`mergeEngine` 把 merged 视频的 `visibility` 硬编码为 `'public'` 且不校验 source 可见性，直接违反 AC 12（G-20 附注）；`mediaServing` 三条路由不执行任何 access control，使 AC 12 在该表面被完全绕过（G-21）。登记这些偏差正是本次裁定的目的：在此之前「派生产物应继承什么」在全仓没有任何 owner，缺陷因此无法被表述为缺陷。本裁定不授权任何实现改动，AC 12–14 的落地需先满足 G-20 的 provenance 前置项。
>
> 本裁定的范围边界：AC 12 约束的是**曝光**，不是生成。生成时是否应排除 private source 属产品决策，未在此裁定。tier slideshow **文件读取**当前依赖 trip-level gate，那是在 provenance 缺失下的粗粒度代理，不是本 AC 的实现，亦不满足本 AC。
>
> AC 12–14 只裁定 **media 维度**。产物读取的 **trip visibility 维度**未在此裁定：本需求 AC 9 把 Trip_Visibility 定为可发现性而非访问控制，但 `highlight-tier` 需求 8 AC 3 的 2026-09-09 更正说明与 design Property 10b 明确把 tier slideshow 文件服务排除在直链放开之外，并写明「pending a separate decision」。因此 provenance 落地后，`unlisted` trip 的 tier slideshow 能否向持直链的匿名或非所有者请求者曝光，仍是一项**独立的待裁定事项**，AC 12–14 不得被引用为其依据。
>
> **2026-09-21 更新**：上述待裁定事项已由 AC 15 裁定。上段保留为裁定前的记录，不改写。

15. WHEN AC 4 所指的请求者请求某 trip 的 tier slideshow 时（无论是通过列表响应中的 URL，还是直接请求文件）, THE 系统 SHALL 对 `public` 与 `unlisted` 两种 Trip_Visibility 适用**同一**判定，仅当以下条件全部成立时才曝光该产物：
    - 该产物具有完整且非空的 Artifact_Provenance
    - 每一条 source media 当前存在、属于该 trip，且满足 AC 12–14
    - 产物文件存在

    任一条件不成立时，列表响应 SHALL NOT 包含该产物的 URL，直接文件请求 SHALL 返回 404。列表与文件请求**各自独立**执行上述判定：文件请求 SHALL NOT 以「该 URL 曾由列表返回」作为放行依据。`unlisted` trip 的产物可经直链取得，但其 URL SHALL NOT 出现在任何公开发现面（AC 1、AC 9）。匿名请求者与已登录的普通非所有者适用同一规则；所有者与管理员按 AC 5 保持既有权限。本条只对 AC 7 允许的两个 Trip_Visibility 取值授予曝光 —— `trips.visibility` 不存在 `private` 取值；若数据中出现 AC 7 以外的取值（数据库无 CHECK 约束，见 G-13），本条不授予任何曝光

> **AC 15 的性质**：2026-09-21 对 tier slideshow 读取的 trip visibility 维度所作的正式裁定，与 AC 12–14 同属**目标契约**，当前实现不满足。不满足的方向因 trip 而异：
>
> - **unlisted trip**：现状**比目标更严**。非所有者拿到的 `slideshowUrls` 恒为 `{}`，两条文件路由恒为 404。这是 provenance 缺失期间的**过渡 gate**，不是本条的最终行为。在 G-20 的 provenance 落地并通过本条判定之前，SHALL NOT 移除该 gate。
> - **public trip**：现状**比目标更宽**。文件只经 trip-level gate 即可曝光，未做任何 provenance 判定（G-20 的 stale exposure 路径即出于此）。
>
> 本条不授权任何实现改动。
>
> **2026-10-06 状态更新（C1）**：上面两条描述的是 C1 之前的现状，保留不改。C1 之后，对 AC 4 请求者，public 与 unlisted 两种 trip 都处于**同一个 fail-closed 过渡状态**：`GET /api/trips/:id/tier-photos` 返回 `slideshowUrls: {}`，`/api/trips/:id/tier-slideshow/:category/:filename` 与 legacy `/api/trips/:id/tier-slideshow/:filename` 都返回 404。所有者与管理员不变（AC 5），客户端改为携带 Authorization 取回文件字节后播放。这个状态比本条更严，仍不是本条的实现：G-20 的 provenance 落地并通过本条判定之前，SHALL NOT 放开。
>
> 这一过渡状态**只覆盖 `/api` 路由**。同一批文件仍可经 `/uploads` 静态路由按路径匿名读取（G-22），因此不得据此声称 tier slideshow 文件已对 AC 4 请求者不可读。
>
> **2026-10-06 更新（G-22）**：应用层的 `/uploads` 现已对所有人拒绝 `tier-slideshow/` 路径，上段所说的按路径读取在应用层已关闭。线上部署配置未核实，G-20 仍未完成。
>
> **2026-10-09 更新（C2）**：本条已在代码中实现，**尚未验收**。
> - 实现：`tierSlideshowAccess.ts`，接入 `highlights.ts` 与 `my.ts`。上述 C1 过渡状态被本条规则取代。
> - 对 AC 4 请求者，public 与 unlisted 同一判定：
>   - 列表只给通过判定的 published 行；
>   - 直接文件请求按所请求那一行自己的 provenance 判定，superseded 也一样；
>   - 判定内容：manifest 完整、非空且摘要一致；每条 source 当前存在、属于该 trip、public 且 active；文件完整 sha256 与登记值一致，并从已校验的同一个 fd 输出。
>   - legacy `all` 与未登记的历史文件不给。
> - owner/admin：已登记分类只读 published 行，不回退；未登记分类保持原有选择，只排除 `tsa_*`。
> - 回滚边界：只回退读取代码时，落回 C1 的 `{}` / 404。
> - 关闭 G-20 之前还缺两项：CI 上真实 ffmpeg 测试实际通过（尚未 push，没有 CI 结果），以及浏览器实测（未进行）。
>
> **2026-10-28 更新（C2 验收）**：上段所列两项均已有通过证据，本条 C2 实现**已验收**。
> - CI：run https://github.com/alex8158/travel-album-site/actions/runs/38045557514 ，SHA `c17be30`，3 个 server job 与 client 检查全部 success，真实 ffmpeg 用例 2/2 实际执行并通过。
> - 浏览器：在 `c17be30` 的隔离环境中用 headless Chrome 156 实测，54 行全部 PASS（public 与 unlisted；owner、admin、普通 non-owner、匿名的播放与 seek；源照片转 private、进入 trash、永久删除后对原视频 URL 与页面重新获取 URL 的拒绝；禁用缓存，无旧版本回退）。记录见 `acceptance/c2-browser-acceptance.md`。
> - 验收范围只限本条 tier slideshow 读取规则。G-22 的部署配置、G-21、merged 视频可见性、孤儿文件清理与性能遗留项不在范围内，状态不变。

### 媒体文件入口（AC 16–23，2026-10-29 裁定，G-21）

以下八条约束 `GET`/`HEAD` `/api/media/:id/thumbnail`、`/api/media/:id/original`（含 `?original=true`）、`/api/media/:id/raw`，覆盖本地存储与 S3 两个分支，以及 Range 与条件请求。**AC 4 所指的请求者**下文简称「非所有者」，匿名与已登录普通用户适用同一规则。「所有者」指 `trips.user_id` 对应的账户，与 `routes/gallery.ts`、`routes/uploadsAccess.ts` 口径一致。

依据分两类：
- **已有条款**：AC 4、AC 5（曝光主规则）；AC 6（视频展示资格）；AC 7、AC 8（取值）；AC 12、AC 14（Derived_Artifact 须证明全部来源可曝光，provenance 不完整即不可曝光）。
- **本轮新增裁定**：AC 16–23 本身。它们只覆盖上述三条文件入口，不得被引用为其他路由的依据。

| 裁定 | AC | 内容 |
| --- | --- | --- |
| N1 | 16 | 入口范围与逐请求判定 |
| N2 | 17 | 媒体状态 |
| N3 | 18 | 原始入口、视频资格与 merged |
| N4 | 19 | trip 条件 |
| N5 | 20 | 拒绝响应 |
| N6 | 21 | 缓存 |
| N7 | 22 | 授权先于副作用 |
| N8 | 23 | S3 分支 |

16. THE 系统 SHALL 把上述三条文件入口视为曝光面，对每次请求按 AC 4、AC 5、AC 6、AC 12–14 与 AC 17–19 **独立**判定，SHALL NOT 以「该 id 曾由列表响应返回」作为放行依据。owner/admin 身份只来自 Auth_Middleware 解析的 `Authorization: Bearer`；令牌缺失或无效按匿名处理
17. THE 系统 SHALL 按 `media_items.status` 判定：`deleted`（已永久删除）及 `active`/`trashed` 以外的任何取值，对**所有人**（含 admin）返回 404；所有者与管理员可访问 `active` 与 `trashed`（包括回收站缩略图）；非所有者只可访问 `active` 且 `visibility = 'public'` 的媒体。本条只约束文件入口，rejected / trashed / 永久删除 / 不进精选输出 四个概念的其他语义不变
18. THE 系统 SHALL 对非所有者执行：
    - `/raw` 与 `/original?original=true`（查询值恰为 `'true'` 时先归类为原始入口，再判定）一律 404，对 public 媒体亦然；
    - 普通视频须 `compiled_path` 非空且非空串，且 `processing_status` 不为 `uploading`/`cancelled`（NULL 与历史默认值 `none` 视为通过）；还须 compiled **文件实际存在**；只返回 compiled 文件，SHALL NOT 回退到 preview proxy 或原始上传；任一条件不满足时 `/original` 与 `/thumbnail` 均 404；
    - merged 视频（`media_source = 'merged'`）一律 404，列表侧 `GET /api/trips/:id/gallery` 亦不返回。依据 AC 12、AC 14：`merged_video_sources` 目前无法证明来源集合完整（见 G-20 附注 2026-10-29），只能 fail-closed。这是**降级策略**，不代表已实现来源校验；
    - 图片保持既有展示文件选择（optimized 存在则用之，否则原图）。这**不是**原图或 EXIF/GPS 隔离；本条不做元数据清理。

    所有者与管理员的文件选择保持不变（含 proxy 与原图回退、`?original=true`）
19. THE 系统 SHALL 要求关联 trip 行存在：trip 行缺失时对**所有人**（含 admin）返回 404。trip 存在但 `visibility` 不属于 AC 7 的两个取值（含空串；数据库无 CHECK 约束，见 G-13）时，非所有者 404，所有者与管理员按 AC 17 判定。`public` 与 `unlisted` 对非所有者待遇完全相同
    > 与术语 Trip_Visibility 的关系：Trip_Visibility 仍只控制可发现性，两个合法取值之间不产生任何访问差别。本条是有效性检查：trip 缺失或取值不合法时 fail-closed，不是按取值区分访问权限。
20. THE 系统 SHALL 对「媒体不存在」与「被拒绝」返回同一响应：HTTP 404，body `{ error: { code: 'NOT_FOUND', message: '媒体文件不存在' } }`，不使用 401/403，以免响应区分媒体是否存在。这是需求 7 AC 7 在这三条文件入口上的例外；其他业务 API 的 403 `FORBIDDEN` 不变。获准访问后文件缺失可返回 404 `FILE_NOT_FOUND`（只有获准者能看到）
21. THE 系统 SHALL 在这三条入口的**所有**响应（200、206、302、304、404、500）上设置 `Cache-Control: private, no-store`，并以合并方式追加 `Vary: Authorization`，SHALL NOT 覆盖已有 Vary 值。条件请求 SHALL 先完成 AC 16–19 的判定，之后才可能得到 304
    > 新响应头不能清除此前以 `public, max-age=86400`（缩略图）/ `public, max-age=3600`（本地 original）下发、已被浏览器或共享缓存保存的副本；应用层通过不等于线上历史缓存已清除。
22. THE 系统 SHALL 在完成判定之后才执行任何存储检查、下载、缩略图生成、`UPDATE media_items`、签名、302、206 或 304。被拒请求 SHALL NOT 触发这些操作。获准访问的非所有者请求可保留按需生成缩略图
23. WHEN `STORAGE_TYPE = 's3'` 时, THE 系统 SHALL 先完成判定再签名与 302；非所有者视频先确认 compiled 文件存在再签名。签名有效期保持 `expiresIn: 3600`（`storage/s3Provider.ts`），未签名 `ResponseCacheControl`
    > 3600 秒是**已签发 URL 可用于发起请求的期限**，不是内容撤销上限：对象响应的缓存行为取决于对象元数据与中间缓存（未核实），已下载的副本可能保留更久。线上 bucket ACL、CDN、nginx 与实际存储模式未核实，G-22 部署部分继续开放。COS/OSS 模式不走 302，经 `downloadToTemp` 由服务端中转，同受 AC 16–22 约束。

24. （2026-11-03 裁定，G-24）THE 系统 SHALL 仅允许媒体所有者与管理员访问 `GET /api/media/:mediaId/download-compiled`（`routes/clips.ts`）与 `GET /api/media/:mediaId/compile/download`（`routes/compile.ts`）。这两条是下载入口，不是曝光面：`public`、`unlisted` 或 `merged` 都不向普通非所有者开放。
    - 未认证（无令牌或令牌无效）：401 `TOKEN_INVALID`，沿用 Require_Auth。
    - 已登录的非所有者：与「媒体不存在」相同的 404，body 逐字节一致：`{ error: { code: 'NOT_FOUND', message: '媒体文件不存在' } }`。这是需求 7 AC 7（越权返回 403 `FORBIDDEN`）在这两条路由上的例外，由本条授权。
    - 判定沿用 AC 17、AC 19 的共同拒绝：媒体不存在、`deleted` 及 `active`/`trashed` 以外的状态、trip 行缺失，对所有人（含 admin）一律 404。所有者与管理员可下载 `active` 与 `trashed`。
    - 判定先于 `downloadToTemp` 与任何文件读取。`NO_COMPILED`（download-compiled）与 `NOT_COMPILED`（compile/download）只在通过判定后返回。
    - 所有响应分支（含 Require_Auth 提前返回的 401）设 `Cache-Control: private, no-store`，并以合并方式追加 `Vary: Authorization`。
    - 获准访问后的文件名、`Content-Disposition`、Range（206）与错误契约不变。
    - 实现：`server/src/helpers/ownerFileDownload.ts` 复用 `loadMediaFileAccessRow` + `decideMediaFileAccess(..., 'original-file')`，并在路由边界再要求 `asOwnerOrAdmin`。

> **AC 24 状态（2026-11-03）**：已实施，服务端回归与本地存储模式浏览器验收已有证据（见 G-24 条目），**未验收**。S3 PENDING，线上未部署。（2026-11-14：隔离 S3 验收通过，见 G-24 条目；线上仍未部署。）

> **AC 16–23 状态（2026-10-29）**：已实施、**未验收**。实现：`server/src/helpers/mediaFileAccess.ts`（只读加载 `loadMediaFileAccessRow` + 纯判定 `decideMediaFileAccess` + 入口归类 `classifyMediaFileEntry`）、`server/src/routes/mediaServing.ts`、`server/src/routes/gallery.ts`（非所有者 merged 列表联动）；客户端以 `AuthorizedImage` / `VideoPlayer authorized` 携带 Bearer。浏览器验收、线上部署复核均未进行。

## 需求 10：密码与账户自服务

**用户故事：** 作为用户，我希望能修改自己的密码，也能注销账户。

### 验收标准

1. THE 系统 SHALL 暴露 `PUT /api/auth/password`（需登录），请求体 `{ oldPassword, newPassword }`
2. WHEN `newPassword` 长度小于 6 时, THE 系统 SHALL 返回 400，错误码 `VALIDATION_ERROR`
3. WHEN `oldPassword` 与现有哈希不匹配时, THE 系统 SHALL 返回 400，错误码 `WRONG_PASSWORD`
4. WHEN 修改成功时, THE 系统 SHALL 更新 `password_hash` 与 `updated_at`
5. THE 系统 SHALL 暴露 `DELETE /api/auth/account`（需登录），其行为是调用 `disableUser()` 把自身 Status 置为 `disabled`
6. THE 系统 SHALL NOT 在账户注销时删除该用户的账户行、旅行或素材
7. THE 系统 SHALL NOT 提供任何基于邮箱的密码找回途径；忘记密码只能由管理员通过 `PUT /api/admin/users/:id/password` 重置

## 需求 11：前端登录态与路由保护

**用户故事：** 作为用户，我希望刷新页面后仍保持登录，并且未登录时访问受限页面会被引导到登录页。

### 验收标准

1. THE AuthContext SHALL 把令牌存入 `localStorage` 的 `auth_token` 键，用户名存入 `auth_username` 键
2. THE AuthContext SHALL 在客户端用 `atob` 解码 JWT 载荷以取得 `userId` 与 `role`，**不校验签名**
3. WHEN 解码失败或 `payload.exp * 1000 < Date.now()` 时, THE AuthContext SHALL 清除 localStorage 中的凭证并置为未登录
4. THE AuthContext SHALL 导出 `authFetch()`，自动附加 `Authorization: Bearer <token>` 请求头
5. THE AuthContext 的 `logout()` SHALL 仅清除 localStorage 与内存状态，不调用任何后端接口
6. WHEN 用户未登录时, THE ProtectedRoute SHALL 重定向到 `/login`
7. WHEN `requireAdmin` 为真且 `user.role !== 'admin'` 时, THE ProtectedRoute SHALL 重定向到 `/`
8. THE App SHALL 用 ProtectedRoute 包裹 `/upload`、`/my`、`/my/trips/:id`，并用 `ProtectedRoute requireAdmin` 包裹 `/admin`、`/admin/users/:userId/trips`
9. THE App SHALL 保持 `/`、`/trips/:id`、`/login`、`/register` 为公开路由
10. THE 前端角色判断 SHALL 仅用于界面呈现；真正的权限边界由后端 Require_Admin 保证
11. THE LoginPage SHALL 支持 `?returnTo=` 参数；当 `returnTo` 形如 `/trips/:id` 且当前用户是该旅行的所有者或管理员时，SHALL 改为跳转 `/my/trips/:id`

## 需求 12：统一错误响应约定

**用户故事：** 作为前端开发者，我需要一致的错误结构以便统一处理。

### 验收标准

1. THE 系统 SHALL 以 `{ error: { code, message } }` 作为所有错误响应的结构
2. THE 系统 SHALL 通过 `AppError(status, code, message)` 与 `globalErrorHandler` 产出该结构
3. WHEN 抛出未预期的异常时, THE 系统 SHALL 返回 500 与错误码 `INTERNAL_SERVER_ERROR`
4. THE 系统 SHALL 使用以下认证与权限相关错误码：`VALIDATION_ERROR`、`USERNAME_TAKEN`、`INVALID_CREDENTIALS`、`ACCOUNT_PENDING`、`ACCOUNT_DISABLED`、`TOKEN_INVALID`、`FORBIDDEN`、`NOT_FOUND`、`INVALID_STATUS`、`WRONG_PASSWORD`

## 需求 13：现有测试覆盖

**用户故事：** 作为维护者，我需要知道这套系统目前哪些行为已被测试固定。

### 验收标准

1. THE 系统 SHALL 在 `server/src/routes/auth.test.ts` 覆盖登录、注册、改密码、注销账户
2. THE 系统 SHALL 在 `server/src/middleware/auth.test.ts` 覆盖 `authMiddleware`、`requireAuth`、`requireAdmin`、`requireOwnership`
3. THE 系统 SHALL 在 `server/src/services/userService.test.ts` 覆盖 register、approveUser、rejectUser、changePassword、resetPassword、disableUser、promoteToAdmin、listUsers、listPendingUsers、getUserById
4. THE 系统 SHALL 在 `server/src/routes/users.test.ts` 覆盖 `GET /api/users/me/trips`、`GET /api/users/me/trips/:id/gallery`、`GET /api/admin/users/:id/trips`
5. THE 系统 SHALL 在 `routes/trips.test.ts`、`media.test.ts`、`trash.test.ts`、`gallery.test.ts` 中附带覆盖越权 403 行为
6. THE 客户端 SHALL 目前**没有**针对 AuthContext 与 ProtectedRoute 的专门测试
7. THE 系统 SHALL 在 `routes/trips.test.ts` 与 `routes/gallery.test.ts` 中覆盖需求 9 AC 9–11 的 Trip_Visibility 契约：Unlisted_Trip 对匿名访问者仍可经直接 id 读取元数据与画廊、公开列表不含 Unlisted_Trip、`public → unlisted` 切换后直链仍有效、且 Unlisted_Trip 的素材暴露仍只由素材可见性策略决定
8. THE 系统 SHALL 在 `helpers/mediaFileAccess.test.ts`（纯判定）、`routes/mediaServing.test.ts`（本地分支：身份 × 状态矩阵、同一 URL 状态变化后 GET/HEAD/Range/条件请求重新拒绝、被拒请求无生成/UPDATE/存储调用）、`routes/mediaServing.s3.test.ts`（mock provider：授权先于 exists/签名/302）与 `routes/gallery.test.ts`（非所有者 merged 隐藏）中覆盖需求 9 AC 16–23。S3 测试只证明路由顺序，不证明真实 S3、CORS 或缓存行为

---

# 第二部分：已知缺口与不一致

以下条目是阅读代码时确认的现状问题，**不是**已批准的变更计划。修改任何一条都涉及认证、权限或数据库行为，属于高风险改动，需要单独立项并获得批准。

## 安全相关

**G-1 客户端不校验令牌签名**
`AuthContext.decodeJwtPayload()` 用 `atob` 解码载荷并信任其中的 `role`。这只影响界面呈现，后端 `requireAdmin` 仍是真实边界，但意味着本地伪造令牌可以让前端显示管理员入口。

**G-2 令牌无法撤销，Status 变更不即时生效**
JWT 有效期 7 天，没有刷新机制、黑名单或版本号。账户被 `disabled`、被 `reject`、或用户主动注销后，已签发的令牌在到期前仍然可用，因为 Status 只在登录时检查。
**2026-11-19 状态更新：Status 部分已实施、本地已验证（`4098d70`）。** 上文保留为登记时的记录。认证中间件每次请求读取账户：账户不存在或非 `active` 时令牌失效，角色取账户当前值（需求 3 AC 11）。证据：`travel-album-acceptance/g21/20261102T023422Z/round40-continuous/g2/`。仍未解决：账户保持 `active` 时无法单独作废某个已泄露的令牌（改密不使旧令牌失效），这需要令牌版本等会话机制变更，归入 G-3。

**G-3 没有服务端登出接口**
`logout()` 只清 localStorage。同一令牌若已被复制到别处仍然有效。

**G-4 默认管理员密码硬编码在源码中且不强制修改**
`DEFAULT_ADMIN_PASSWORD` 是 `server/src/services/userService.ts` 里的字符串常量，会进入版本库与构建产物；首次登录后也没有强制改密流程。
**2026-11-19 状态更新：已实施、本地已验证（提交 `00ba90c`）。** 上文保留为登记时的记录。内置密码已移除，初始密码改由 `ADMIN_INITIAL_PASSWORD` 提供（需求 6 AC 1–3），`admin` 名称在注册时保留（需求 2 AC 11）。证据：`travel-album-acceptance/g21/20261102T023422Z/round37-g4-admin-credential/`、`round38-g4-commit/`。正式开放前仍须确认目标实例已使用专属管理员凭据；沿用历史默认密码的旧库须先改密（README「首次管理员」）。首次登录强制改密仍未实现（需求 6 AC 6 不变）。

**G-5 登录无速率限制与失败锁定**
`POST /api/auth/login` 没有任何节流、验证码或连续失败锁定，可被暴力枚举。
**2026-11-19 状态更新：已实施、本地已验证（`1f2bcb4`）。** 上文保留为登记时的记录。登录失败按 15 分钟窗口计数（同一客户端同一用户名 5 次、同一客户端 20 次、同一用户名 50 次），超限返回 429 `TOO_MANY_ATTEMPTS` 并带 `Retry-After`（需求 3 AC 12）。计数在单个服务进程内存中，重启清零，多进程部署时各进程分别计数。证据：`travel-album-acceptance/g21/20261102T023422Z/round40-continuous/g5/`。

**G-6 `GET /api/trips/:id` 完全没有鉴权 —— 已裁定：非缺陷（ADJUDICATED / NOT A DEFECT，2026-09-02）**

**原观察（保留原文）**：该路由既未挂载 `authMiddleware` 也不检查 `visibility`，任何人凭 id 就能读取任意旅行的元数据（含 `unlisted`）。

**为何此前看起来像风险**：本文档当时没有任何条款定义 `unlisted` 的访问语义（AC 7 只约束可写取值），而前端可见性开关的文案是「公开 / **不公开**」（`client/src/pages/UploadPage.tsx`），容易读成"仅自己可访问"。在这个空缺下，「匿名可读 unlisted 元数据」被记为越权读取，并列入 P0。

**本次裁定**：`unlisted` 的正式语义是 **link-accessible** —— 不可从公开列表发现，但持有直接链接者可访问。据此，匿名读取 Unlisted_Trip 的元数据是**预期设计**，不是越权。裁定已固化为需求 9 AC 9–11 与术语表的 Trip_Visibility / Public_Trip / Unlisted_Trip 条目。

**决定性依据**：`GET /api/trips/:id/gallery`（需求 9 AC 3 明文 SHALL 允许未登录调用）在 `routes/gallery.ts` 中对 trip visibility 零门槛，一直向匿名调用者返回与 `GET /api/trips/:id` **完全相同**的 `rowToTrip()` 字段集。因此单独给 `GET /api/trips/:id` 加鉴权既无法消除所谓泄露，又会与 AC 3 冲突；而"完全私有"解读会使 AC 3 自相矛盾。

**当前状态**：无需修改生产代码。`GET /api/trips/:id` 与 `GET /api/trips/:id/gallery` 均**不应**因 `visibility = 'unlisted'` 拒绝匿名访问。已补契约测试防止未来误把 `unlisted` 当作私有（见需求 13 AC 7）。

**衍生的独立事项**：本次审计中发现匿名响应包含 `userId`，超出 `GET /api/trips` 的 `TripSummary` 契约字段集。这与 `unlisted` 是否允许匿名访问是两个不同问题，单独登记为 G-18，未在本次处理。

**G-7 `/settings` 前端路由未受保护**
`App.tsx` 中 `/settings` 没有包在 ProtectedRoute 里，未登录也能进入 SettingsPage。
**2026-11-19 状态更新：已修复、本地已验证（`4ec9982`）。** 未登录访问 `/settings` 跳转到 `/login`。另记：SettingsPage 用不带令牌的 `axios` 调用 `PUT /api/trips/:id/visibility`，该接口要求登录，因此页面上的可见性开关对所有者也会失败（代码推断，未实测）；`SettingsPage.tsx` 属于保留的工作区改动，未修改，见交接待决清单。

**G-8 无管理操作审计日志**
审批、拒绝、提权、重置密码、禁用账户都没有留痕记录。

**G-19 精选/精华照片端点缺失 media-level visibility 过滤（安全缺陷，2026-09-04 已修复）**

`GET /api/trips/:id/highlight-photos` 与 `GET /api/trips/:id/tier-photos` 当时的 SQL 仅过滤 highlight/tier membership 与 `mi.status='active'`，未按调用者身份执行 `media_items.visibility` 曝光策略。

因此，当可匿名访问的 trip 中存在 `visibility='private'` 且同时属于 highlight/tier 的 media 时，匿名或非所有者调用者可从上述列表响应取得其 media id 及 mediaServing URL；而 mediaServing 不执行独立 visibility 鉴权，形成 private media 的实际暴露链。

highlight/tier membership 不构成 visibility override。修复复用 `routes/gallery.ts` 已有的 owner/admin + `mi.visibility='public'` media-level policy，未创建第二套曝光规则 —— 见 `routes/highlights.ts` 的 `queryTierPhotos()` 与 highlight-photos 查询，回归测试见 `routes/highlights.test.ts`。owner/admin 的既有完整访问不变。

本条只涉及**照片列表的 media 级曝光**。这两个端点的 trip-level gate 未在此修复中改动（后于 2026-09-09 按需求 9 AC 9–11 放开为直链可访问，见 `highlight-tier` design Property 10a/10b），tier slideshow 文件服务的 gate 亦未改动。

上文提到的「mediaServing 不执行独立 visibility 鉴权」在本条中仅作为暴露链的一环被描述，其自身从未单独登记。现已独立登记为 **G-21**：G-19 关闭的是列表层的 id 泄露，G-21 才是文件层可被直取的通道，二者需分别处置。

**G-20 Derived_Artifact 缺少 Artifact_Provenance，AC 12/13 不可判定（待批准 schema 前置项，2026-09-10 登记）**

tier slideshow 视频由 `highlightTierSelector.triggerTierSlideshow()` 自动生成，或由 `POST /api/my/trips/:id/tier-slideshow/regenerate` 手动生成，落盘到 `uploads/{tripId}/tier-slideshow/{category}/`。两条路径都**不持久化参与生成的 media id 集合**：不写 `slideshow_jobs`（该表属 photo-slideshow-video 功能），也没有任何 sidecar / manifest。产物的唯一记录就是磁盘上的 mp4，`getTierSlideshowUrls()` 靠 `fs.readdirSync` 扫目录发现它。

因此需求 9 AC 12 与 AC 13 对 tier slideshow **在技术上不可判定**：给定一个 mp4，无法查出它由哪些 media 生成，也无法查出生成时各 source 的 visibility。两条生成查询本身也不含 visibility 过滤（`getTierCandidates()` 只过滤 `is_highlight = 1 AND status = 'active' AND category IN (...)`；regenerate 的查询只过滤 `is_highlight_tier = 1 AND status = 'active'`），所以 private media 本来就可能被烘入产物。

可证明的后果（AC 13 违反，纯代码路径可推，无需实跑）：public trip 生成含照片 X 的 tier 视频后，owner 调 `PUT /api/media/X/visibility` 置为 private —— `routes/trash.ts` 只执行 `UPDATE media_items SET visibility = ?`，随后即返回；批量路径 `routes/media.ts` 同理。全仓针对 `tier-slideshow` 目录的删除或失效逻辑命中为 0，`helpers/deleteMediaItem.ts` 亦不涉及该目录。此后匿名请求 `GET /api/trips/:id/tier-photos` 已不再返回 X 的 media id（G-19 生效），但 `slideshowUrls` 仍返回，且 tier slideshow 文件路由因 trip 仍为 `public` 而放行，**X 的画面照常播放**。

2026-10-06（C1）：上段在 `/api` 上的那两步已关闭。AC 4 请求者在任何 trip 上都拿不到 `slideshowUrls`，两条 `/api` 文件路由都返回 404。但文件本身仍在磁盘上，且可经 `/uploads` 静态路由按路径匿名读取（G-22），所以这条 stale exposure 路径**尚未完全关闭**。本条仍未完成。

2026-10-06（G-22）：`/uploads` 在应用层已对所有人拒绝 tier slideshow 路径，上段所说的按路径读取在应用层已关闭（部署配置未核实）。provenance 仍不存在，AC 12/13 仍不可判定，本条仍未完成。

2026-10-09（C2）：provenance 已实现，状态为**已实现、未验收**，本条仍未关闭。
- 封存表 `tier_slideshow_artifacts`：manifest 有序且不可变；只允许 published→superseded；`rel_path` 绑定 manifest 摘要。
- 防护 trigger：
  - artifact 表的写入防护；
  - 收窄的 trips 防护；
  - `media_items` 的 source 身份防护：被 manifest 引用的 id 不能被同 id REPLACE、删除后重插或改 id 复用。
  - 这些都不依赖 `recursive_triggers`。
- 发布协议：生成器输出先复制成独立 inode 的发布候选，再 no-clobber link，重新校验 hash 后在事务中登记。
- 读取判定：见需求 9 AC 15 的 2026-10-09 更新。
- 上段的 stale exposure 路径在代码层面已关闭：source 转 private、trashed、删除后，下一次请求即不可曝光，不依赖失效处理。
- 关闭前还缺两项：CI 上真实 ffmpeg 测试实际通过（尚未 push），以及浏览器实测（未进行）。

2026-10-28（C2 验收）：上段所缺两项均已有通过证据，本条（tier slideshow 部分）**已关闭、已验收**。CI run https://github.com/alex8158/travel-album-site/actions/runs/38045557514 在 `c17be30` 全部 success；浏览器实测 54 行全部 PASS，见 `acceptance/c2-browser-acceptance.md`。下方「已知遗留」与 merged 视频附注不随本条关闭，仍然开放。

已知遗留：
- 失败尝试的 staging 内容与孤儿文件会累积，清理未获批准；
- `media_items` 身份防护的开销随 artifact 行数线性增长，1 000 行时每次插入约多 1.2 ms；
- 读取每次做全量 hash，约 0.45 ms/MB。

附注（同一规则下的第二处违反）：`services/mergeEngine.ts` 的 `merge()` 在 INSERT 时把 merged 视频的 `visibility` 写成硬编码字面量 `'public'`，而 `validateSources()` 只校验 `status = 'active'` 与 `compiled_path IS NOT NULL`，不校验 source 的 visibility。合并若干 private 视频，产物为 public，直接违反 AC 12。但 merged 视频**有** provenance（`merged_video_sources`），所以它缺的是继承逻辑，而非可判定性 —— 与 tier slideshow 的缺口性质不同，修复成本也低得多。

附注更正（2026-10-29，G-21 调查）：上段「merged 缺的是继承逻辑，而非可判定性」不成立。`merged_video_sources` **无法证明来源集合完整**：
- `mergeEngine.ts` 先 INSERT merged 行（`active`、`public`），再逐条 INSERT 来源，两者不在同一事务；中途失败会留下前缀截断的来源集合，`sort_order` 仍连续。
- 一条现实路径：来源在合并开始时校验，ffmpeg 拼接期间某来源被永久删除，开启外键检查（`database.ts`）后，该来源的 INSERT 失败，merged 行已留在库中。
- 没有记录「应有来源数」或摘要，尾部截断无法发现。
- `validateSources()` 与 `routes/merge.ts` 都不排除 `media_source = 'merged'` 作来源，嵌套合并可能存在；来源可来自同一所有者的其他 trip。

因此 AC 14 第 2 点适用：merged 对非所有者不可曝光。G-21 据此在文件入口与公开画廊列表对非所有者 fail-closed（需求 9 AC 18）。这是降级策略：来源完整性记录（需 schema 变更，高风险）、可见性继承、历史回填与重新生成均未做，本附注仍开放。

裁定前置项：AC 12/13 的落地需要先为 tier slideshow 建立 Artifact_Provenance（可照 `merged_video_sources` 的形状）。这属 schema 变更，风险等级为高，**需显式批准后另行立项**。在此之前 tier slideshow 文件路由保留现有 trip-level gate 作为粗粒度代理 —— 它不满足 AC 12，仅用于避免在无 provenance 的情况下扩大曝光面。读取的目标行为（public 与 unlisted 同一判定）见需求 9 AC 15（2026-09-21）；该 gate 对 unlisted 的拒绝属于过渡状态。

独立的低风险缺陷（不属本条，另计）：`generateSlideshow()` 用 `mkdirSync(recursive)` 但不清空输出目录，重复 regenerate 会在同目录堆积多个 mp4；而 `getTierSlideshowUrls()` 取的是 `readdirSync` 结果中第一个 `.mp4`，并非 mtime 最新。故「用 regenerate 当作 invalidation 手段」亦不可靠。

**G-21 `mediaServing` 三条路由无 auth / visibility / status access control（安全缺陷，2026-09-10 登记，未修）**

`routes/mediaServing.ts` 挂载于 `/api/media`（`index.ts`），提供 `GET /:id/thumbnail`、`GET /:id/original`、`GET /:id/raw`。三条路由**均未挂 `authMiddleware` 或 `requireAuth`**，且 `visibility` 一词在该文件出现 0 次 —— 三个 SELECT 的字段列表里根本不含 `visibility`，也不检查所属 trip 的 visibility，连 `status = 'trashed'` 都不拦。

后果：需求 9 AC 4 的 media 级曝光策略在该表面被完全绕过。凡持有 media id 者即可取得原图/原始文件，无论该 media 是 `private`、已 `trashed`，还是属于他人 trip。G-19 修复的是「非所有者能否从列表响应**取得** private media 的 id」，本条是「拿到 id 之后能否**取到文件**」—— 前者是遮挡，后者是实际访问控制，G-19 并未也无法覆盖本条。

附带副作用：`/:id/thumbnail` 在缩略图缺失时会即时生成并执行 `UPDATE media_items SET thumbnail_path = ?`，即**未认证请求可触发写操作**。`STORAGE_TYPE === 's3'` 时该路由 302 跳转到 presigned URL，绕过服务端的范围更大。

本条的暴露面比 G-20 更广：它不限于 tier 场景，作用于全部 media。裁定前需回答：公开画廊页面当前依赖这些 URL 匿名可取（`TierPhotoItem.thumbnailUrl` / `originalUrl` 即指向此处），因此直接加鉴权会破坏公开分享面，须先确定「匿名可读 public media、但拒绝 private/trashed」的判定点与缓存策略。**本轮只登记，不改实现。**

**2026-10-29 状态更新：已实施、未验收。** 上文保留为登记时的记录。裁定见需求 9 AC 16–23。

- 服务端：三条路由各自挂 `authMiddleware`，先设 `private, no-store` 与 `Vary: Authorization`，再单次只读 SELECT（media LEFT JOIN trips）与纯判定；被拒与不存在同为 404；判定通过后才做存储、生成、UPDATE、签名、302。非所有者的 merged 视频一律 404，并从 `GET /api/trips/:id/gallery` 的非所有者视频列表中移除（降级策略，见 G-20 附注 2026-10-29）。
- 客户端：`AuthorizedImage`（新）只对同源 `/api/media/:id/{thumbnail,original,raw}` 附加 Bearer；外域、`blob:`、`data:` 与其他路径不发令牌。支持 `loading="lazy"`（接近视口才 fetch）；src 变化、登录/退出/切换账户、卸载时取消请求并释放 object URL。owner 播放器（`MyGalleryPage`）用 `VideoPlayer authorized`（复用 `AuthorizedVideo` 整文件 blob，无网络 Range 流式）；公开 `GalleryPage` 播放器保持 `<source src>`，其数据来自匿名获取的 gallery 列表。
- **本条只关闭这三条路由的暴露面，不代表所有媒体文件出口已安全**：已登录的非所有者仍可经 G-24 的两条下载路由按 id 取得任意 compiled/merged 视频；`/uploads` 的规则与本条不同（见下）。（2026-11-03：G-24 已按 AC 24 实施、未验收；同文件其余路由见 G-27。）

与 `routes/uploadsAccess.ts`（G-22）的实际差异，本轮未修改 uploadsAccess：

| 项 | `/api/media/:id/*`（本条） | `/uploads/*`（G-22） |
| --- | --- | --- |
| 缓存 | `private, no-store` | `private, no-cache`（允许私有缓存保存后重新验证） |
| 非所有者取原始上传 | 拒绝（`/raw`、`?original=true`；视频只给 compiled） | **允许**：凡登记在可曝光行上的路径（含 `file_path` 原始上传、`preview_proxy_path`）都按路径提供 |
| 非所有者视频 compiled 文件缺失 | 404，不回退 | 不适用（按请求路径提供） |
| `processing_status` | 非所有者视频排除 `uploading`/`cancelled` | 不检查 |
| 所有者/管理员与 `deleted` | 所有人 404 | 所有者/管理员在状态检查之前放行，`deleted` 行若文件仍在则可读 |
| trip 行缺失 | 所有人 404 | 所有人 404（一致） |
| trip visibility 异常 | 非所有者 404，所有者/管理员按状态 | 同 |
| merged | 非所有者 404 | 非所有者 404（一致） |
| 拒绝 body | `媒体文件不存在` | `文件不存在` |

因此在本地存储模式下，public 媒体的原始上传仍可由非所有者经 `/uploads/<tripId>/originals/<id>.<ext>` 按路径取得（需知道 tripId、id 与扩展名）。是否把 AC 18 推广到 `/uploads` 需另行裁定。

未验收项：浏览器回归（正常缓存与禁用缓存两组）、owner 大视频实测、AuthorizedImage 跟随 S3 302 的 CORS（PENDING）、线上部署复核。

**2026-11-02 验收进展（仍为已实施、未验收）**：证据在 `/Users/huang/Documents/kiro/travel-album-acceptance/g21/20261102T023422Z/`。
- 第一轮那两次断言异常归为测试环境问题。在本机复现的机制是：supertest 的 `::` 临时端口与本机其他进程在 127.0.0.1 上占用的端口撞车，请求被别的进程接走（见 `docs/agent/known-issues.md` 12a）。支持这一归因的证据有四项：复现、与项目代码无关的独立对照、绑定 127.0.0.1 后结果稳定、反向验证（同一批测试对改动前代码仍然失败）。原始两次事件没有记录端口和响应头，所以结论是「与已复现机制高度吻合，原始两次未能逐一直接证实」；也不推广到所有 macOS 环境。两个 G-21 测试文件保留最小的连接修复：每个请求单独起一个绑定 127.0.0.1 的 server。服务端全量没有全绿：当前代码 13 个失败，HEAD 基线 28 个失败，均为同一类连接问题。其他测试文件不在本轮修改范围内。
- 浏览器验收（headless Chrome 156，隔离环境）：禁用缓存组 51/51 PASS；正常缓存组 50/51，**R2 FAIL**。R2 的情形：在仍然打开着的页面上，V1 被改成 private 以后，重新打开它的普通 `<video src>` 播放器，视频照常播放，Network 中没有新请求。换到新文档后请求返回 404（R6 PASS）。需要裁定这是否属于 AC 21 注记中「已下发副本」的范围。
- S3：本机没有隔离的 S3 环境，PENDING。

**2026-11-02 R2 裁定**：上方原始结果保留不改，裁定在此追加。
- R2 归入 AC 21 注记中「已下发副本无法撤回」的范围。观察到的现象是：同一文档内复用了已接收的视频数据，未观察到新网络请求；新文档请求返回 404（R6）。现有证据无法确定浏览器内部用的是哪种缓存或缓冲机制。本轮不修改播放器。
- 裁定范围限于上述现象。以下情形**不**适用这一限制：撤回后新发起的 GET、HEAD、Range 或条件请求的权限检查；登出、切换账户时的资源清理。新请求越权成功、取得此前未下发的数据、跨账户残留，都不能套用。
- 收尾记录：
  - 禁用缓存：51 PASS；
  - 正常缓存：50 PASS，1 ACCEPTED LIMITATION（R2，本次裁定）；
  - 本地存储模式浏览器验收：通过，附上述限制；
  - S3：PENDING；
  - 大视频：只证明了本机回环环境下的播放、拖动和取消行为。真实网络下的等待时间没有实测，不能据此宣布性能达标；也不能从 RSS 增量推断 Blob 的存放位置。
- **G-21 整体仍为已实施、未验收**，不宣称全部存储模式或线上已验收。

**2026-11-05 浏览器验收（对应当前代码，仍为已实施、未验收）**：证据在 `travel-album-acceptance/g21/20261102T023422Z/round16-batch-local/g21-browser/`。
- 代码：已提交的 `4ddab02`，干净隔离 clone，独立的数据库、uploads 与临时目录；源码与构建产物哈希见 `source-head.txt`、`key-source-sha256.txt`、`build-sha256.txt`。合成媒体重新生成，哈希见 `media-sha256.txt`。
- 用同一套脚本与矩阵（round2 的 `g21.js`），headless Chrome 156.0.8078.81：
  - 禁用缓存组：51/51 PASS；
  - 正常缓存组：50 PASS，1 ACCEPTED LIMITATION（R2，2026-11-02 已裁定）。R2 本次的表现与 round2 相同：同一文档内重新打开播放器，没有新请求，视频照常播放。
- 覆盖：匿名、普通非所有者、所有者、管理员对 public、private、trashed、merged、未剪辑、unlisted 媒体的访问；私有封面（首页显示占位，所有者 `/my` 与管理员页面能加载）；视频播放与拖动；`private, no-store` 且不从缓存读取；撤回后新请求返回 404；登出与切换账户时清理资源；大视频（270 MB，180 秒）只发一次 200 请求，关闭或离开时取消请求并释放 object URL。
- 本地存储模式浏览器验收：通过，附 R2 限制。现在已能对应当前代码。
- 仍为 PENDING：S3（含 AuthorizedImage 跟随 302 的 CORS）、线上部署复核。缩略图来源（known-issues 12g）待裁定，不在本次验收范围内。

**2026-11-14 隔离 S3 验收（第 23 轮，仍为已实施、未验收）**：被测代码 `3aa8581`，在本轮专用的 bucket 与只限该 bucket 的临时角色上运行，结束后均已删除。证据 `travel-album-acceptance/g21/20261102T023422Z/round23-s3/`。
- 直连矩阵（AC 16–23 的 S3 分支）：112 个拒绝请求均为 404，body 逐字节一致，无 `Location`，带 `private, no-store` 与 `Vary: Authorization`；176 个获准请求均 302 到预期对象的预签名链接（`X-Amz-Expires=3600`），302 本身带同样的响应头；37 次不带令牌跟随预签名链接，均 200 且字节一致；非所有者视频在 compiled 对象缺失时先返回 404，不签名。
- 浏览器：匿名与所有者页面的缩略图、大图、视频经 302 跨域从 S3 取回（200，不向 S3 发送 Authorization，响应带 `Access-Control-Allow-Origin: *`）；AuthorizedImage / AuthorizedVideo 跟随 302 的 CORS 通过；视频播放时间持续前进，跳到 6 秒后继续播放；`/raw` 下载内容哈希一致。
- 撤回：改为 private 后，匿名与非所有者的新请求（GET/HEAD，original/thumbnail）均 404，新页面不再列出。撤回前签发的预签名链接在撤回后仍返回 200，在 `X-Amz-Expires=3600` 的窗口内；这属于 AC 23 注记已写明的行为（3600 秒是可发起请求的期限，不是撤销上限），不登记新缺口。用临时凭据签名的链接还会在凭据过期时失效。
- 本项结论：S3 分支隔离验收通过。线上复核仍为 PENDING；G-21 整体仍为已实施、未验收。

**2026-11-17 CI 项（第 29 轮核对，已关闭）**：按 C2 与 G-29 的先例（在对应提交上跑一次 CI），核对已归档的 CI 证据。run 43725014890（`58a08cd692523f7742cf9daa98427f388e9b0895`）三次服务端运行中，`mediaFileAccess` 19/19、`mediaServing` 31/31、`mediaServing.s3` 5/5、`gallery` 32/32、`uploadsAccess` 27/27 全部通过；客户端 `AuthorizedImage`、`AuthorizedVideo`、`VideoPlayer` 等相关文件全部通过（289/289）。run 42746181669（`687903c`）与 43151750642（`3aa8581`）结果相同。当前 HEAD 的 `server/`、`client/` 目录树与 `58a08cd` 完全相同，之后只改了文档。AC 16–23 各条与测试的逐项对应见证据；其中 AC 21 的 500 分支没有自动化断言，代码在每条路由第一步就设置响应头（代码阅读，非测试）。CI 项据此关闭，没有重跑。线上复核仍为 PENDING；缩略图来源（12g）仍待裁定；G-21 整体仍为已实施、未验收。证据 `travel-album-acceptance/g21/20261102T023422Z/round29-node24-ci-click/RESULTS.md` §1。

**2026-11-17 AC 21 的 500 分支（第 30 轮）**：上段所说「500 分支没有自动化断言」已补测试（提交 `b4fdaf9`，`mediaServing.test.ts` 新增 2 例）。测试经真实路由和应用的 `globalErrorHandler`，用可控的依赖异常（缩略图生成失败；`res.sendFile` 读取文件时 `fs.stat` 返回 EIO）触发真实的 500，对 `/thumbnail`、`/original`、`/raw` 及允许的调用方断言 `Cache-Control: private, no-store` 与合并后的 `Vary`。变异检查：500 时去掉这两个响应头，两例均失败。CI run 44126066201（`b4fdaf9f25b6c47c2846594edbaea7944b8a24a9`，Node 24）三次服务端运行均 1610/1610。G-24 两条下载路由的 500 分支未补。线上复核与 12g 不变。证据 `travel-album-acceptance/g21/20261102T023422Z/round30-node24-ci-layout-500/RESULTS.md` §3。

**2026-11-18 缩略图来源 12g（第 31 轮，已裁定并修复）**：用户 2026-11-17 裁定：非所有者能看到的普通视频缩略图必须遵守 AC 18 对可公开画面的限制，剪辑已删除的画面不能通过缩略图重新暴露；身份例外沿用 AC 5。修复前在 `f161bc4` 上用真实 ffmpeg 复现：原片开头红色、剪辑只保留蓝色，非所有者拿到的是红色缩略图，且 `/uploads` 也向非所有者提供原片缩略图。修复（提交 `8945c56`）：有可用剪辑文件时缩略图从剪辑文件生成，存放在由 `compiled_path` 派生的键下，只有 `thumbnail_path` 指向该键时才复用；非所有者在 `/api/media/:id/thumbnail` 和 `/uploads` 上都拿不到原片派生的缩略图；剪辑不可用或生成失败时返回 404，不回退原片；所有写 `compiled_path` 的语句同时清除该指针，同一路径重新剪辑后不会用旧图；不改写已存储的文件。首次生成、已有原片缩略图、同一路径两次重新剪辑、剪辑不可用、权限规则五种情况由 `mediaServing.thumbnailSource.ffmpeg.test.ts` 按图片实际颜色验证。CI run 44223270585（`7666ba83d540cc9b9a594b6831669f62d7fc0d1b`，Node 24）三次服务端运行均 1618/1618。仍开放：`/uploads` 仍向知道路径的非所有者提供公开剪辑视频的原始上传与预览代理，属于上方差异表待裁定的事项，不在 12g 范围内。G-21 整体仍为已实施、未验收，线上复核仍为 PENDING。证据 `travel-album-acceptance/g21/20261102T023422Z/round31-12g-g24-500-narrow/RESULTS.md` §2。

**2026-11-18 裁定：AC 18 同样适用于 `/uploads`（第 32 轮，已修复）**：用户裁定，对普通视频，匿名访客和已登录的普通非所有者只能看到现有发布规则允许的剪辑内容；即使相册是公开或未列出的，直接访问原始上传文件或由原片生成的预览代理也统一返回 404，剪辑结果缺失时同样适用；所有者、管理员、照片及合辑下载沿用各自原有权限。本段取代上方「是否把 AC 18 推广到 `/uploads` 需另行裁定」及差异表中「非所有者取原始上传：允许」一格（原文保留）。修复（提交 `ef73874`）：`/uploads` 对普通视频的非所有者只开放剪辑文件本身（处理状态不为 `uploading`/`cancelled`）和当前剪辑派生缩略图。修复前隔离环境的真实浏览器中，匿名和非所有者对原片、预览代理的 GET/HEAD/Range 为 200/200/206；修复后均为 404，剪辑文件仍为 200/200/206，所有者和管理员不变。公开相册的列表和播放器只用 `/api/media/:id/thumbnail` 与 `/api/media/:id/original`（非所有者即剪辑文件），不用 `/uploads`，播放与拖动正常。公开画廊响应里仍带原片相对路径 `filePath`，文件本身已关闭，字段未改。

**2026-11-18 12g 重新剪辑竞态（第 32 轮，已修复）**：同一剪辑路径可以先后保存两个版本，第 31 轮按路径派生的缩略图键无法区分版本。修复前用同步点复现：旧任务取得蓝色版本后暂停，同一路径发布绿色版本，新访客请求被并入旧任务，放行后两个访客都拿到蓝色，指针停在旧键，`/uploads` 也返回蓝色旧图。修复（提交 `1c49cd8`）：项目没有发布版本列，改用写在 `thumbnail_path` 里的版本戳：每条写 `compiled_path` 的语句在同一条 UPDATE 中写入新的随机版本键；没有版本键的行按比较后写入补上；图片只写入该版本键，生成后不再写指针；返回前重新核对版本键仍是当前指针，否则改用新版本。修复后新访客在旧任务放行前完成并拿到绿色，旧任务放行后也返回绿色，指针和图片保持绿色，旧键在 `/uploads` 上为 404；去掉复核或去掉版本戳的变异都会使测试失败。CI run 44240975427（`1c49cd85a84b4a8e3dae57b52d8165a864e85375`，Node 24）三次服务端运行均 1622/1622。真实 S3 本轮未运行。G-21 整体仍为已实施、未验收，线上复核仍为 PENDING。证据 `travel-album-acceptance/g21/20261102T023422Z/round32-uploads-ac18-thumb-version/RESULTS.md`。

**G-22 `/uploads` 静态路由无任何 access control，可按路径读取上传目录下的全部文件（安全缺陷，2026-10-06 登记，未修）**

`server/src/index.ts` 中 `app.use('/uploads', express.static(uploadsBase))` 把 `server/uploads/` 整个目录对外提供，不经过 `authMiddleware`，也不查任何 visibility 或 status。该目录包含原图（`${tripId}/originals/${mediaId}${ext}`）、tier slideshow 视频（`${tripId}/tier-slideshow/...`）等全部本地存储文件；`storage/localProvider.ts` 的 `getUrl()` 也生成 `/uploads/...` 形式的路径。

已实测（2026-10-06，隔离副本，与仓库数据库和 uploads 无关）：在 C1 生效的前提下，匿名 `GET /uploads/<tripId>/tier-slideshow/<category>/<file>.mp4` 对 public 与 unlisted trip 均返回 200，字节与原文件一致。C2 probe 另证 express 4.22.1 的静态服务默认不会忽略点号目录下的文件。

后果：
- C1 关闭的只是 `/api` 上的两条 tier slideshow 文件路由，本路由可以绕过它们。tripId 本身可公开取得，legacy 文件名 `slideshow_<13 位毫秒时间戳>.mp4` 在已知大致生成时间时可被猜出。
- 与 G-21 同类但暴露面更大：G-21 需要 media id，本条只需要路径；G-21 限于 media 行登记的文件，本条覆盖整个上传目录。
- 删除 trip 只删数据库行、不删文件，所以已删除 trip 的文件依然可经本路由读取。

未核实：生产环境前置的 nginx 是否拦截或另行提供 `/uploads`（仓库内没有被跟踪的 nginx 配置）。

修复会改变全部本地媒体的服务方式，可能影响依赖 `/uploads/...` 路径的现有消费方，属高风险访问控制变更，需单独批准。**本轮只登记，不改实现。**

**2026-10-06 状态更新：应用层已修复，部署配置未核实。** 上文保留为登记时的记录。其中「仓库内没有被跟踪的 nginx 配置」一句不准确：`deploy/setup.sh` 与 `deploy/update.sh` 会写入 nginx server block，只有 `location /api/` 与 `location /` 两段，都 `proxy_pass` 到 Node，没有任何 `/uploads` 的 location、alias 或 root。所以按仓库脚本部署时，nginx 不拦截 `/uploads`，Node 是唯一的 gate。

消费者追踪结论：
- 本地存储模式下没有任何 API 响应或客户端代码通过 `/uploads` 加载文件。`localProvider.getUrl()` 只在 S3 模式的 `mediaServing.ts` 分支里被调用。
- 图片、视频、音频分别走 `/api/media/*`、tier slideshow 的 `/api` 路由（经 `AuthorizedVideo`）、`/api/audio/:id/stream`、`/api/slideshow/:jobId/download`。
- 因此修复无需改动客户端。

修复：`index.ts` 把匿名静态挂载换成 `authMiddleware` + `routes/uploadsAccess.ts`。规则：
- 文件必须恰好是某个现存 trip 下 `media_items` 行的 `file_path`、`thumbnail_path`、`optimized_path`、`compiled_path` 或 `preview_proxy_path`，且路径中的 trip 与该行一致。
- 所有者、管理员：放行（AC 5）。
- AC 4 请求者：要求 `status = 'active'`、`visibility = 'public'`、不是 merged 视频（Derived_Artifact）、视频必须已编译（AC 6），且 trip visibility 属于 AC 7 允许的两个值。视频必须已编译这一条比字面规则更严，依据是公开画廊从不展示未编译视频。
- `tier-slideshow/` 与 `slideshow/` 目录对所有人拒绝；这些文件改走各自已鉴权的 `/api` 路由。
- 无登记文件、已删除 trip 的残留、`frames/`、`audio/`、点号目录、编码穿越路径、指向 uploads 之外的符号链接：一律 404 JSON，不落入 SPA catch-all，也不转到 `/api/media`。
- 允许的响应带 `Cache-Control: private, no-cache` 与 `Vary: Authorization`。

未核实：线上主机实际的 nginx 文件（可能被手工改过）、CDN 或负载均衡、生产是否运行在 `STORAGE_TYPE=s3`（S3 模式下 `/api/media` 会 302 到 presigned URL，bucket ACL 未查）。应用层修复只在部署后生效，需要对线上主机复核。

本条不关闭 G-21：`/api/media/:id/*` 仍按 id 匿名提供任意 media，媒体文件仍可经该路由读取。（2026-10-29：G-21 已实施、未验收，见 G-21 条目；两条出口的规则差异见该条目表格。）

（2026-11-18 交叉引用：用户裁定 AC 18 同样适用于本路由。对普通视频，非所有者只能取到剪辑文件及其当前剪辑派生缩略图，原始上传和预览代理返回 404，已在提交 `ef73874` 实施。见 G-21 条目「2026-11-18 裁定：AC 18 同样适用于 `/uploads`」。）

**G-24 两条下载路由仅要求登录，不校验所有权（P0，安全缺陷，2026-10-29 登记，未修）**

- `GET /api/media/:mediaId/download-compiled`（`routes/clips.ts`）
- `GET /api/media/:mediaId/compile/download`（`routes/compile.ts`）

两者都只挂 `authMiddleware` + `requireAuth`，按 id SELECT `compiled_path` 后直接返回文件，不查所有者、visibility、status 或 trip。**任何已登录用户都能按 id 下载任意 compiled 视频或 merged 视频**，包括 private、trashed 和他人的媒体。G-21 只关闭 `thumbnail`/`original`/`raw` 三条路由，这两条是仍存在的绕过入口。列为 G-21 之后的下一优先任务。

**2026-11-03 状态更新：已实施、未验收。** 上文保留为登记时的记录。规则见需求 9 AC 24。

任务记录：
- [x] 两条路由加所有者/管理员判定（`helpers/ownerFileDownload.ts`，`routes/clips.ts`、`routes/compile.ts`）。
- [x] 服务端回归 `routes/compiledDownload.test.ts`（两路由 × 匿名、无效令牌、普通非所有者、所有者、管理员 × public、unlisted trip、private、trashed、deleted、merged、trip 缺失、无 compiled），并做变异检查：对旧实现，非所有者拿到 200 与文件字节，用例失败。
- [x] 客户端下载相关回归（`npm test` 全量）。
- [x] 本地存储模式浏览器实测（证据见 `travel-album-acceptance/g21/20261102T023422Z/round3-g24/`）。
- [x] S3（2026-11-14，第 23 轮隔离环境，代码 `3aa8581`）：两条路由在 S3 模式下由服务端从 S3 取回后返回。匿名 401 `TOKEN_INVALID`，非所有者 404 且 body 逐字节一致，所有者与管理员 200 且字节一致，Range 206，未剪辑返回 `NO_COMPILED` / `NOT_COMPILED`，所有响应 `private, no-store` + `Vary: Authorization`；浏览器经剪辑标签页下载的内容哈希一致。另见第 23 轮性能记录：同一环境下服务端 S3 传输在并发时明显变慢，有一次该下载超过 60 秒。证据 `travel-album-acceptance/g21/20261102T023422Z/round23-s3/`。
- [x] 当前代码的 CI（2026-11-17，第 29 轮核对）：run 43725014890（`58a08cd`）三次服务端运行中 `compiledDownload.test.ts` 均 17/17，覆盖 AC 24 各分支（401、逐字节一致的 404、所有者与管理员 200 与 206、deleted 与 trip 缺失对所有人 404、通过判定后才返回 `NO_COMPILED`/`NOT_COMPILED`、被拒请求不触及存储、含 401 在内的响应头）；run 42746181669、43151750642 结果相同。当前 HEAD 的代码目录树与 `58a08cd` 相同。证据 `travel-album-acceptance/g21/20261102T023422Z/round29-node24-ci-click/RESULTS.md` §1。
- [x] 错误分支响应头（2026-11-18，第 31 轮，提交 `a30f1b6`）：经真实路由和全局错误处理，以所有者和管理员身份：`download-compiled` 在存储失败时返回 500 `DOWNLOAD_ERROR`，在发送文件失败时返回 500 `INTERNAL_SERVER_ERROR`，均带 `Cache-Control: private, no-store` 与合并后的 `Vary`（含 Authorization 和原有值）；`compile/download` 没有 500 分支，同样的失败返回 404 `FILE_NOT_FOUND`，响应头相同。恢复模拟后同一请求返回 200；变异检查：去掉 500 时的响应头，两例 500 测试失败。CI run 44223270585 三次均 20/20。证据 `travel-album-acceptance/g21/20261102T023422Z/round31-12g-g24-500-narrow/RESULTS.md` §3。
- [x] 已修（2026-11-18 登记，第 33 轮修复，提交 `4393ff4`）：`download-compiled` 在 `res.sendFile` 失败时，全局错误处理返回的 500 JSON 仍带路由事先设置的 `Content-Type: video/mp4` 与 `Content-Disposition: attachment`。修复后，响应头尚未发出时先清除视频类型、下载文件名、长度、范围等头，再返回 `application/json` 的 500，`Cache-Control: private, no-store` 与合并后的 `Vary` 保留；视频已开始发送时直接结束连接，不再追加 JSON；两条路由的状态码不变，`compile/download` 的 404 语义不变。修复前在 `3c15d46` 上复现到 500 带 `video/mp4`；变异检查：去掉「已发送」分支后请求挂起并报 `ERR_HTTP_HEADERS_SENT`。CI run 44344418995（`4393ff47c7d7c6e3dc86dc87f73af1330a1b1c11`，Node 24）三次服务端运行均 1624/1624，`compiledDownload` 22/22。证据 `travel-album-acceptance/g21/20261102T023422Z/round33-g24-headers-node24-docker/RESULTS.md` §2。
- [ ] 验收、线上部署：未进行。

实施时的契约细节：`download-compiled` 对不存在媒体原先返回 `媒体项不存在`，现改为与越权相同的 `媒体文件不存在`，以保证两者逐字节一致；`compile/download` 原本就是这条文案。

本条只关闭这两条下载路由。同文件的其余路由仍不校验所有权（G-27）；`/uploads` 的规则差异见 G-21 条目。

**G-26 CompilationPreview 的预览播放恒失败（2026-10-29 登记；2026-11-12 已修复，本地浏览器复验通过）**

`client/src/components/CompilationPreview.tsx` 用 `VideoPlayer videoUrl="/api/media/<id>/compile/download"`，即普通 `<source src>`，不会携带 `Authorization`。而该路由有 `requireAuth`，按代码应返回 401，预览播放不了。未在浏览器中复现。G-21 没有改这里：`VideoPlayer` 的默认模式保持不变。

（2026-11-03：G-24 本轮未改 `CompilationPreview`；G-24 之后该路由对未带令牌的请求同样返回 401。仍为「代码推断，待浏览器实测」。）

（2026-11-12）状态：**已修复，本地浏览器复验通过**。完整验收状态仍按原验收条件判定，本条不写成已验收。

- 根因已核实：`CompilationPreview` 没有给 `VideoPlayer` 传 `authorized`，播放器走普通 `<source src>`，请求不携带令牌。第 19 轮浏览器实测该请求得到 401，播放停在 0 秒。
- 修复提交 `fc37c4e`：生产代码只增加一行 `authorized`，复用所有者弹窗已有的带令牌播放方式（`AuthorizedVideo`：带令牌请求，再用 blob 播放）。服务端鉴权、可见性规则、文件路由和其他播放器未改。
- 第 20 轮隔离本地浏览器复验 25/25 通过。public、unlisted 两类相册的 O7 均证明：`GET /compile/download` 带令牌返回 200，blob 播放时间持续前进，设置播放位置到 30 秒后继续播放。证据 `travel-album-acceptance/g21/20261102T023422Z/round20-g26-fix-browser/`。
- 跳转由脚本设置 `currentTime` 完成，未验证用鼠标拖动原生进度条。

**G-27 `clips.ts` / `compile.ts` 的其余路由仅要求登录，不校验所有权（2026-11-03 登记，代码核查，未修）**

两个文件中 `user_id` 出现 0 次；以下路由只挂 `authMiddleware` + `requireAuth`，按 `:mediaId` 直接操作：

| 路由 | 类型 | 风险 |
| --- | --- | --- |
| `GET /api/media/:mediaId/segments` | 读取 | 任意已登录用户可读他人视频的片段时间轴与评分 |
| `GET /api/media/:mediaId/compile/status` | 读取 | 可读他人剪辑任务状态与错误信息 |
| `POST /api/media/:mediaId/clips` | 触发写操作 | 创建 `processing_jobs`，对他人视频启动分析并写回片段 |
| `POST /api/media/:mediaId/merge` | 触发写操作 | 创建任务，按片段合并他人视频并写入存储 |
| `POST /api/media/:mediaId/re-edit` | 触发写操作 | 以自定义参数重新剪辑他人视频 |
| `POST /api/media/:mediaId/compile` | 触发写操作 | 创建 `compile_jobs`，对他人视频启动编译并可能更新 `compiled_path` |

写操作类风险更高：会消耗服务器资源，并可能改变他人媒体的派生文件。当前依据只是代码核查，未实测。本轮只登记；G-24 交付后优先单独核查写操作。

**2026-11-03 状态更新**：上文保留为登记时的记录。本条按路由分开记录，整项**继续开放**。

| 路由 | 状态 |
| --- | --- |
| `POST /clips`、`POST /merge`、`POST /re-edit`、`POST /compile` | 已按需求 7 AC 8 实施，**未验收** |
| `GET /segments`、`GET /compile/status` | 2026-11-05 已按同一规则（需求 7 AC 8）实施，**未验收**：未认证 401；不存在、已删除、trip 缺失 404；普通非所有者 403；所有者/管理员遇非 `active` 404；被拒响应不含片段与任务数据 |

只读核查（隔离探针，证据见 `travel-album-acceptance/g21/20261102T023422Z/round4-g27/`）在修复前证实了以下几点：
- 普通非所有者对他人 `active` 视频调用这四条路由，与所有者得到相同的 202。
- 前三条会在受害者的 trip 下创建 `processing_jobs`，并以受害者的 mediaId 和 tripId 调用处理入口；`/compile` 会调用编译引擎。
- `POST /clips` 实际改写了受害者的 `video_segments`。
- 请求体只携带片段索引，无法跨媒体引用他人片段。

任务记录：
- [x] 判定函数 `helpers/ownerMediaWrite.ts`，接入 `routes/clips.ts` 的三条路由与 `routes/compile.ts`。
- [x] 服务端回归 `routes/mediaWriteOwnership.test.ts`（31 例）：四条路由（`/compile` 分自动、手动两种）× 匿名、无效令牌、普通非所有者、所有者、管理员。
  - 普通非所有者在请求体无效、媒体无片段、已有任务时，都先得到 403。
  - trashed：非所有者 403；所有者与管理员 404。
  - 不存在、已删除、trip 缺失：所有人 404。
  - 被拒请求不创建任务，不改动 `video_segments`，处理入口与 `downloadToTemp` 零调用。
  - 所有者和管理员的合法请求返回 202；400、`NO_SEGMENTS`、409 保持原样。
  - 变异检查：旧实现让非所有者得到 202，用例失败。
  - 编译引擎在这组单元测试里是 stub，`compile_jobs` 的真实写入链没有运行；该链路由浏览器回归覆盖。
- [x] 本地隔离浏览器回归：ClipEditor 合并与重新剪辑、CompilationPreview 生成剪辑、SegmentAdjuster 重新生成，均为所有者操作，使用真实处理与合成媒体；非所有者与匿名直接请求被拒，且没有新增任何任务。
- [x] S3（2026-11-14，第 23 轮隔离环境，代码 `3aa8581`）：**未通过**。第 20 轮的 25 项在 S3 模式下第一次 22/25（O7-T2、O10、O11 失败），第二次 15/21 且 owner 会话中断；两次中匿名、非所有者、管理员各项全部通过。失败都是在等待服务端的 S3 传输：合并、生成剪辑、重新生成和 `/compile/download` 都由服务端把整个对象下载到临时目录，测试时有 9–12 个下载同时进行，每个只有约 30–60 KB/s，没有超时，也不随浏览器放弃而取消；同一时间 AWS CLI 26 MB 只用 5 秒。部分操作在验收超时后完成，已核实这些产物（O10 的重新生成在约 613 秒后完成：片段 [0,2,4]，15.04 秒）；G-27 完整流程仍未通过，根因未确定。界面也出现过「合并超时，请稍后查看」。根因未确定（本机到 us-east-1 的网络与 Node HTTP 栈，或服务端整文件中转的设计），最小修复方案待裁定，未改代码。证据 `travel-album-acceptance/g21/20261102T023422Z/round23-s3/`。
  - 2026-11-14 第 24 轮诊断：在新的专用 bucket 和临时身份上，用同一对象、同一身份、同一区域做对照。本机直连 S3 时多 MB 下载每路约 13–21 KB/s；同一对象经本机系统代理为 2–8 MB/s。AWS CLI 默认走系统代理（已由连接记录证实），应用使用的 Node SDK 和 `downloadToTemp` 是直连，所以第 23 轮「CLI 很快」的对照不对等。按临时文件的时间和大小归属，第 23 轮同时进行的下载中有 14 个来自视频缩略图按需生成（每次下载完整原片，其中 9 个是重复），6 个属于已受理的后台任务，2 个是 `/compile/download`，1 个未能归属。S3 客户端没有设置超时，`downloadToTemp` 不会在客户端断开时取消。浏览器卡住的原因仍未确定。证据 `travel-album-acceptance/g21/20261102T023422Z/round24-s3-diagnosis/`。
  - 2026-11-15 第 25 轮近端复测（us-east-1 隔离实例，资源用后已删除）：实例上直连 S3 下载 26 MB 约 1 秒。G-27 25 项基线（`3aa8581`）与候选版（`3aa8581` 加视频缩略图去重补丁，未提交）均为 19 项通过，O6-T2 生成剪辑超过 300 秒的等待后失败，其后 5 项未执行；本次 t3 实例 CPU 积分耗尽，CPU 被限制在 20%，O6-T1 的生成剪辑用了 228–290 秒才完成（第 20 轮本地约 9–15 秒），因此该结果受实例 CPU 限制影响，不能说明应用本身。G-27 的 S3 项仍未通过。证据 `travel-album-acceptance/g21/20261102T023422Z/round25-near-end/`。
  - 2026-11-15 第 27 轮近端复测（us-east-1 隔离实例 c7i.large，不使用 CPU 积分；Node 20.18.1；隔离 bucket；资源用后已删除）：同一实例、同一媒体、同一 driver，原验收标准和原 300 秒等待，先基线 `3aa8581` 后候选 `58a08cd`，两者均 25/25 通过，O6-T2 约 73 秒完成。前两次基线尝试是测试脚本问题（残留检查匹配到自身；SegmentAdjuster 内按坐标点击未打开面板），原样保留，不计入。driver 改为在 SegmentAdjuster 内直接触发按钮元素的点击，断言和等待未改。候选版 CI：run 43725014890 @ `58a08cd692523f7742cf9daa98427f388e9b0895` 全部 success。证据 `travel-album-acceptance/g21/20261102T023422Z/round27-ci-near-end/`。
  - 2026-11-15 第 28 轮核对（用户已同意：原始要求全部满足即记为通过）：按本条与需求 7 AC 8 的原文、第 22 轮方案 S-D 和第 20 轮 25 项，逐项对照候选版原始日志和截图：25 项全部 PASS，没有 BLOCKED、未执行或豁免；O7-T2、O8-T2、O9、O10、O11 均有执行记录；合并、重新剪辑、生成剪辑、重新生成的产物都在测试 bucket 对应 trip 前缀下；19 条断言与第 23 轮 S3 driver 逐字节相同，两处 300 秒等待未改，没有注入凭据。媒体状态规则（不存在、已删除、trashed、非 active）不在 25 项浏览器用例内，由同一 SHA 上 CI 的 `mediaWriteOwnership` 31/31、`mediaReadOwnership` 11/11 覆盖，判定先于任何存储访问。**S3 部分记为通过**（`3aa8581` 与 `58a08cd`）。已知局限：SegmentAdjuster 内的元素点击不经过浏览器命中检测，坐标点击在该实例上失败的原因未查明；同一客户端代码在第 20 轮（本地）和第 23 轮（S3，O9）用坐标点击通过。缩略图去重补丁的证据仍只有 4/4 单元测试；本次完整流程未覆盖并发缩略图请求，两个版本均下载 20 次，不能据此宣称性能改善。G-27 整体仍为已实施、未验收。证据 `travel-album-acceptance/g21/20261102T023422Z/round28-s3-ruling-prod-readonly/S3-RULING.md`。
  - 2026-11-17 第 29 轮补查按钮点击：在本地隔离环境（前端与 `3aa8581` 相同，窗口 1280×900，第 20 轮 driver 的步骤和坐标点击）中，正常速度下点击 9/9 打开调整面板；把所有者播放器的视频响应推迟 300–400 毫秒（模拟实例上 S3 的到达时间）时 0/4：按钮在视频未加载时位于上方，视频加载后整体下移约 215 像素，鼠标事件落在 `<video>` 上。第 27 轮实例上坐标点击失败与这一机制吻合（本地重现，非实例实测）。这是界面布局跳动（播放器加载前没有预留高度），不是权限问题；S3 部分的通过结论不变。最小修复建议（未实施）：播放器容器预留 16:9 高度。证据 `travel-album-acceptance/g21/20261102T023422Z/round29-node24-ci-click/RESULTS.md` §2。
  - 2026-11-17 第 30 轮修复（提交 `adffa3b`，只改 `client/src/components/VideoPlayer.tsx`）：播放器在视频到达前先占 16:9 的位置（最高 60vh），视频按 contain 显示，不裁切。用第 29 轮的步骤和真实鼠标点击复验：修复前推迟 300–400 毫秒时横屏、竖屏各 0/4；修复后 0/300/400/700 毫秒各 3 次，横屏、竖屏均 12/12 打开面板，按钮位置在视频到达前后不变，点击命中按钮；画面完整，控制条在画面内。第 20 轮 25 项在修复后 25/25。CI run 44126066201 通过。G-27 整体仍为已实施、未验收。证据 `travel-album-acceptance/g21/20261102T023422Z/round30-node24-ci-layout-500/RESULTS.md` §2。
  - 2026-11-18 第 31 轮窄屏检查：360、390 像素宽度下，横屏、竖屏视频，正常与推迟 300–400 毫秒加载。发现调整面板打开后弹窗高于屏幕时无法滚回顶部（视频顶部停在 −71 / −47 像素，桌面 −214 像素），关闭按钮和窄屏下的控制条够不到。修复（提交 `7666ba8`，只改 `MyGalleryPage.tsx` 弹窗对齐方式）后 36 次全部通过：按钮位置稳定、点击命中按钮、画面完整、无横向溢出、顶部和关闭按钮可达、真实鼠标点击进度条和播放键有效；第 20 轮 25 项 25/25。触屏和其他浏览器未测。G-27 整体仍为已实施、未验收。证据 `travel-album-acceptance/g21/20261102T023422Z/round31-12g-g24-500-narrow/RESULTS.md` §4。
- [ ] 线上：PENDING（线上主机与实际运行的 SHA 未确认；最后一次成功的自动部署记录是 `f071202`）。
  - 2026-11-15 第 28 轮只读核查：生产域名、承载主机、运行 SHA、Node 版本和存储模式均**未确认**。仓库与账号中没有相册域名；没有可归属于相册的运行中实例。停止中的 `ai-agent-test`（2026-03-31 创建，user-data 与当时的 `deploy/setup.sh` 一致，2026-07-14 最后一次启动）很可能是最初的相册主机，但未证实；`keycloak` 不作为相册主机。未登录、未启动任何实例。证据 `travel-album-acceptance/g21/20261102T023422Z/round28-s3-ruling-prod-readonly/PROD-READONLY.md`。
- [x] 两条 GET 路由（2026-11-05，提交 `d34eb3c`）：调用方只有所有者侧编辑界面（MyGalleryPage、ClipEditor、SegmentAdjuster、CompilationPreview），没有公开读取用途，所以沿用写操作的所有者/管理员判定。回归测试 `routes/mediaReadOwnership.test.ts`（11 例）；隔离副本中受影响的测试 116/116，服务端全量 1604/1604。证据 `travel-album-acceptance/g21/20261102T023422Z/round17-read-routes-db-isolation/`。
- [x] 当前代码上的本地浏览器回归（所有者编辑流程）：第 20 轮 25/25 通过。
  - 第 19 轮（2026-11-11，代码 `4ac669a`；它与 CI run 42746181669 测过的 `687903c` 只差文档）：浏览器执行及归档完成，23/25 通过，O7-T1/T2 因 G-26 阻塞。覆盖范围：公开与仅链接访问两类相册，所有者在 MyGalleryPage、ClipEditor、SegmentAdjuster、CompilationPreview 中打开、修改、保存、重新进入、发起处理、轮询到完成并播放结果。浏览器发出的 `GET /segments`、`GET /compile/status` 全部带 Authorization、返回 200，轮询正常结束，界面没有卡住。管理员从用户相册页面进入（走界面）同样通过。匿名得到 401，非所有者得到 403，均不泄露片段或任务信息。
  - 失败的 2 项是 CompilationPreview 自带的「剪辑预览」播放器（公开、仅链接访问各 1 项）：它请求 `/compile/download` 时不带令牌，得到 401，播放不了。这与 G-26 的代码推断一致，现已在浏览器中实测确认；G-27 没有改这条路由，不属于 G-27 回归。同一剪辑文件在所有者弹窗播放器中能正常播放。
  - 第 19 轮证据 `travel-album-acceptance/g21/20261102T023422Z/round19-g27-browser/`（最终结果在 `attempt3/`；前两次失败是测试脚本和测试数据问题，原样保留）。
  - 第 20 轮（2026-11-12，代码 `fc37c4e`）：G-26 最小修复，CompilationPreview 的预览 `VideoPlayer` 加上 `authorized`，复用所有者弹窗已有的带令牌播放方式（`AuthorizedVideo`）；没有改服务端鉴权、可见性规则、文件路由或其他播放器。之后用相同的 seed 和媒体重跑同一 25 项，25/25 通过。公开、仅链接访问两类相册中，CompilationPreview 自带播放器的 `GET /compile/download` 都是 200 且带令牌，没有 401 或 403；播放时间持续前进，跳到 30 秒后继续播放。测试脚本只观察，不注入播放凭据。匿名、非所有者、管理员行为不变。证据 `travel-album-acceptance/g21/20261102T023422Z/round20-g26-fix-browser/`。
  - 本项只代表本地浏览器验收通过，G-27 整体仍为已实施、未验收。CI run 42746181669 测的是 `687903c`，不含 `fc37c4e` 的修复，只能作为历史依据。
- [x] 修复后最终 SHA 的 CI（2026-11-12，第 21 轮）：被测提交 `3aa8581a98d505d521acf65fbef1b1129344d9db`（包含修复 `fc37c4e`，两者之间只差文档），分支 `acceptance/final-3aa8581-20261112`，run 43151750642（https://github.com/alex8158/travel-album-site/actions/runs/43151750642 ，workflow「Acceptance (tests only, no deploy)」）。四个 job 的检出日志都是该 SHA，全部 success：服务端三次各 1604/1604（其中 `mediaWriteOwnership` 31/31、`mediaReadOwnership` 11/11），客户端 289/289，类型检查与构建通过。证据 `travel-album-acceptance/g21/20261102T023422Z/round21-final-sha-ci/`。G-27 的修复后 CI 条件已满足。
  - 浏览器复验仍是第 20 轮在 `fc37c4e` 上执行的结果，没有在 `3aa8581` 上重跑；两者代码相同。
  - 记录本段的文档提交在 `3aa8581` 之后，本身没有运行 CI；上述 CI success 只绑定 `3aa8581`。

**G-29 同一 trip 已有进行中任务时，处理路由会使服务进程退出（2026-11-03 登记，未修，与 G-27 权限修复无关）**

`processing_jobs` 有部分唯一索引 `idx_processing_jobs_active_trip`：同一 trip 只允许一条 `queued` 或 `running` 的任务（`database.ts`）。`routes/clips.ts` 的 `/clips`、`/merge`、`/re-edit` 在 `try` 块外执行 `INSERT INTO processing_jobs`，而这三个处理函数都是 async，所以唯一约束冲突会变成未处理的 Promise 拒绝，Node 进程随之退出。

实测（隔离环境，2026-11-03）：浏览器驱动连续发出两次同 trip 的处理请求，第二条 `/merge` 抛出 `SqliteError: UNIQUE constraint failed: processing_jobs.trip_id`，服务进程退出，之后的请求全部 `ERR_CONNECTION_REFUSED`。退出前那条任务停在 `running`，需要人工清理。

当时运行的是未包含 G-27 判定的旧构建，所以触发者是普通非所有者。G-27 之后只有所有者和管理员能触发，但插入代码未变；按代码推断，所有者在同一 trip 上并发发起两项处理仍会导致进程退出，这一点**未在新代码上复现**。

**2026-11-04 状态更新：已在当前构建复现并修复，未验收。** 上文保留为登记时的记录。证据见 `travel-album-acceptance/g21/20261102T023422Z/round6-g29/`（修复前）与 `round7-g29-fix/`（修复后）。

修复前（当前构建，含 G-27 判定，独立服务进程 + 真实 SQLite，只把耗时的媒体处理换成保持 8 s 的假实现）：
- 普通非所有者 `POST /clips` 返回 403。
- 所有者在同一 trip 上依次发起 `clips→clips`、`merge→merge`、`re-edit→re-edit`、`clips→merge`，四组都是第一项返回 202、任务进入 `running`；第二项抛出 `SqliteError: UNIQUE constraint failed: processing_jobs.trip_id`，客户端收到 socket 错误，服务进程以 exit code 1 退出，之后的请求 `ECONNREFUSED`。
- 第一项任务停在 `running`，重启时被 `database.ts` 的启动清理改为 `failed`（`服务重启，任务中断`），结果丢失。
- 不同 trip 的对照组都返回 202，进程存活。

修复（仅 `routes/clips.ts` 的三条 POST）：新增 `helpers/tripJobCreation.ts` 的 `createTripJobOrConflict`，沿用 `routes/processJobs.ts` 的做法，在同一事务里先查该 trip 的活动任务再插入；部分唯一索引保留不动。
- 同一 trip 已有 `queued` 或 `running` 任务时，返回 409 `{ error: { code: 'ALREADY_PROCESSING', message: '该旅行正在处理中', existingJobId } }`。能走到这一步的只有通过 G-27 判定的所有者和管理员，与 `GET /api/process-jobs/:jobId` 的读取权限一致。
- 插入异常只有在确认是 `SQLITE_CONSTRAINT_UNIQUE` 且命中 `processing_jobs.trip_id`、**并且**能读到该 trip 的活动任务时，才映射为上述 409。
- 其他插入错误返回 500 `INTERNAL_ERROR`，服务端记录 route、tripId、mediaId 和错误信息；进程不退出。
- G-27 判定仍在最前面：普通非所有者在 trip 有活动任务时仍得到 403。冲突请求在建任务和媒体处理之前结束；第一项任务照常运行，202 之后的后台状态更新逻辑未改。

修复后（同一套独立进程探针）：
- 四组同 trip 组合中，第二项都返回 409，`existingJobId` 等于第一项任务；冲突请求没有新增任务，也没有调用媒体处理；进程继续响应；第一项最终 `completed`；第一项完成后，同 trip 重新提交返回 202 并完成。
- 普通非所有者在 trip 有活动任务时返回 403。
- 不同 trip 的对照组都返回 202 并完成。
- 用测试 trigger 模拟其他插入错误：三条路由都返回 500，日志含 tripId 和 mediaId，进程存活；删除 trigger 后同 trip 请求返回 202。

回归测试：`routes/clipsJobConflict.test.ts`，9 个用例，真实 SQLite。变异检查：对修复前的 `clips.ts`，5 个用例失败，并出现 4 个未处理的 `UNIQUE constraint failed` 拒绝。

不在本条范围内（另行处理）：全局 `unhandledRejection` 兜底；进程退出到重启之间 trip 被锁住的恢复问题；`POST /compile` 的并发行为；`aiEditing.ts` 的任务插入（见 G-30）。

**2026-11-05 验收条件核对（仍为已实施、未验收）**：条目中列出的修复后检查全部有证据。其中独立进程的四组同 trip 组合、不同 trip 对照、模拟其他插入错误见 round7；真实并发 18 组见 round9；回归测试与测试清理边界见 round10；当前代码上服务端全量 1604/1604 见 round17。按 C2 验收的先例，尚缺一项：在对应提交上跑一次 CI。G-29 不依赖 S3 或线上环境。

**2026-11-10 更新（G-29 验收）**：上段所缺一项已有通过证据，G-29 **已验收**。
- CI：run https://github.com/alex8158/travel-album-site/actions/runs/42746181669 ，workflow「Acceptance (tests only, no deploy)」，分支 `acceptance/g29-20261110`，head SHA `687903c1d9966e5038e44502bf9ec20417257ef5`（checkout 拉取的就是这个 SHA）。4 个 job 全部 success：
  - server suite 运行 3 次，每次 1604/1604 通过、0 失败、0 跳过，其中 `clipsJobConflict.test.ts` 9/9、真实 ffmpeg 用例 2/2；
  - client：`tsc -b`、测试 289/289、构建全部通过。
  - 证据：`travel-album-acceptance/g21/20261102T023422Z/round18-g29-ci/`。
- 本地证据沿用上段：round6、round7、round9、round10、round17。
- 验收范围：`routes/clips.ts` 三条 POST 的同 trip 冲突（返回 409）与其他插入错误（返回 500，进程不退出）。不包括上文「不在本条范围内」所列各项，也不代表 G-21、G-24、G-27 已验收。
- 通过本次 CI 的代码 SHA 是 `687903c`。记录本段的文档提交在其之后，没有经过这次 CI。

**G-30 `aiEditing.ts` 的任务插入在同 trip 冲突时的行为（2026-11-04 登记，代码推断，待实测）**

`routes/aiEditing.ts` 的 `createProcessingJob()` 直接执行 `INSERT INTO processing_jobs`，不先查活动任务。调用点在第 138、269、396 行。

逐一核对代码后，三处都在各自处理函数的 `try` 块内，catch 返回 500 `INTERNAL_ERROR`。所以按代码推断，同 trip 冲突时会返回 500，**不会**让进程退出。上一轮报告里「第 269 行附近没看到 `try`，可能导致进程退出」的推断不成立，在此更正。

尚未实测的问题：冲突时返回 500 而不是 409，与 `processJobs.ts` 和 G-29 修复后的契约不一致。是否统一需另行决定。
**2026-11-19 状态更新：已裁定并修复、本地已验证（`5ca2161`）。** 用户裁定统一为 409。三条路由改用 `createTripJobOrConflict`：同 trip 已有活动任务时返回 409 `ALREADY_PROCESSING` 并带 `existingJobId`，不新建任务、不启动 AI 调用；其余错误语义不变。证据：`travel-album-acceptance/g21/20261102T023422Z/round41-continuous/g30/`。

**G-18 匿名 trip 响应包含 `userId`（待审计，TBD）**
`rowToTrip()` 返回 8 个字段：`id`、`title`、`description`、`coverImageId`、`visibility`、`userId`、`createdAt`、`updatedAt`。其中 `userId`（所有者账户 id）在 `GET /api/trips` 的 `TripSummary` 契约中**不存在**，却经由 `GET /api/trips/:id` 与 `GET /api/trips/:id/gallery` 暴露给匿名调用者。

这与 G-6 是不同问题：G-6 问的是"匿名能否访问 unlisted trip"（已裁定：能），本条问的是"公开分享面应当暴露哪些字段"。

裁定前需要回答：公开画廊/分享 UI 是否需要 owner identity；其他匿名端点是否已暴露 `userId`；是否存在正式的 response schema 可依；移除该字段是否破坏 `client/src/pages/LoginPage.tsx`（它读 `tripData.userId` 判断是否改跳 `/my/trips/:id`，实现需求 11 AC 11）或其他消费者。

在有正式 authority 之前不改代码。
**2026-11-19 状态更新：已裁定并修复、本地已验证（`0a209e0`）。** 用户裁定：按公开页与仅凭链接页面的实际显示需求返回字段，移除内部 `userId` 与原始 `filePath`。非所有者、非管理员请求 `GET /api/trips/:id`、`/gallery`、`/tier-photos`、`/highlight-photos` 时不再含 `userId` 与任何存储路径；所有者与管理员不变（LoginPage 仍可凭 `userId` 判断是否跳转）。封面 id 按 G-23 裁定保留。证据：`travel-album-acceptance/g21/20261102T023422Z/round41-continuous/g18/`。

## 一致性与实现质量

**G-9 `requireAuth` 的错误码语义不准确**
未携带令牌与令牌无效都返回 `TOKEN_INVALID`，缺少 `TOKEN_MISSING` / `UNAUTHORIZED` 之类的区分。

**G-10 所有权判定重复实现**
`requireOwnership` 已存在，但至少 9 处路由改为内联同一段 `if (req.user!.role !== 'admin' && row.user_id !== req.user!.userId)`（`routes/trips.ts` 四处、`routes/media.ts`、`routes/trash.ts` 四处、`routes/users.ts`）。任何规则调整都要改多处。

**G-11 注册逻辑重复**
`routes/auth.ts` 内联了一份注册实现，`services/userService.register()` 是另一份等价实现，路由并不调用它，该服务函数目前只被测试覆盖。

**G-12 前端读错误码的路径与后端不一致**
后端返回 `{ error: { code, message } }`，而 LoginPage / RegisterPage / AuthContext 读的是 `body.code` 与 `body.message`。结果是 `ACCOUNT_PENDING`、`USERNAME_TAKEN` 等分支基本不会命中，用户只看到兜底的通用错误文案。这是**实际影响用户体验**的缺陷。
**2026-11-19 状态更新：已修复、本地已验证（`e76cdeb`）。** AuthContext 改读 `error.code`（保留旧格式回退），登录页与注册页显示对应提示；新增 429 `TOO_MANY_ATTEMPTS` 提示。

**G-13 可见性词表分裂**
`trips.visibility` 取 `public | unlisted`，`media_items.visibility` 取 `public | private`，两套词表语义不同且都没有数据库 CHECK 约束。`GET /api/trips` 按旅行可见性过滤，`GET /api/trips/:id/gallery` 只按素材可见性过滤，两处口径不一致。

**G-14 `trips.user_id` 可为空**
该列由 `ALTER TABLE` 添加，没有 NOT NULL 约束，靠启动时 `migrateOrphanedData()` 兜底把孤儿数据划给 `admin`。

**G-15 缺少降权与真实删除**
有 `promote` 没有 `demote`；`DELETE /api/admin/users/:id` 与 `DELETE /api/auth/account` 都只是置为 `disabled`，没有定义账户及其数据的留存与清理策略。

**G-16 用户名唯一性区分大小写**
没有归一化处理，`Alice` 与 `alice` 可以同时存在。

**G-17 无邮箱字段**
`users` 表没有 email 列，因此没有邮箱验证，也无法做自助密码找回（见需求 10.7）。

## 优先级建议

若后续要处理，建议按此顺序，且每项单独立项：

| 优先级 | 条目 | 理由 |
| --- | --- | --- |
| P0 | G-22 | 应用层已于 2026-10-06 修复；剩余项是核实线上 nginx、CDN 与存储模式，并在部署后复测 |
| P0 | G-21 | 需求 9 AC 4 在文件服务表面被完全绕过，影响全部 media；但需先确定匿名可读 public media 的判定点，否则会破坏公开分享面。2026-10-29：已按需求 9 AC 16–23 实施，**未验收**。2026-11-05：本地存储模式浏览器验收已对应当前代码 `4ddab02`（禁用缓存组 51/51；正常缓存组 50/51，另 1 项为已裁定的 R2 限制）；S3 CORS、线上复核仍 PENDING。2026-11-14：隔离 S3 验收通过（第 23 轮，`3aa8581`），线上复核仍 PENDING |
| P0 | G-24 | 已登录非所有者可经两条下载路由按 id 取得任意 compiled/merged 视频；G-21 之后的下一优先任务。2026-11-03：已按需求 9 AC 24 实施，**未验收**。2026-11-14：隔离 S3 验收通过（第 23 轮）；线上未部署 |
| P0 | G-27 | `clips.ts` / `compile.ts` 其余路由不校验所有权。2026-11-03：四条写操作已按需求 7 AC 8 实施、**未验收**；2026-11-05：`GET /segments`、`GET /compile/status` 已按同一规则实施，**未验收**。2026-11-11 第 19 轮：当前代码上的所有者编辑流程浏览器回归 23/25，O7-T1/T2 因 G-26 阻塞；2026-11-12 第 20 轮：G-26 最小修复（`fc37c4e`）后 25/25，本地浏览器验收通过；2026-11-12 第 21 轮：修复后最终 SHA `3aa8581` 的 CI run 43151750642 全部 success；2026-11-14 第 23 轮：隔离 S3 下所有者编辑流程未通过（服务端 S3 传输过慢导致超时，根因未定）；2026-11-15 第 27 轮：us-east-1 近端隔离 S3 下 `3aa8581` 与 `58a08cd` 均 25/25；第 28 轮按原始要求逐项核对后，S3 部分记为通过。剩余：线上 |
| P0 | G-25 | 媒体元数据接口无鉴权（2026-11-19 上线裁定：阻塞）。2026-11-19：`mediaVersions.ts`、`mediaAnalysis.ts` 已改为所有者/管理员专用（`d015244`，匿名 401、其他用户 404，记录须属于 URL 中的媒体，被拒请求不改动数据）；`duplicateGroups.ts`、`duplicateGroupItems.ts` 同样改为该旅行的所有者/管理员专用（`189babd`，成员记录须属于 URL 中的重复组，新成员须是该旅行的媒体）。条目所列全部路由已修复、本地已验证（服务端 1656/1656，变异检查 13 项均被发现）；线上部署后复测仍待做。证据：`round39-g25-media-records/`、`round40-continuous/g25-dup/` |
| P1 | G-23 | trip 列表泄露 private 封面的 media id（2026-11-19 上线裁定：有条件不阻塞，条件随 G-25 验收确认）。2026-11-19 核对：公开列表仍返回私有封面 id（按约定未改）；匿名与其他用户用该 id 取缩略图、原图、原片、`/uploads` 路径、版本记录和分析记录全部被拒（404/401），记录内容不外泄、不被改动；公开封面正常显示，所有者相册正常。证据：`round39-g25-media-records/RESULTS.md` §4。记录位置说明：G-23/G-25 条目本身是受保护段落，状态记在本表 |
| P1 | G-28 | ClipEditor 合并结果无法下载（条目为受保护段落，状态记在此处）。2026-11-19 用户裁定：所有者与有权限的管理员可下载合并成片，沿用下载鉴权；合并沿用原可见性，发布仍由用户显式操作。已实施、本地已验证（`9a38d5b`）：合并写入独立的 `{trip}/merged/{id}_clipmerge_{jobId}.mp4`，不改 `compiled_path`、缩略图指针与可见性（此前与重新剪辑共用 `{id}_merged.mp4`，重新剪辑后再合并会直接替换访客看到的版本）；新增 `GET /api/media/:mediaId/merge/:jobId/download`（所有者/管理员，其他人 404，匿名 401）。证据：`round41-continuous/g28/` |
| P1 | G-29 | 同一 trip 已有进行中任务时，`/clips`、`/merge`、`/re-edit` 的任务插入抛出未捕获异常，导致整个服务进程退出。2026-11-04：当前构建已复现并修复，返回 409。2026-11-10：**已验收**（CI run 42746181669 @ `687903c`，见 G-29 条目） |
| P1 | G-20 | 2026-10-09 已实现、未验收：剩余项是 CI 上真实 ffmpeg 测试与浏览器实测。merged 视频的继承缺陷（同条附注）仍未处理。2026-10-28：tier slideshow 部分已关闭、已验收（CI run 38045557514 @ `c17be30` + 浏览器实测，见 `acceptance/c2-browser-acceptance.md`）；merged 视频继承缺陷、孤儿文件清理与性能遗留项仍开放 |
| P0 | G-12 | 纯前端修复，无安全风险，直接改善错误提示。2026-11-19：已修复（`e76cdeb`） |
| P0 | G-7 | 未保护的前端路由，改动面小（原与 G-6 同列，G-6 已于 2026-09-02 裁定为非缺陷，见上）。2026-11-19：已修复（`4ec9982`） |
| P1 | G-4 | 凭证进版本库，建议改为环境变量注入 + 首登强制改密。2026-11-19：环境变量注入已实施、本地已验证（`00ba90c`）；首登强制改密未做 |
| P1 | G-2、G-3 | 需要引入令牌版本或短期令牌 + 刷新，属于会话机制变更。2026-11-19：G-2 的 Status 部分已实施（`4098d70`，上线阻塞项已解除）；按令牌作废（登出、改密后作废）仍未做，归 G-3，需 schema 变更批准 |
| P1 | G-5 | 登录节流。2026-11-19：已实施、本地已验证（`1f2bcb4`），上线阻塞项已解除；部署后在真实代理后复测 |
| P2 | G-10、G-11 | 内部重构，收敛重复逻辑 |
| P2 | G-13、G-14 | 涉及数据库约束与数据回填，需迁移方案 |
| P3 | G-1、G-8、G-15、G-16、G-17 | 需要产品决策或较大改动 |

---

## 附录：路由权限总表

| 方法 | 路径 | 认证 | 权限 |
| --- | --- | --- | --- |
| POST | `/api/auth/register` | 否 | 公开 |
| POST | `/api/auth/login` | 否 | 公开 |
| PUT | `/api/auth/password` | 是 | 本人 |
| DELETE | `/api/auth/account` | 是 | 本人 |
| GET | `/api/admin/users` | 是 | admin |
| GET | `/api/admin/users/pending` | 是 | admin |
| PUT | `/api/admin/users/:id/approve` | 是 | admin |
| PUT | `/api/admin/users/:id/reject` | 是 | admin |
| PUT | `/api/admin/users/:id/promote` | 是 | admin |
| PUT | `/api/admin/users/:id/password` | 是 | admin |
| DELETE | `/api/admin/users/:id` | 是 | admin（实为禁用） |
| GET | `/api/admin/users/:id/trips` | 是 | admin |
| GET | `/api/admin/storage/status` | 是 | admin |
| POST | `/api/admin/storage/migrate` | 是 | admin |
| GET | `/api/users/me/trips` | 是 | 本人 |
| GET | `/api/users/me/trips/:id/gallery` | 是 | 所有者或 admin |
| GET | `/api/my/trips` | 是 | 本人 |
| GET | `/api/my/trips/:id/gallery` | 是 | 本人 |
| GET | `/api/my/trips/:id/tier-photos` | 是 | 本人 |
| GET | `/api/my/trips/:id/highlight-pool` | 是 | 本人 |
| PUT | `/api/my/trips/:id/tier-photos/:photoId` | 是 | 本人 |
| DELETE | `/api/my/trips/:id/tier-photos/:photoId` | 是 | 本人 |
| POST | `/api/my/trips/:id/tier-slideshow/regenerate` | 是 | 本人 |
| POST | `/api/trips` | 是 | 任意登录用户 |
| GET | `/api/trips` | 可选 | 公开（仅 `visibility = 'public'`） |
| GET | `/api/trips/:id` | **无中间件** | 公开（`public` 与 `unlisted` 均可匿名访问，见需求 9 AC 9–11；G-6 已裁定为非缺陷） |
| PUT | `/api/trips/:id` | 是 | 所有者或 admin |
| PUT | `/api/trips/:id/visibility` | 是 | 所有者或 admin |
| PUT | `/api/trips/:id/cover` | 是 | 所有者或 admin |
| DELETE | `/api/trips/:id` | 是 | 所有者或 admin |
| GET | `/api/trips/:id/gallery` | 可选 | 公开（非所有者仅见 public 素材；非所有者不含 merged 视频，见需求 9 AC 18） |
| GET/HEAD | `/api/media/:id/thumbnail` | 可选 | 共同拒绝（所有人含 admin，404）：媒体不存在、`deleted` 或非 `active`/`trashed` 状态、trip 行缺失。所有者/admin：`active` 与 `trashed`。其他人：trip visibility ∈ {public, unlisted}、`active`、`public`，图片；或普通视频（compiled 文件可用、非 uploading/cancelled），merged 除外。见需求 9 AC 16–22 |
| GET/HEAD | `/api/media/:id/original` | 可选 | 同上一行；另：`?original=true` 仅所有者/admin；非所有者视频只返回 compiled 文件，无回退 |
| GET/HEAD | `/api/media/:id/raw` | 可选 | 共同拒绝同上；仅所有者/admin |
| GET | `/api/media/:mediaId/download-compiled` | 是 | 仅所有者/admin（需求 9 AC 24）。未认证 401；非所有者与不存在同为 404 `NOT_FOUND`；共同拒绝同上 |
| GET | `/api/media/:mediaId/compile/download` | 是 | 同上一行（需求 9 AC 24） |
| POST | `/api/media/:mediaId/clips` | 是 | 所有者或 admin，且媒体为 `active`（需求 7 AC 8）。非所有者 403 `FORBIDDEN`；不存在、已删除、trip 缺失 404；所有者/admin 遇非 `active` 404 |
| POST | `/api/media/:mediaId/merge` | 是 | 同上一行（需求 7 AC 8） |
| POST | `/api/media/:mediaId/re-edit` | 是 | 同上一行（需求 7 AC 8） |
| POST | `/api/media/:mediaId/compile` | 是 | 同上一行（需求 7 AC 8） |

三条 `/api/media/:id/*` 文件入口的拒绝一律为 404 `NOT_FOUND`（需求 9 AC 20），响应头 `Cache-Control: private, no-store` + `Vary: Authorization`（AC 21）；S3 分支先判定再签名（AC 23）。两条下载路由按 AC 24：未认证 401，其余拒绝 404，所有响应 `private, no-store` + `Vary: Authorization`。（2026-11-03 更新：上一版此处写「仅要求登录、无所有权检查（G-24）」，已由 AC 24 取代。）同文件的四条 POST 按需求 7 AC 8 处理（拒绝时返回 403，不是 404）；`GET /segments`、`GET /compile/status` 自 2026-11-05 起按同一规则（拒绝时返回 403 或 404），见 G-27。

## 附录：涉及的环境变量名

仅列名称，不涉及取值：`JWT_SECRET`、`NODE_ENV`、`PORT`。

`JWT_SECRET` 在 `NODE_ENV=production` 下为必填项，缺失会导致服务启动失败。
