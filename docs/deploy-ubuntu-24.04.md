# Ubuntu 24.04 全新部署手册

适用：在一台全新的 Ubuntu 24.04 机器（实体机、虚拟机或云主机）上，从安装依赖开始部署旅行相册。运行方式是 **Node.js + pm2 + nginx**，照片和视频存在本机磁盘（本地存储）。要部署的版本是 `35fbfca` 或更新。**`35fbfca` 之前的版本在本地存储模式下会在处理后删除照片和视频原件（已知问题 12o），不要部署更早的版本。**

本文命令已在干净的 `ubuntu:24.04` 容器（Ubuntu 24.04.5，arm64；Node v24.23.0、npm 11.21.3、ffmpeg 6.1.1、nginx 1.24.0）里从头到尾执行过：第 1–6、8、9、12 节，以及第 11 节的接口检查（经 nginx 登录、上传照片和 34 MB 视频、处理、合并、下载、设为展示版本、播放和拖动进度，13/13 通过）。证据 `travel-album-acceptance/g21/20261102T023422Z/round41-continuous/ubuntu-2404/`。x86_64 机器的命令相同，但没有单独跑过。没有在容器里执行的：`pm2 startup` 开机自启和 `ufw` 防火墙（容器里没有 systemd）、第 12 节的定时清理 `crontab`、第 7 节的 Python 机器学习环境；正文里会单独标出。第 4 节的 `approve` / `rebuild` 在这次容器里用不上（npm 只提示、没有拦截），在 2026-12-04 的线上更新中实际用过、有效。

约定：
- 用一个有 `sudo` 权限的**普通用户**操作，不要用 root 运行应用。下文用 `$USER` 表示这个用户，项目放在 `$HOME/travel-album-site`。
- 每一节的命令按顺序复制执行。出现报错时先停下，对照第 14 节「常见问题」处理。

---

## 1. 系统准备

```bash
sudo apt update && sudo apt upgrade -y
sudo apt install -y curl ca-certificates gnupg git build-essential python3 python3-venv python3-pip ffmpeg nginx
```

| 软件 | 用途 |
| --- | --- |
| `build-essential`、`python3` | 编译 better-sqlite3、bcrypt 等原生模块（Node 24 上需要现场编译） |
| `ffmpeg` | 视频分析、剪辑、合并、缩略图 |
| `nginx` | 对外提供 80 端口，转发到应用 |
| `python3-venv`、`python3-pip` | 可选的机器学习环境（第 7 节） |

确认：

```bash
ffmpeg -version | head -1
nginx -v
```

## 2. 安装 Node.js 24 和 pm2

```bash
curl -fsSL https://deb.nodesource.com/setup_24.x | sudo -E bash -
sudo apt install -y nodejs
node -v        # 应为 v24.x
npm -v
sudo npm install -g pm2      # 全局安装要 sudo
pm2 -v
```

之后所有 `pm2` 命令都**不要加 sudo**（加了会以 root 另起一套进程列表）。

## 3. 获取代码

```bash
cd ~
git clone https://github.com/alex8158/travel-album-site.git
cd travel-album-site
git fetch origin acceptance/node24-4693af0-20261117
git checkout --detach 35fbfca
git log --oneline -1          # 应显示 35fbfca
```

## 4. 构建服务端

```bash
cd ~/travel-album-site/server
npm ci
```

`npm ci` 结尾出现 `npm warn install-scripts ... not yet covered by allowScripts` 这类提示是正常的。关键是原生模块有没有编译出来，用下面两条检查：

```bash
ls node_modules/better-sqlite3/build/Release/better_sqlite3.node    # 这个文件必须存在
node -e "require('better-sqlite3'); require('bcrypt'); require('sharp'); console.log('native modules ok')"
```

**两条都正常**（第二条打印 `native modules ok`）就继续。**任一条报错**（文件不存在，或 `Could not locate the bindings file`），说明 npm 拦截了安装脚本（提示里会写 `blocked`），执行下面两行后再检查一次：

