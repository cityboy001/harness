# 建站工作台生产部署与回滚

适用于已安装 systemd、Caddy 和 Docker 沙箱的现有生产实例。公网入口为 [建站工作台](https://aitishici.site/builder/)。

| 项目 | 生产环境 |
| --- | --- |
| 应用目录 | `/srv/ai-site-builder` |
| systemd 服务 | `ai-site-builder.service` |
| Node.js | `/usr/local/lib/ai-site-builder/node`，项目要求 24.15.0 或更新版本 |
| 环境配置 | `/etc/ai-site-builder/app.env` |
| 应用监听 | `http://127.0.0.1:3127/builder/` |
| 持久数据 | `/var/lib/ai-site-builder` |
| SQLite 快照 | `/var/backups/ai-site-builder`，由 `ai-site-builder-backup.timer` 每天运行 |

## 1. 本地构建并上传

在仓库根目录用 PowerShell 执行。部署包取自当前工作区，包含 `server/`、`src/` 和 `test/` 下 Git 已跟踪及未忽略的新文件。先检查 `git status --short`，确认改动都属于本次发布。使用本地保存的 SSH 登录信息，`服务器登录.txt`、`.env` 和本地数据均在打包范围之外。

```powershell
git status --short
npm ci
if ($LASTEXITCODE -ne 0) { throw 'npm ci failed' }
npm test
if ($LASTEXITCODE -ne 0) { throw 'npm test failed' }
npm run build
if ($LASTEXITCODE -ne 0) { throw 'npm run build failed' }

$release = [DateTime]::UtcNow.ToString('yyyyMMddTHHmmssZ')
$archive = Join-Path ([IO.Path]::GetTempPath()) "builder-$release.tar.gz"
$list = [IO.Path]::GetTempFileName()
$files = git -c core.quotepath=false ls-files --cached --others --exclude-standard -- server src test
if ($LASTEXITCODE -ne 0) { throw 'git ls-files failed' }
$files = $files | Sort-Object -Unique | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf }
[IO.File]::WriteAllLines($list, [string[]]$files)
tar -czf $archive -T $list package.json package-lock.json dist
if ($LASTEXITCODE -ne 0) { throw 'tar failed' }
Remove-Item -LiteralPath $list
$sha256 = (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant()
"release=$release"
"sha256=$sha256"

$target = 'SSH用户@服务器地址'
scp $archive "${target}:builder-$release.tar.gz"
if ($LASTEXITCODE -ne 0) { throw 'scp failed' }
```

测试输出中带 `Set BUILDER_TEST_CHROMIUM` 的用例需要设置该变量后重跑。遇到 SSH 在身份验证前断开时，可先运行 `ssh -v` 检查握手，再核对本机代理或 VPN 的路由以及服务器的 SSH 端口。

## 2. 在服务器上发布

通过 SSH 登录后，在 Bash 中填写上一节输出的 `release` 和 `sha256`。这套命令适用于生产依赖清单一致的代码更新。若任一 `cmp` 失败，先用满足项目版本要求的 Node.js 和 npm 在 Linux 暂存目录安装并验证新依赖，再把 `node_modules` 纳入发布和回滚。若变更涉及 `deploy/` 下的 unit、启动器、sudoers 或镜像，按对应文件安排服务器侧更新。

```bash
release='填入本次发布标识'
sha256='填入本次 SHA-256'
(
  set -euo pipefail
  [[ "$release" =~ ^[0-9]{8}T[0-9]{6}Z$ ]]
  app=/srv/ai-site-builder
  archive="$HOME/builder-$release.tar.gz"
  stage="$app/.release-$release"
  previous="$app/.rollback-$release"
  runtime=/usr/local/lib/ai-site-builder/node
  service=ai-site-builder

  exec 9>"$app/.deploy.lock"
  flock -n 9
  printf '%s  %s\n' "$sha256" "$archive" | sha256sum -c
  mkdir "$stage"
  tar -xzf "$archive" -C "$stage"
  for manifest in package.json package-lock.json; do
    cmp <(sed 's/\r$//' "$stage/$manifest") <(sed 's/\r$//' "$app/$manifest")
  done
  test -s "$stage/dist/index.html"
  ln -s "$app/node_modules" "$stage/node_modules"
  "$runtime" -e 'import(process.argv[1])' "$stage/server/app.mjs"

  sudo systemctl start ai-site-builder-backup.service
  mkdir -m 700 "$previous"
  cd "$app"
  cp -a -- server src test dist "$previous/"
  printf '回滚目录 %s\n' "$previous"

  sudo systemctl stop "$service"
  for part in server src test; do
    rsync -ac --delete -- "$stage/$part/" "$app/$part/"
  done
  rsync -ac -- "$stage/dist/" "$app/dist/"
  sudo systemctl start "$service"
)
```

服务停止期间会有短暂中断，运行中的预览容器会在服务启动时清理。发布保留旧的带哈希静态资源，已打开页面仍可加载上一版本的分块。现有备份服务会保存平台 SQLite、符合条件的预览 SQLite 和凭据密钥。变更若迁移其他持久数据，发布前也应备份相应文件。

## 3. 验证上线

在服务器上检查服务、会话接口和公网响应。公网首页须与本次构建一致，并能加载该首页引用的新版 JS。

```bash
(
  set -euo pipefail
  app=/srv/ai-site-builder
  public=https://aitishici.site/builder
  downloaded=$(mktemp)
  trap 'rm -f -- "$downloaded"' EXIT

  exec 9>"$app/.deploy.lock"
  flock -n 9
  sudo systemctl is-active ai-site-builder
  curl -fsS --retry 5 --retry-connrefused --max-time 5 \
    http://127.0.0.1:3127/builder/api/session -o /dev/null
  curl -fsS --max-time 10 -H 'Cache-Control: no-cache' "$public/" -o "$downloaded"
  cmp "$downloaded" "$app/.release-$release/dist/index.html"
  asset=$(sed -n 's/.*src="\.\/\(assets\/index-[^"]*\.js\)".*/\1/p' "$downloaded")
  test -n "$asset"
  curl -fsS --max-time 10 "$public/$asset" -o /dev/null
  curl -fsS --max-time 10 "$public/api/session" -o /dev/null
)
```

若更新涉及登录后的功能，再使用测试账号验证对应操作。若启动或检查失败，查看当次服务日志，并执行回滚。

```bash
sudo journalctl -u ai-site-builder -n 80 --no-pager
```

## 4. 回滚应用

在服务器上将 `previous` 设为发布时打印的回滚目录。应用回滚保留当前业务数据。只有在另行确认数据恢复范围和影响后，才从 SQLite 快照恢复数据。

```bash
previous='/srv/ai-site-builder/.rollback-填入发布标识'
(
  set -euo pipefail
  app=/srv/ai-site-builder
  service=ai-site-builder
  exec 9>"$app/.deploy.lock"
  flock -n 9
  [[ "$previous" == "$app"/.rollback-* ]]
  test -s "$previous/dist/index.html"
  for part in server src test; do test -d "$previous/$part"; done

  sudo systemctl stop "$service"
  for part in server src test; do
    rsync -ac --delete -- "$previous/$part/" "$app/$part/"
  done
  rsync -ac -- "$previous/dist/" "$app/dist/"
  sudo systemctl start "$service"
  sudo systemctl is-active "$service"
  curl -fsS --retry 5 --retry-connrefused --max-time 5 \
    http://127.0.0.1:3127/builder/api/session -o /dev/null
)
```

回滚后，以回滚目录的 `dist/index.html` 为基准重新验证公网首页和静态资源。
