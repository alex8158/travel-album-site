# 线上部署手册（候选版本 `c207a8e`）

适用：把 `c207a8e` 部署到一台 EC2 主机（pm2 + nginx，即 `deploy/setup.sh` 装出来的那种），首次上线或在旧版本上更新都可以。Docker 部署见本文末尾。

本文所有命令都在本机隔离环境验证过（第 41 轮，证据 `travel-album-acceptance/g21/20261102T023422Z/round41-continuous/h2/`、`h3/`）。**线上主机、S3 模式下的旧签名链接（H-4）没有验证过**，部署后请按第 7 节自己检查。

## 0. 先看这三点

1. **不要直接运行 `deploy/update.sh`。** 它会把服务器代码重置到远端 `v2-smart-media` 分支，而远端这个分支现在还是旧版本 `7bf0cef`。`c207a8e` 目前只在 `acceptance/node24-4693af0-20261117` 分支上。下面第 4 节用手工命令部署 `c207a8e`。（如果你希望以后继续用 `update.sh`，需要先把 `v2-smart-media` 快进到 `c207a8e`，这一步要你批准后我再推。）
2. **Node 版本。** 推荐 Node 24（CI 和 Docker 镜像都用它）。`setup.sh` 装的是 Node 18（有的主机后来升到了 20）：`c207a8e` 在 Node 18 上本地存储模式能装能跑，但 S3 模式在 Node 18 上没测过，依赖会打印很多 `EBADENGINE` 警告。
3. **先备份再更新。** 数据库只有一个文件目录 `server/data/`，更新前完整复制一份（第 2 节）。

## 1. 开始前确认

在服务器上执行，把结果记下来（回滚时要用）：

```bash
cd /home/ec2-user/travel-album-site
git rev-parse HEAD                 # 当前线上版本
git status --short                 # 应为空；有输出说明服务器上有本地改动，先停下来确认
node -v
pm2 status
grep -E '^(STORAGE_TYPE|NODE_ENV)=' server/.env   # 只看这两项，不要把整个 .env 打出来
ls -la server/data/
```

- `server/data/travel-album.db` 不存在 → 按**首次上线**处理。
- 存在 → 按**更新**处理。

## 2. 备份（更新时必须做）

```bash
cd /home/ec2-user/travel-album-site
pm2 stop travel-album
BK=~/backup-$(date +%Y%m%d-%H%M%S) && mkdir -p "$BK"
cp -a server/data "$BK/data"            # 数据库（含 -wal / -shm）、.jwt-secret、.storage-type
cp -a server/.env "$BK/env"             # 配置（含密钥，备份目录不要外传）
git rev-parse HEAD > "$BK/previous-sha.txt"
ls -la "$BK" "$BK/data"
```

- 上传的照片和视频（`server/uploads/` 或 S3 桶）不会被更新删除或改写，不用复制；磁盘够的话也可以一起备份。
- 停服期间网站不可用，整个更新一般十几分钟以内（不含首次安装 Python 模型）。

## 3. 升级 Node（推荐，可跳过）

Amazon Linux 2023：

```bash
pm2 stop travel-album                                # 先停服务（第 2 节已停可跳过）
curl -fsSL https://rpm.nodesource.com/setup_24.x | sudo bash -
sudo dnf clean all && sudo dnf makecache
sudo dnf upgrade -y nodejs                           # 已装旧版 nodejs 时，install 会提示 "already installed" 而不升级，要用 upgrade
sudo dnf install -y gcc-c++ make python3             # better-sqlite3 在 Node 24 上要从源码编译，需要编译工具
node -v                                              # 应为 v24.x
sudo npm install -g pm2                              # 全局安装要 sudo（否则 EACCES：/usr/lib/node_modules 属于 root）
pm2 update                                           # 不加 sudo：让 ec2-user 的 pm2 守护进程改用新版 Node
```

