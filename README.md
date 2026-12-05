# 🌍 旅行相册

批量上传旅行素材（图片和视频），系统自动去重、删除模糊照片、优化画质，生成按旅行维度组织的响应式相册网站。支持多用户、权限控制和可插拔存储后端。

## 功能概览

- 相册管理：创建旅行相册，批量并发上传图片/视频
- 智能处理流水线：
  - 去重：DINOv2 embedding + FAISS 直接 pair 匹配（ML 可用时），CLIP + pHash/dHash 回退
  - 模糊检测：整图 + 中心裁剪双区域 Laplacian 方差，纯 CPU 判定
  - 质量评分：Laplacian 清晰度（0.30）+ MUSIQ (0.25) + LAION aesthetic (0.20) + 分辨率/曝光/文件大小
  - 自动优化：亮度/对比度/锐度保守调整，保留原始分辨率
  - 异步处理：后台任务 + 前端轮询进度，不依赖 SSE 长连接
  - 缩略图生成、视频分析与剪辑、封面自动选择
- 智能视频剪辑：
  - 自动分段：基于 ffmpeg 场景检测在自然边界处切分
  - 质量检测：清晰度 + 稳定性 + 曝光三维评分，剔除严重抖动/模糊/曝光异常片段
  - 摘要生成：<1min 仅去坏段，1-10min 剪到 1 分钟，>10min 剪到 5 分钟
  - 片段编辑器：预览、选择、排序、合并导出
  - 过渡效果：硬切、淡入淡出、交叉淡化，音频平滑处理
  - 二次编辑：自定义目标时长、排除指定片段后重新生成
  - 下载：会员可下载合并后的视频
- 用户系统：注册审批、JWT 认证、管理员/普通用户角色
- 权限控制：资源所有权、素材公开/私有可见性
- 存储抽象：支持本地存储、AWS S3、阿里 OSS、腾讯 COS，可在线迁移
- 手动编辑：大图查看 + 手动调整亮度/对比度/锐度/伽马，支持从自动优化结果继续微调

## 技术栈

- 前端：React + TypeScript + Vite
- 后端：Node.js + Express + TypeScript
- 数据库：SQLite (better-sqlite3)
- 认证：JWT + bcrypt
- 图片处理：sharp（Node.js）+ Python ML 模型
- 视频处理：fluent-ffmpeg
- 存储：本地 / AWS S3 / 阿里 OSS / 腾讯 COS

### ML 模型（可选，自动回退）

| 模型 | 用途 | 大小 |
|------|------|------|
| DINOv2-small | 图片 embedding 去重 | ~80MB |
| MUSIQ | 无参考图像质量评估 (IQA) | ~100MB |
| LAION aesthetic | 审美评分 | ~3MB |
| CLIP ViT-L/14 | 审美评分特征提取 | ~900MB |
| CLIP ViT-B/32 ONNX | 语义相似度（回退路径） | ~350MB |

ML 模型不可用时自动回退到传统算法（pHash/dHash + 六维评分 + Laplacian），无需额外配置。

## 快速开始

### 前置要求

- Node.js 24（CI 和 Docker 镜像所用版本；Node 18 只在本地存储模式下验证过，见 `docs/deploy-runbook.md`）
- Python >= 3.10（ML 功能需要，可选）
- ffmpeg（视频处理需要）

```bash
# macOS
brew install ffmpeg python@3.11

# Amazon Linux 2023
sudo yum install -y ffmpeg python3.11 python3.11-pip
```

### 本地开发

```bash
git clone https://github.com/alex8158/travel-album-site.git
cd travel-album-site

# 后端
cd server
npm install
npm run dev

# 前端（另一个终端）
cd client
npm install
npm run dev
```

前端：http://localhost:5173 ，后端：http://localhost:3001

首次启动时，若 `server/.env` 设置了 `ADMIN_INITIAL_PASSWORD`，会创建管理员 `admin` 并使用该密码；未设置则不创建管理员（没有内置默认密码）。详见下文「首次管理员」。

### Python ML 环境（可选）

```bash
cd server/python

# 创建虚拟环境（推荐 Python 3.11+）
python3.11 -m venv .venv
source .venv/bin/activate

# 安装依赖
pip install torch torchvision --index-url https://download.pytorch.org/whl/cpu
pip install pyiqa faiss-cpu transformers Pillow opencv-python-headless numpy
pip install git+https://github.com/openai/CLIP.git

# 验证
python -c "import torch; import pyiqa; import faiss; print('ML OK')"
```

Node.js 会自动检测 `server/python/.venv/bin/python`，找到就用 venv，找不到就用系统 `python3`。

### 运行测试

```bash
cd server && npm test    # 后端
cd client && npm test    # 前端
```

## 处理流水线

上传完成后自动触发处理流水线（异步后台执行，前端轮询进度）：

```
1. 模糊检测 → 2. 去重 → 3. 图像分析 → 4. 自动优化
→ 5. 分类 → 6. 缩略图 → 7. 视频分析 → 8. 视频剪辑 → 9. 封面选择
```

