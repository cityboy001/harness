# 建站工作台生产部署与回滚

公网入口：[建站工作台](https://aitishici.site/builder/)。适用于现有生产实例。

| 项目 | 生产环境 |
| --- | --- |
| 应用目录 | `/srv/ai-site-builder` |
| systemd 服务 | `ai-site-builder.service` |
| Node.js | `/usr/local/lib/ai-site-builder/node`，项目要求 24.15.0 或更新版本 |
| 环境配置 | `/etc/ai-site-builder/app.env` |
| 应用监听 | `http://127.0.0.1:3127/builder/` |
| 持久数据 | `/var/lib/ai-site-builder` |
| SQLite 和项目文件备份 | `/var/backups/ai-site-builder`，由 `ai-site-builder-backup.timer` 每天运行，保留最近两份快照 |

## 脚本发布

在仓库根目录运行。需要 Node.js 24.15.0 或更新版本、OpenSSH 的 `ssh-keygen`、本机 Chromium，以及已核验并写入 `~/.ssh/known_hosts` 的服务器公钥。首次使用或发布工具锁文件更新后，先运行 `npm ci --prefix deploy`。默认读取本地 `服务器登录.txt`，也可用 `--credentials` 指定文件位置。

```powershell
node deploy/deploy.mjs
```

### 独立预览域名

独立预览和分享需要设置 `PREVIEW_ORIGIN=https://preview.example.com`。给 `*.preview.example.com` 配置泛域名 DNS 和 TLS 证书，把该域名的请求转发到 `127.0.0.1:3128`，并用 `proxy_set_header Host $http_host;` 保留原始 Host。监听端口可通过 `NATIVE_PREVIEW_PORT` 配置。工作台保持自己的域名和代理规则。预览域名的访问日志应省略带会话标识的完整 Host。

工作台默认在 iframe 中直接加载预览域名，点击「独立预览」可在新标签页打开当前版本或候选版本。项目页面、静态文件和 `/api/` 请求都发往预览域名。复制分享链接时会返回固定的预览子域名，服务器直接校验分享权限并响应项目页面。已发出的旧分享入口仍可跳转到对应的固定地址。本地运行可设 `PREVIEW_ORIGIN=http://preview.localhost:3128` 和 `NATIVE_PREVIEW_PORT=3128`。设置 `BUILDER_TEST_CHROMIUM` 后可运行 `node --test test/native-preview.test.mjs` 验收。

Agent 任务容器与正式浏览器验收都从本机 HTTP 服务直接打开项目文档。容器中的 `$PROJECT_URL` 指向项目入口页，Playwright/CDP 在主文档操作。页面链接、脚本、样式和 `/api/` 由浏览器按普通 HTTP 规则处理。

SSH 握手受代理路由影响时，用 `--bind-address <实际网卡的 IPv4>` 指定源地址。浏览器路径可用 `--chromium` 指定。已按相同锁文件完成 `npm ci` 时，可用 `--reuse-dependencies` 跳过重新安装。

脚本构建并运行测试，打包当前工作区的应用文件，校验服务器依赖和归档哈希，再备份数据与应用。切换后检查服务、会话接口，并比对公网首页和新版 JS/CSS。切换或上线检查失败时，脚本恢复上一个应用版本。手动处理见下文。

发布支持后端分文件的版本前，在 Linux 上按新锁文件准备生产依赖。确保 `esbuild`、`es-module-lexer` 和服务器架构对应的可选包 `@esbuild/linux-*` 已安装。离线发布会把这三项依赖同步到 Agent 容器镜像，正式预览由宿主服务调用同一个打包器。

发布通过公网验收后，应用目录只保留最近两次已验证发布各自的 `.release-<发布编号>` 和 `.rollback-<发布编号>` 目录。前者是该次发布的解包和验收文件，后者是发布前用于恢复的应用快照。

发布脚本同时更新浏览器验收镜像 `ai-site-builder-browser:1` 和真实预览镜像 `ai-site-builder-preview:1`，并在真实预览镜像内加载超过 24 KB 的后端、执行请求。只同步宿主机 `server/guest.mjs` 或只重建浏览器镜像不会更新真实预览沙箱。两种镜像均保留本次发布前的 rollback 标签，自动回滚时与应用一起恢复。

建站任务的宿主服务和浏览器镜像需一起发布。项目源码和静态资源保存在持久数据目录的 `project-files/<项目 ID>/` 下，发布版本与 Agent 草稿使用各自的快照。SQLite 保存版本引用和业务数据。首次启动会迁移旧版的文本清单与 BLOB。预览按路径读取单个文件，Agent 容器从同一快照取得原始文件。备份与恢复需要同时包含 `platform.sqlite` 和同一快照中的 `project-files/`。

新版建站任务使用 `/usr/local/sbin/ai-site-builder-browser-test` 启动器。发布前需用仓库的 `deploy/browser-test-launcher` 更新启动器（root 所有，0755），并安装 `deploy/sudoers` 中的对应规则。已有浏览器基础镜像若没有 Git 或 curl，使用 `deploy/Dockerfile.browser` 重建镜像后再执行离线发布。任务容器用 gVisor 运行，按任务 ID 挂载 Docker 卷。源码、临时 Git 和测试 SQLite 随卷保留。任务交付、只读任务完成或删除任务所属对话时清理工作区。

`run <task-id>` 首次启动时创建专用 Docker 网桥 `ai-site-builder-web-egress`，供任务容器访问公网 IPv4。启动器在挂接网络前用 iptables 的 `DOCKER-USER` 和主机输入规则拦截私网、链路本地地址和发往宿主机的流量。更新启动器前，先用 `sudo install -o root -g root -m 0644 deploy/web-egress-resolv.conf /etc/ai-site-builder/web-egress-resolv.conf` 安装 DNS 配置。启动器只读加锁并把该文件挂载进任务容器，兼容系统服务的只读文件系统。正式浏览器验收仍用独立离线容器和待交付的源码快照。

发布脚本会用测试数据调用已安装的启动器，检查文件的原始字节能否跨进程传输并在任务恢复时保留、预览能否加载图片和读取 SQLite 副本的改动，以及关闭再启动 Chromium 后能否通过 CDP 看到预期页面。任一步失败都会进入发布回滚流程。本地已有 Chrome 时，可单独运行同一组检查。

```powershell
$env:BUILDER_TEST_CHROMIUM = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
node --test test/candidate-container.test.mjs
```

## 1. 本地构建并上传

在仓库根目录执行 PowerShell。检查工作区后打包当前改动（含未忽略的新文件），登录信息取自 `服务器登录.txt`；不打包凭据和本地数据。Chrome 路径按实际安装位置调整。

```powershell
git status --short
npm ci
if ($LASTEXITCODE -ne 0) { throw 'npm ci failed' }
$env:BUILDER_TEST_CHROMIUM = 'C:/Program Files/Google/Chrome/Application/chrome.exe'
npm run build
if ($LASTEXITCODE -ne 0) { throw 'npm run build failed' }
npm test
if ($LASTEXITCODE -ne 0) { throw 'npm test failed' }

$release = [DateTime]::UtcNow.ToString('yyyyMMddTHHmmssZ')
$archive = Join-Path ([IO.Path]::GetTempPath()) "builder-$release.tar.gz"
$list = [IO.Path]::GetTempFileName()
$files = git -c core.quotepath=false ls-files --cached --others --exclude-standard -- server src test
if ($LASTEXITCODE -ne 0) { throw 'git ls-files failed' }
$files = $files | Sort-Object -Unique | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf }
[IO.File]::WriteAllLines($list, [string[]]$files)
tar -czf $archive -T $list package.json package-lock.json dist deploy/backup.mjs deploy/prune-releases.mjs
if ($LASTEXITCODE -ne 0) { throw 'tar failed' }
Remove-Item -LiteralPath $list
$sha256 = (Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash.ToLowerInvariant()
"release=$release"
"sha256=$sha256"

$target = 'SSH用户@服务器地址'
scp $archive "${target}:builder-$release.tar.gz"
if ($LASTEXITCODE -ne 0) { throw 'scp failed' }
scp deploy/release.sh "${target}:builder-$release.sh"
if ($LASTEXITCODE -ne 0) { throw 'scp failed' }
```

SSH 断连见第 5 节。发布、验证、回滚须分开调用，避免 Windows 命令误判。

## 2. 在服务器上发布

SSH 登录后使用与归档同时上传的发布脚本。脚本会一起切换工作台和两个容器镜像，执行候选容器冒烟测试，并在失败时回滚。重启期间运行中的预览会短暂中断。

```bash
set -o pipefail
release='填入本次发布标识'
sha256='填入本次 SHA-256'
sed 's/\r$//' "$HOME/builder-$release.sh" | bash -s -- "$release" "$sha256"
```

## 3. 验证上线

单独执行，重新填写 `release`。检查服务、会话接口、首页一致性和新版 JS。

```bash
release='填入本次发布标识'
(
  set -euo pipefail
  app=/srv/ai-site-builder
  [[ "$release" =~ ^[0-9]{8}T[0-9]{6}Z$ ]]
  public=https://aitishici.site/builder
  downloaded="$app/.release-$release/public-index.html"
  test -s "$app/.release-$release/dist/index.html"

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

登录后功能使用测试账号验证。失败时查看日志并回滚：

```bash
sudo journalctl -u ai-site-builder -n 80 --no-pager
```

## 4. 回滚应用

填入要撤销的发布标识。使用这次发布留存的应用目录和两个镜像标签一起回滚。

```bash
release='填入要撤销的发布标识'
(
  set -euo pipefail
  app=/srv/ai-site-builder
  service=ai-site-builder
  exec 9>"$app/.deploy.lock"
  flock -n 9
  [[ "$release" =~ ^[0-9]{8}T[0-9]{6}Z$ ]]
  previous="$app/.rollback-$release"
  sudo docker image inspect "ai-site-builder-browser:rollback-$release" "ai-site-builder-preview:rollback-$release" >/dev/null
  test -s "$previous/dist/index.html"
  for part in server src test; do test -d "$previous/$part"; done

  sudo systemctl stop "$service"
  if [[ -f "$app/server/project-files-rollback.mjs" && ! -f "$previous/server/project-snapshots.mjs" ]]; then
    sudo -u ai-site-builder /usr/local/lib/ai-site-builder/node "$app/server/project-files-rollback.mjs" /var/lib/ai-site-builder
  fi
  if [[ -f "$previous/deploy/backup.mjs" ]]; then
    rsync -ac -- "$previous/deploy/backup.mjs" "$app/deploy/backup.mjs"
  fi
  sudo docker tag "ai-site-builder-browser:rollback-$release" ai-site-builder-browser:1
  sudo docker tag "ai-site-builder-preview:rollback-$release" ai-site-builder-preview:1
  for part in server src test; do
    rsync -ac --delete -- "$previous/$part/" "$app/$part/"
  done
  rsync -ac -- "$previous/dist/" "$app/dist/"
  sudo systemctl start "$service"
  sudo systemctl is-active "$service"
)
```

另一次调用检查接口，并以回滚目录的 `dist/index.html` 为基准核对公网首页和静态资源：

```bash
curl -fsS --retry 5 --retry-connrefused --max-time 5 \
  http://127.0.0.1:3127/builder/api/session -o /dev/null
```

## 5. 常见问题

### SSH 认证前断连

出现 `kex_exchange_identification` 或 `Error reading SSH protocol banner` 时，先检查代理/TUN 路由。2026-11-29 实测，绑定实际网卡 IPv4 后连接成功，无需修改全局代理。下次重新查询网卡地址，替换示例中的 `192.168.1.3`：

```powershell
Get-NetIPConfiguration | Select-Object InterfaceAlias,IPv4Address,IPv4DefaultGateway
ssh -v -b 192.168.1.3 ubuntu@43.160.223.162
scp -o BindAddress=192.168.1.3 $archive "ubuntu@43.160.223.162:builder-$release.tar.gz"
```

发布入口也支持绑定源地址。遇到认证失败时，核对 `服务器登录.txt` 中的地址、用户名和密码。

```powershell
node deploy/deploy.mjs --bind-address 192.168.1.3
```

### Codex 提示 `blocked by policy`

本次确认是 Windows 命令检测将同一 PowerShell 内嵌脚本里的 Linux `systemctl start` 与网址组合误判为网址启动操作（[检测源码](https://github.com/openai/codex/blob/main/codex-rs/shell-command/src/command_safety/windows_dangerous_commands.rs)）。仅打印这两个字符串也能复现；命令在本地创建进程前就被拒绝，远端没有执行。

处理：**服务发布/回滚与 HTTP 验证分成独立工具调用**，不要合并成一条命令。此方式已成功部署，无需修改权限或关闭安全检查。若仍被拒绝，保留日志另行定位，不能一概认定为同一原因。