如果 `upgrade` 之后 `node -v` 仍是旧版本：先看 `dnf list --showduplicates nodejs` 里有没有 24.x。有的话执行 `sudo dnf remove -y nodejs && sudo dnf install -y nodejs`，然后重新 `sudo npm install -g pm2`（删除 nodejs 会连同全局安装的 pm2 一起删掉；pm2 的进程列表在 `~/.pm2`，不受影响）。

跳过这一节就继续用 Node 18（限制见第 0 节第 2 点）。

## 4. 获取并构建 `c207a8e`

```bash
cd /home/ec2-user/travel-album-site
git fetch origin acceptance/node24-4693af0-20261117
git checkout --detach c207a8e
git log --oneline -1                                 # 应显示 c207a8e

cd server
npm ci                                               # 按锁文件安装；换过 Node 版本也靠这一步重编原生模块
npx tsc
cd ../client
npm ci
npm run build
rm -rf ../server/public && cp -r dist ../server/public
```

**npm 11.21 及以后会拦截依赖的安装脚本**（`npm ci` 结尾出现 `install-scripts blocked because they are not covered by allowScripts`）。这时 better-sqlite3、bcrypt、sharp 的原生模块没有装好，服务启动会报 `Could not locate the bindings file`。处理：

```bash
cd /home/ec2-user/travel-album-site/server
npm install-scripts approve bcrypt better-sqlite3 sharp esbuild
npm rebuild bcrypt better-sqlite3 sharp esbuild
ls node_modules/better-sqlite3/build/Release/better_sqlite3.node    # 应存在
cd ../client
npm install-scripts approve esbuild
npm rebuild esbuild
npm run build && rm -rf ../server/public && cp -r dist ../server/public
cd .. && git checkout -- server/package.json client/package.json server/package-lock.json client/package-lock.json
# approve / rebuild 会改写 package.json 和锁文件；模块已编译好，恢复原文件保持代码与 c207a8e 一致
git status --short    # 只剩 ?? server/python/.venv/（Python 环境，正常，不要删）
```

Python 机器学习环境（`server/python/.venv`）不用动；没有它时去重和模糊检测会自动改用传统算法，照片分类则依次改用 AWS Rekognition（有凭证时）和 AI 审片，都没有结果时记为「未分类」（见 `docs/deploy-ubuntu-24.04.md` 第 7 节）。

## 5. 配置 `server/.env`

服务启动时从 `server/.env` 读取配置。用编辑器修改，确认有这些行（值不要发到聊天或提交到仓库）：

```bash
NODE_ENV=production
JWT_SECRET=<一串随机值>              # 新生成：openssl rand -hex 32
STORAGE_TYPE=local                   # 或 s3，见第 8 节
```

- **`JWT_SECRET`**：已有值就保持不变；以前没有这一行（旧版用 `server/data/.jwt-secret` 文件），新加以后所有人需要重新登录一次。`NODE_ENV=production` 时缺少它服务会拒绝启动。
- **首次上线**再加一行 `ADMIN_INITIAL_PASSWORD=<本实例专属密码，至少 6 位>`。没有它不会创建管理员。管理员创建后这行不再起作用，可以删掉。
- **更新**时不需要 `ADMIN_INITIAL_PASSWORD`：旧库里已有 `admin`，密码保持旧值（旧版内置默认密码），第 6 节会改掉。
- AI 功能需要的密钥（DashScope / Anthropic / Bedrock / OpenAI）按 `server/.env.example` 的说明配置；不配置时 AI 环节会跳过，其余功能正常。

## 6. 启动

```bash
cd /home/ec2-user/travel-album-site/server
pm2 delete travel-album 2>/dev/null || true
pm2 start dist/index.js --name travel-album --cwd "$(pwd)"
pm2 save
sleep 5 && curl -s http://127.0.0.1:3001/api/health     # 应为 {"status":"ok"}
pm2 logs travel-album --lines 40 --nostream
```