### 去重引擎（四层混合）

| 层级 | 方法 | 说明 |
|------|------|------|
| Layer 0 | MD5 + pHash + dHash | 精确匹配 + 低距离哈希 |
| Layer 1 | DINOv2 + FAISS / CLIP | 语义相似度直接 pair 匹配（ML 优先） |
| Layer 2 | Strict Threshold | 灰区对回退判定（similarity ≥ 0.92） |
| Layer 3 | Union-Find + 质量选择 | 分组后保留最佳，其余移入回收站 |

LLM 逐对审查（Layer 2 可选）支持 OpenAI / Bedrock / DashScope，通过 `AI_REVIEW_ENABLED` 控制开关。

## 环境变量

复制 `server/.env.example` 为 `server/.env`，按需修改。主要配置项：

| 变量 | 说明 | 默认值 |
|------|------|--------|
| `PORT` | 服务端口 | `3001` |
| `STORAGE_TYPE` | 存储类型：`local` / `s3` / `oss` / `cos` | `local` |
| `AI_REVIEW_ENABLED` | LLM 去重审查开关 | `false` |
| `DINOV2_DEDUP_THRESHOLD` | DINOv2 去重相似度阈值 | `0.90` |
| `MUSIQ_BLUR_THRESHOLD` | MUSIQ 模糊判定阈值（仅用于质量评分） | `25` |

完整配置见 `server/.env.example`。

## 生产部署

> **部署候选版本 `c207a8e`（备份、构建、配置、检查、回滚）请按 [`docs/deploy-runbook.md`](docs/deploy-runbook.md) 操作。** 在 **Ubuntu 24.04** 上全新部署请按 [`docs/deploy-ubuntu-24.04.md`](docs/deploy-ubuntu-24.04.md)。下面各节是通用说明。

### 首次管理员

系统没有内置管理员密码。管理员账号 `admin` 只在以下条件同时满足时创建一次：数据库里还没有 `admin` 账号，且启动时环境变量 `ADMIN_INITIAL_PASSWORD` 已设置、不少于 6 个字符、不是旧版默认密码。条件不满足时不创建管理员，日志里有一行 `[init] admin account not created: ...` 说明原因（不会打印密码）。账号创建后，这个变量不再起作用：修改密码、角色走正常的账号管理功能，重启也不会覆盖。

`admin` 这个用户名（不分大小写）保留给管理员，普通注册会提示「用户名已被占用」。没有管理员时，新注册的账号无法被审批，所以请在对外开放前完成下面的设置。

**Docker**：变量用 `-e` 或 `--env-file` 传入（`-e 变量名` 不写值时，取当前终端里同名变量的值）；`JWT_SECRET` 也必须提供，重建容器时请沿用同一个值，否则已登录的用户需要重新登录；数据库目录 `/app/server/data` 和上传目录 `/app/server/uploads` 都要挂到数据卷，否则删除容器时数据库会一起丢失。

```bash
export JWT_SECRET="$(openssl rand -hex 32)"                      # 镜像以生产模式运行，必须提供 JWT_SECRET
read -s ADMIN_INITIAL_PASSWORD && export ADMIN_INITIAL_PASSWORD   # 在终端里输入本实例专属密码，不会显示
docker run -d -p 3001:3001 -e JWT_SECRET -e ADMIN_INITIAL_PASSWORD \
  -v travel-db:/app/server/data -v travel-data:/app/server/uploads travel-album
```

**主机安装**（Release 包、`deploy/setup.sh`、`deploy/update.sh`）：在 `server/.env` 中加入一行 `ADMIN_INITIAL_PASSWORD=`，等号后填写本实例专属密码，然后启动或重启服务（如 `pm2 restart travel-album`）。服务启动时从 `server/.env` 读取该变量。

**首次启动时漏配了**：数据不用清空，补上变量后在原数据上重启即可，管理员会在下次启动时创建。
- Docker：容器的环境变量不能事后修改，需要删除容器后用**同样的数据卷**加上变量重新 `docker run`。如果当初没有给 `/app/server/data` 挂数据卷，删除前先用 `docker cp <容器名>:/app/server/data <本地目录>` 把数据库复制出来。在没有管理员期间，库里最多只有待审批的注册申请，不会有已上传的相册。
- 主机安装：在 `server/.env` 补上变量后重启服务。

**日志提示已有一个非管理员账号叫 `admin`**：这是名称保留之前注册的普通账号，系统不会改动它，也不会创建管理员。请先备份 `server/data/travel-album.db`，再与该账号的持有人确认处理方式（例如给它改一个用户名），处理后重启。

**旧版本创建的数据库**：旧版本会用内置默认密码创建 `admin`，升级后这个账号保持不变。对外开放前必须改密：以 `admin` 登录后调用 `PUT /api/auth/password`（请求体含 `oldPassword` 与 `newPassword`），再确认用旧默认密码登录返回 401。如果旧密码可能已被他人使用，同时更换 `JWT_SECRET`，让已签发的登录令牌全部失效。

### 方式一：Docker 部署（推荐）