```bash
npm install-scripts approve bcrypt better-sqlite3 sharp esbuild
npm rebuild bcrypt better-sqlite3 sharp esbuild
```

然后编译服务端：

```bash
npx tsc
ls dist/index.js
```

## 5. 构建前端

```bash
cd ~/travel-album-site/client
npm ci
```

```bash
npm run build
rm -rf ../server/public && cp -r dist ../server/public
ls ../server/public/index.html
```

如果 `npm run build` 报 esbuild 相关的错误（同样是安装脚本被拦截），执行 `npm install-scripts approve esbuild && npm rebuild esbuild` 后重新 `npm run build`。

最后把第 4、5 节里 `approve` / `rebuild` 改写的文件恢复原样（模块已经编译好，不受影响），让代码和要部署的版本一致：

```bash
cd ~/travel-album-site
git checkout -- server/package.json client/package.json server/package-lock.json client/package-lock.json
git status --short            # 应为空（第 7 节之后会多一行 ?? server/python/.venv/，正常）
```

## 6. 配置 `server/.env`

服务启动时从 `server/.env` 读取配置。下面的命令会生成登录密钥，并让你在终端里输入管理员初始密码（输入时不显示）：

```bash
cd ~/travel-album-site/server
read -s -p "管理员 admin 的初始密码（至少 6 位）: " ADMIN_PW && echo
umask 077
cat > .env <<EOF
NODE_ENV=production
PORT=3001
JWT_SECRET=$(openssl rand -hex 32)
ADMIN_INITIAL_PASSWORD=${ADMIN_PW}
STORAGE_TYPE=local
EOF
unset ADMIN_PW
ls -la .env                   # 权限应为 -rw-------
grep -c '=' .env              # 应为 5（只数行数，不显示内容）
```

说明：
- `JWT_SECRET` 是登录凭证的签名密钥，以后**不要改**，改了所有人要重新登录。`NODE_ENV=production` 时缺少它，服务会拒绝启动。
- `ADMIN_INITIAL_PASSWORD` 只在数据库里还没有 `admin` 时用一次，管理员创建后可以把这一行删掉。
- `.env` 里有密钥：不要发给别人，不要提交到仓库，备份时单独保管。
- **AI 功能（可选）**：要用 AI 选片，在 `.env` 里再加服务商的配置，变量名和说明见 `server/.env.example`。例如用 Claude：`SMART_CURATION_VLM_PROVIDER=anthropic` 加 `ANTHROPIC_API_KEY=...`；精选和分级环节另外按 `LLM_DEDUP_PROVIDER` 选（只支持 `openai`、`bedrock`、`dashscope`）。不配置时 AI 环节自动跳过，其他功能正常。

## 7. （可选）Python 机器学习环境

装了以后，照片分类、去重和清晰度判断会用 CLIP、DINOv2、MUSIQ 等模型。需要几 GB 磁盘，首次会从网上下载模型。**本节未在本次验证中执行。**

不装时各功能的情况（2026-12 核对）：

| 功能 | 装了本节 | 不装本节 |
|---|---|---|
| 模糊检测 | 本地算法（不依赖本节） | 同左 |
| 去重、相似分组、场景分批 | 用 DINOv2 / CLIP 向量 | 改用感知哈希等传统算法，能用但更粗 |
| **照片分类**（人物 / 动物 / 风景 / 其他） | CLIP 先分；没有结果时再试 AWS Rekognition，再由 AI 审片补分 | 先试 AWS Rekognition（需要 AWS 凭证，本指南不配置）；仍没有结果时由 AI 审片（需要 `.env` 里配置可用的 VLM，例如 DashScope）在同一次请求里分类 |
| 都不可用时 | — | 照片记为「未分类」，处理结果里单独统计，不会再冒充「其他」；精华照片和分类幻灯片只从人物、动物、风景里挑 |

本地模糊检测直接移走的照片不经过 AI 审片，会保持「未分类」。用户手动改的分类以后不会被自动处理覆盖。