日志里应能看到 `Server running`。需要留意的行：

| 日志 | 含义 | 处理 |
| --- | --- | --- |
| `[FATAL] JWT_SECRET environment variable is required in production.` | `.env` 缺 `JWT_SECRET` | 补上后 `pm2 restart travel-album` |
| `[init] admin account created from ADMIN_INITIAL_PASSWORD` | 首次上线，管理员已创建 | 正常 |
| `[init] admin account not created: ...` | 首次上线但变量没设好 | 按提示补上后重启 |
| `SqliteError: FOREIGN KEY constraint failed ... seedDefaultAudioTracks` | 已知问题 12k：默认背景音乐写不进去 | 不影响其他功能，可忽略 |

**忘了 admin 密码时**（密码只以 bcrypt 哈希保存，原密码无法找回，只能检查或重设）：在第 4 节构建完成、服务停着的时候，在 `server/` 目录里用 `docs/tools/admin-password.js`：

```bash
cd /home/ec2-user/travel-album-site/server
curl -fsSLo /tmp/admin-password.js https://raw.githubusercontent.com/alex8158/travel-album-site/acceptance/node24-4693af0-20261117/docs/tools/admin-password.js
node /tmp/admin-password.js check    # 只回答 admin 是否仍是旧版内置默认密码，不打印密码
node /tmp/admin-password.js reset    # 需要时：输入两次新密码（不显示），直接写入数据库
```

`check` 说「STILL uses」：用旧默认密码登录（值在 `server/src/services/userService.ts` 的 `HISTORICAL_DEFAULT_ADMIN_PASSWORD`），再按下面改掉；说「does NOT use」又想不起来：用 `reset`。先完成第 2 节的备份。

**管理员密码（更新时必须做）**：旧库里的 `admin` 如果还是旧版内置默认密码，对外开放前必须改掉。网页上目前没有「修改自己密码」的入口，在服务器上用接口改（密码只在终端里输入，不会显示，也不进 shell 历史）：

```bash
read -s -p "旧密码: " OLD && echo && read -s -p "新密码(至少6位): " NEW && echo
TOKEN=$(curl -s -H 'Content-Type: application/json' \
  -d "$(node -e 'console.log(JSON.stringify({username:"admin",password:process.argv[1]}))' "$OLD")" \
  http://127.0.0.1:3001/api/auth/login | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).token||""))')
curl -s -X PUT -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d "$(node -e 'console.log(JSON.stringify({oldPassword:process.argv[1],newPassword:process.argv[2]}))' "$OLD" "$NEW")" \
  http://127.0.0.1:3001/api/auth/password; echo                                  # 应返回「密码修改成功」
curl -s -o /dev/null -w '旧密码登录: %{http_code}\n' -H 'Content-Type: application/json' \
  -d "$(node -e 'console.log(JSON.stringify({username:"admin",password:process.argv[1]}))' "$OLD")" \
  http://127.0.0.1:3001/api/auth/login                                          # 应为 401
unset OLD NEW TOKEN
```

如果旧默认密码可能被别人用过，再换一个新的 `JWT_SECRET` 并 `pm2 restart travel-album`，让所有旧登录失效。

nginx 不用改：`setup.sh` / `update.sh` 写入的配置已经转发 `X-Forwarded-For`，登录限流按真实访客地址计数。

## 7. 部署后检查

浏览器（和你在 3135 上试的三项一样）：

1. 刷新后相册和封面正常显示；
2. 照片能打开、能切换；
3. 视频能播放，拖动进度条后从新位置继续播放。

再做几项权限检查（用浏览器的无痕窗口当「访客」）：

4. 访客能看公开相册，看不到设为私有的照片；
5. 另一个普通账号打不开你相册的「下载」和「编辑」；
6. 同一账号连续输错 5 次密码，第 6 次提示「尝试次数过多」（返回 429），15 分钟后恢复；
7. 上传一张照片和一个视频，处理完成后缩略图和播放正常。