从 GitHub Container Registry 拉取预构建镜像：

```bash
docker pull ghcr.io/alex8158/travel-album-site:v1.0.0
docker run -d -p 3001:3001 -e JWT_SECRET -e ADMIN_INITIAL_PASSWORD -v travel-db:/app/server/data -v travel-data:/app/server/uploads ghcr.io/alex8158/travel-album-site:v1.0.0
```

或者本地构建：

```bash
docker build -t travel-album .
docker run -d -p 3001:3001 -e JWT_SECRET -e ADMIN_INITIAL_PASSWORD -v travel-db:/app/server/data -v travel-data:/app/server/uploads travel-album
```

访问 http://localhost:3001。管理员 `admin` 的初始密码通过环境变量 `ADMIN_INITIAL_PASSWORD` 传入，数据库目录也要挂到数据卷，见下文「首次管理员」。

注意：Docker 镜像不含 Python ML 环境，去重和模糊检测会自动回退到传统算法。

### 方式二：Release 包部署

从 [GitHub Releases](https://github.com/alex8158/travel-album-site/releases) 下载 `travel-album-v1.0.0.tar.gz`：

```bash
# 解压
tar xzf travel-album-v1.0.0.tar.gz

# 安装依赖并启动
cd server
npm install --omit=dev
node dist/index.js
```

如需 ML 功能（DINOv2 去重、MUSIQ 质量评分），参考下方 Python ML 环境配置。

### 方式三：AWS EC2 一键部署（含 ML 环境）

```bash
git clone https://github.com/alex8158/travel-album-site.git
cd travel-album-site
./deploy/create-ec2.sh
```

### 更新部署

```bash
# 远程更新
./deploy/update.sh <ec2-ip>

# 或 SSH 到服务器后
./deploy/update.sh --local
```

`update.sh` 自动执行：拉代码 → 编译 → 构建前端 → 创建 Python venv → 安装 ML 依赖 → 预热模型 → 重启 pm2。

> 注意：`update.sh` 会把服务器代码重置为远端 `v2-smart-media` 分支（`git reset --hard`），不做数据库备份，也不检查 Node 版本。远端这个分支目前不是候选版本 `c207a8e`，更新到 `c207a8e` 请用 `docs/deploy-runbook.md` 的手工步骤。

## 项目结构

```
├── client/                  # React 前端
│   └── src/
│       ├── components/      # FileUploader, Lightbox, ImageEditor, VideoPlayer...
│       ├── contexts/        # AuthContext
│       └── pages/           # HomePage, GalleryPage, UploadPage, AdminPage...
├── server/                  # Express 后端
│   ├── src/
│   │   ├── routes/          # auth, trips, media, process, gallery, trash...
│   │   ├── services/        # hybridDedupEngine, qualitySelector, blurDetector,
│   │   │                    # imageOptimizer, mlQualityService, llmPairReviewer...
│   │   ├── storage/         # localProvider, s3Provider, ossProvider, cosProvider
│   │   ├── middleware/      # auth, errorHandler, logger
│   │   └── helpers/         # pythonPath, tempPathCache, mediaItemRow...
│   └── python/              # ML 质量服务
│       ├── quality_service.py  # DINOv2 + MUSIQ + LAION aesthetic
│       ├── analyze.py          # CLIP ONNX 分析 + 模糊检测 + 分类
│       └── .venv/              # Python 虚拟环境（自动创建）
├── deploy/                  # 部署脚本
│   ├── setup.sh             # EC2 初始化（含 Python venv + ML 模型）
│   ├── update.sh            # 更新部署
│   └── create-ec2.sh        # EC2 创建
└── Dockerfile
```

## API 概览

### 公开接口
- `POST /api/auth/login` — 登录
- `POST /api/auth/register` — 注册
- `GET /api/trips` — 公开相册列表
- `GET /api/trips/:id/gallery` — 相册详情

### 需认证接口
- `POST /api/trips` — 创建相册
- `POST /api/trips/:id/media` — 上传素材（并发 3）
- `POST /api/trips/:id/process-jobs` — 创建处理任务
- `GET /api/trips/:id/active-job` — 查询活跃任务
- `GET /api/process-jobs/:jobId` — 轮询任务状态
- `GET /api/process-jobs/:jobId/events` — 任务事件日志
- `GET /api/process-jobs/:jobId/result` — 任务结果
- `GET /api/trips/:id/process/stream` — SSE 处理进度（兼容）
- `POST /api/media/:id/edit` — 手动编辑图片
- `PUT /api/media/:id/visibility` — 修改可见性
- `GET /api/media/:id/segments` — 获取视频片段列表
- `POST /api/media/:id/clips` — 触发智能视频剪辑
- `POST /api/media/:id/merge` — 合并选定片段导出
- `POST /api/media/:id/re-edit` — 二次编辑（自定义时长/排除片段）
- `GET /api/media/:id/download-compiled` — 下载合并视频

### 管理员接口
- `GET /api/admin/users` — 用户管理
- `POST /api/admin/storage/migrate` — 存储迁移