```bash
cd ~/travel-album-site/server/python
python3 -m venv .venv
.venv/bin/pip install --upgrade pip
.venv/bin/pip install torch torchvision --index-url https://download.pytorch.org/whl/cpu
.venv/bin/pip install -r requirements.txt
.venv/bin/python prepare_model.py              # 导出 CLIP ONNX 模型
ls models/clip-vit-base-patch32-onnx/model.onnx
```

服务会自动使用 `server/python/.venv/bin/python`。装好后重启服务（第 8 节的 `pm2 restart travel-album`）。

## 8. 用 pm2 启动

```bash
cd ~/travel-album-site/server
pm2 start dist/index.js --name travel-album --cwd "$(pwd)"
pm2 save
sleep 5 && curl -s http://127.0.0.1:3001/api/health      # 应为 {"status":"ok"}
pm2 logs travel-album --lines 30 --nostream
```

日志里应有 `Server running` 和 `[init] admin account created from ADMIN_INITIAL_PASSWORD`。还会有一条 `SqliteError: FOREIGN KEY constraint failed ... seedDefaultAudioTracks`，这是已知问题 12k（默认背景音乐写不进去），不影响其他功能。

**开机自动启动**（容器里没有 systemd，这一步未验证）：

```bash
pm2 startup systemd -u $USER --hp $HOME
```

它会打印一行以 `sudo env PATH=...` 开头的命令，**复制那一行执行**，然后再执行一次 `pm2 save`。

## 9. 配置 nginx

```bash
sudo tee /etc/nginx/sites-available/travel-album > /dev/null <<'NGINX'
server {
    listen 80;
    server_name _;
    client_max_body_size 2g;

    location /api/ {
        proxy_pass http://127.0.0.1:3001;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_read_timeout 1800s;
        proxy_send_timeout 1800s;
        proxy_buffering off;
        proxy_request_buffering off;
    }

    location / {
        proxy_pass http://127.0.0.1:3001;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    }
}
NGINX
sudo ln -sf /etc/nginx/sites-available/travel-album /etc/nginx/sites-enabled/travel-album
sudo rm -f /etc/nginx/sites-enabled/default
sudo nginx -t && sudo systemctl reload nginx
curl -s http://127.0.0.1/api/health                    # 经过 nginx，同样应为 {"status":"ok"}
```

- `client_max_body_size 2g` 和 1800 秒超时：大视频上传、长时间处理不会被 nginx 截断。
- `X-Forwarded-For`：登录限流按真实访客地址计数（应用只信任来自本机或内网的代理）。
- 应用本身只需要被 nginx 访问。不要在防火墙或路由器上直接开放 3001 端口。

## 10. 防火墙（可选，容器里未验证）

如果机器启用了 `ufw`：

```bash
sudo ufw allow OpenSSH
sudo ufw allow 'Nginx HTTP'
sudo ufw enable
sudo ufw status
```

只在局域网里用的话，可以只允许局域网网段访问 80 端口，例如 `sudo ufw allow from 192.168.1.0/24 to any port 80`。

## 11. 首次登录和检查

用浏览器打开 `http://<这台机器的 IP>/`（本机就是 `http://127.0.0.1/`）：

1. 用 `admin` 和第 6 节设的密码登录；
2. 点右上角「+ 新建旅行」，上传几张照片和一段视频，等处理完成；
3. 「我的空间」→ 进入相册：照片能打开和切换，视频能播放，拖动进度条后能继续播放；
4. 视频卡片上点「✂ 智能剪辑」→ 勾选片段 →「合并导出」→「下载合并视频」（浏览器下载列表里有进度）→「设为展示版本」，相册里这条视频改为播放合并后的成片；
5. 用浏览器无痕窗口当访客：能看公开相册，看不到私有照片。

命令行也可以快速检查一遍（只读）：

```bash
curl -s -o /dev/null -w 'home page: %{http_code}\n' http://127.0.0.1/
curl -s -o /dev/null -w 'my trips without login: %{http_code}\n' http://127.0.0.1/api/my/trips    # 应为 401
pm2 status                                                                                      # travel-album 为 online
```