全部通过后告诉我结果，我把线上复测记进交接文档。

## 8. 使用 S3 时

`.env` 里设置 `STORAGE_TYPE=s3`、`S3_BUCKET`、`S3_REGION`；在 EC2 上优先用实例角色，不要把访问密钥写进文件。桶需要：

- 阻止公开访问（照片和视频都经服务器鉴权后返回，不需要公开读）；
- CORS（浏览器直接把大视频分片传到 S3 时需要）：

```json
{
  "CORSRules": [
    { "AllowedHeaders": ["*"], "AllowedMethods": ["GET", "PUT", "POST", "HEAD"],
      "AllowedOrigins": ["https://<你的域名>"], "ExposeHeaders": ["ETag"], "MaxAgeSeconds": 3600 }
  ]
}
```

- 实例角色只给这个桶的读、写、删除和分片上传权限。

第 34 轮在真实 S3 上验证过这套配置（隔离环境）。没验证过的：旧的缩略图签名链接过期后的表现（H-4），等你确认 AWS 测试预算后再测。

## 9. 回滚

出现无法当场解决的问题时：

```bash
cd /home/ec2-user/travel-album-site
pm2 stop travel-album
git checkout --detach "$(cat ~/backup-<时间>/previous-sha.txt)"
cd server && npm ci && npx tsc && cd ../client && npm ci && npm run build && rm -rf ../server/public && cp -r dist ../server/public
cd ../server && pm2 restart travel-album
```

- **先只换代码，不恢复数据库。** 本机演练（旧版本 `f071202`、`3f0dfed`）里，旧代码在新版本迁移过的数据库上注册、登录、建相册、上传、处理、改密码、管理员操作全部正常（58/58）。这样更新后新传的照片和改动都会保留。
- 只有旧代码在这个数据库上报错时，才用第 2 节的备份恢复 `server/data`。这会丢掉更新之后写入的账号和相册记录（文件还在存储里），恢复前先联系我，把更新后的新数据导出来。
- 如果第 3 节升级了 Node 而旧版本是 Node 18 时代的代码：旧代码在 Node 24 上没测过，回滚时可能需要装回 Node 18（`setup_18.x`）再 `npm ci`。
- 演练没覆盖剪辑、合并、重新剪辑和编译产生的文件，以及 S3 模式。

## 10. Docker 部署

首次上线用 Docker 时，按 README「生产部署 → 首次管理员」和「方式一」的命令执行，要点：

```bash
export JWT_SECRET="$(openssl rand -hex 32)"
read -s ADMIN_INITIAL_PASSWORD && export ADMIN_INITIAL_PASSWORD
docker build -t travel-album:c207a8e .            # 在 c207a8e 的代码目录里
docker run -d --name travel-album --restart unless-stopped -p 127.0.0.1:3001:3001 \
  -e JWT_SECRET -e ADMIN_INITIAL_PASSWORD \
  -v travel-db:/app/server/data -v travel-data:/app/server/uploads travel-album:c207a8e
```

两个数据卷都要挂：不挂 `/app/server/data` 的话，每次重建容器都会丢掉全部账号和相册（第 41 轮实测）。前面再放 nginx 做 HTTPS 和转发。这条命令就是你在本机 3135 上试用的那种运行方式。

## 已知限制（不影响上线）

- 默认背景音乐不会出现（已知问题 12k）。
- 退出登录只清浏览器里的令牌；服务端会话吊销（G-3）在独立分支上，没进这一版。
- 精选分级每批照片可能少于 10 张（已知问题 12l），只影响 AI 精选的批次大小。
- 发布页（`release.yml`）上的 Docker 命令仍是旧的，以本文和 README 为准；`setup.sh`、`update.sh`、`deploy.yml` 仍固定 Node 18，改动方案见 `docs/release-notes-draft.md`。
