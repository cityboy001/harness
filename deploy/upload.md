# 提交并推送到两个仓库

在项目根目录用 PowerShell 操作。Gitee 和 GitHub 的发布分支都是 `master`，发布时应指向同一个提交。

| 仓库 | Git 地址 |
| --- | --- |
| Gitee（本地远程名 `origin`） | `https://gitee.com/mountIt_admin/my-harness.git` |
| GitHub | `https://github.com/cityboy001/harness.git` |

## 1. 提交改动

先检查工作区，用 `git add -- <文件路径>` 暂存本次要发布的文件。服务器登录文件、`.env`、依赖和构建产物留在本机。

```powershell
git status --short --branch
git diff
git diff --cached --stat
git diff --cached --check
git commit -m "说明本次改动"
```

## 2. 推送并核对两个仓库

如 GitHub 要求登录，使用 Git Credential Manager 提示的设备授权页和当次代码，以 `cityboy001` 完成授权。

```powershell
$githubRepo = 'https://github.com/cityboy001/harness.git'
$commit = git rev-parse HEAD
if ($LASTEXITCODE -ne 0) { throw '无法读取本地提交' }

git push origin HEAD:refs/heads/master
if ($LASTEXITCODE -ne 0) { throw 'Gitee 推送失败' }

git push $githubRepo HEAD:refs/heads/master
if ($LASTEXITCODE -ne 0) { throw 'GitHub 推送失败' }

$giteeRef = git ls-remote --exit-code origin refs/heads/master
if ($LASTEXITCODE -ne 0) { throw '无法核对 Gitee 提交' }
$githubRef = git ls-remote --exit-code $githubRepo refs/heads/master
if ($LASTEXITCODE -ne 0) { throw '无法核对 GitHub 提交' }
if (($giteeRef -split '\s+')[0] -ne $commit -or ($githubRef -split '\s+')[0] -ne $commit) {
    throw '两个远程分支尚未指向同一个本地提交'
}
"两个仓库已同步到 $commit"
```

若推送提示远程有新提交，先拉取对应分支并检查差异，合并后再推送。双仓库同步后，从该提交构建生产版本。服务器上传、上线验证和回滚见[生产部署指南](deploy.md)。