## 12. 数据在哪里、怎么备份

| 内容 | 位置 |
| --- | --- |
| 数据库（账号、相册、处理记录） | `~/travel-album-site/server/data/`（`travel-album.db` 及 `-wal`、`-shm`） |
| 照片、视频、缩略图、剪辑成片 | `~/travel-album-site/server/uploads/` |
| 配置和密钥 | `~/travel-album-site/server/.env` |
| 处理时的临时副本 | `~/travel-album-site/server/.tmp/` |

备份（建议先停服务，保证数据库文件一致）：

```bash
cd ~/travel-album-site/server
pm2 stop travel-album
BK=~/backup-$(date +%Y%m%d-%H%M%S) && mkdir -p "$BK"
cp -a data "$BK/data" && cp -a .env "$BK/env" && tar czf "$BK/uploads.tar.gz" uploads
pm2 start travel-album
ls -la "$BK"
```

`server/.tmp/` 里的文件只是处理过程中的临时副本，原文件都在 `uploads/` 里。处理流水线留下的副本目前不会自动删除（已知问题 12n），可以每天清理一次一天以前的旧副本：

```bash
( crontab -l 2>/dev/null; echo "30 4 * * * find $HOME/travel-album-site/server/.tmp -type f -mmin +1440 -delete" ) | crontab -
crontab -l
```

## 13. 以后更新版本

```bash
cd ~/travel-album-site
pm2 stop travel-album
# 先按第 12 节备份
git fetch origin <分支名>
git checkout --detach <新版本号>
```

然后重复第 4、5 节（`npm ci`、必要时 `approve` / `rebuild`、`npx tsc`、前端构建、恢复 package 文件），最后：

```bash
cd ~/travel-album-site/server && pm2 restart travel-album && sleep 5 && curl -s http://127.0.0.1:3001/api/health
```

不要用 `deploy/update.sh`：它是给 Amazon Linux 写的，会把代码重置成 `v2-smart-media` 分支，并改写 nginx 配置。

## 14. 常见问题

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 日志里 `Could not locate the bindings file`（better-sqlite3） | 原生模块没有编译（npm 拦截了安装脚本，或换过 Node 版本） | 回到第 4 节执行 `approve` 和 `rebuild`，确认 `.node` 文件存在后 `pm2 restart travel-album` |
| `npm install -g` 报 `EACCES` | 全局目录属于 root | 全局安装加 `sudo`；`pm2` 命令本身不加 |
| `[FATAL] JWT_SECRET environment variable is required in production.` | `.env` 里缺 `JWT_SECRET` | 按第 6 节补上，`pm2 restart travel-album` |
| 日志 `[init] admin account not created: ...` | `ADMIN_INITIAL_PASSWORD` 没设或少于 6 位 | 补上后 `pm2 restart travel-album` |
| 浏览器打开是 nginx 欢迎页 | 默认站点没删 | `sudo rm -f /etc/nginx/sites-enabled/default && sudo systemctl reload nginx` |
| 上传大视频报 `413` | nginx 上传大小限制 | 确认第 9 节配置里有 `client_max_body_size 2g`，`sudo nginx -t && sudo systemctl reload nginx` |
| `502 Bad Gateway` | 应用没在运行 | `pm2 status`、`pm2 logs travel-album --lines 50 --nostream` |
| 日志 `[pythonAnalyzer] UNAVAILABLE: Model file missing` | 没装第 7 节的模型 | 可以忽略（改用传统算法），或按第 7 节安装 |
| 日志 `seedDefaultAudioTracks ... FOREIGN KEY` | 已知问题 12k | 可以忽略 |
| 忘了 admin 密码 | 密码只存哈希，不能找回 | `pm2 stop travel-album`，在 `server/` 里执行 `node ../docs/tools/admin-password.js reset` 重设，再 `pm2 start travel-album` |
