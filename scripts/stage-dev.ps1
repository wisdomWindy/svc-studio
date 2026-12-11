# 开发用：把 vendor 里的上游源码同步到 apps/desktop/src-tauri/resources/upstream
# 只做代码同步，不下载权重、不碰 separator；CI 用 stage-runtime.ps1 做完整 staging。
# 用法：powershell -NoProfile -ExecutionPolicy Bypass -File scripts/stage-dev.ps1

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

$dst = "apps/desktop/src-tauri/resources/upstream"
New-Item -ItemType Directory -Force -Path $dst | Out-Null
Copy-Item -Recurse -Force "vendor/so-vits-svc/*" $dst
Write-Host "已同步 vendor/so-vits-svc -> $dst" -ForegroundColor Green
Write-Host "提示：分离模型请放在 <数据目录>/runtime/separator（或安装目录 resources/separator）" -ForegroundColor DarkGray
