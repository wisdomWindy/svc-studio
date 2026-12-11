# 下载并缓存 ffmpeg（内置到安装包）
# 用法：powershell -File scripts/fetch-ffmpeg.ps1
param(
  [string]$CacheDir = "assets/bin",
  [string]$Url = "https://www.gyan.dev/ffmpeg/builds/ffmpeg-release-essentials.zip"
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root
New-Item -ItemType Directory -Force -Path $CacheDir | Out-Null
$target = Join-Path $CacheDir "ffmpeg.exe"

if (Test-Path $target) {
  Write-Host "已存在：$target（$([math]::Round((Get-Item $target).Length / 1MB, 1)) MB）"
  exit 0
}

# 本机 PATH 上已有就直接复用，省一次 80MB 下载
$onPath = Get-Command ffmpeg -ErrorAction SilentlyContinue
if ($onPath) {
  Copy-Item $onPath.Source $target -Force
  Write-Host "复用本机 ffmpeg：$($onPath.Source)"
  exit 0
}

# GitHub 发布资产最稳；gyan.dev 经常 503，而且它带 Retry-After: 600，
# curl 的 --retry 会按它睡 10 分钟一次（CI 曾因此卡 20+ 分钟）。
$fallback = "https://github.com/BtbN/FFmpeg-Builds/releases/latest/download/ffmpeg-master-latest-win64-gpl.zip"
$sources = @($fallback, $Url)
$zip = Join-Path $env:TEMP ("ffmpeg-" + [guid]::NewGuid().ToString("N") + ".zip")
$downloaded = $false
foreach ($src in $sources) {
  for ($attempt = 1; $attempt -le 2; $attempt++) {
    if (Test-Path $zip) { Remove-Item $zip -Force }
    Write-Host "下载 ffmpeg（约 80MB，第 $attempt 次）：$src"
    # 不用 --retry / -C -：既避免被 Retry-After 拖到 600 秒，也避免把上一次
    # 失败留下的半截 zip 续传成坏包（本地就踩过 416/corrupt）。
    & curl.exe -L --fail --connect-timeout 20 --max-time 480 -o $zip $src
    if ($LASTEXITCODE -eq 0 -and (Test-Path $zip) -and (Get-Item $zip).Length -gt 10MB) {
      $downloaded = $true
      break
    }
    Start-Sleep -Seconds 5
  }
  if ($downloaded) { break }
  Write-Host "  该源失败，换下一个"
}
if (-not $downloaded) { throw "ffmpeg 下载失败（所有镜像均不可用）" }

$extract = Join-Path $env:TEMP "ffmpeg-extract"
if (Test-Path $extract) { Remove-Item -Recurse -Force $extract }
try {
  Expand-Archive -Path $zip -DestinationPath $extract -Force
} catch {
  throw "ffmpeg 压缩包损坏（$zip）：$($_.Exception.Message)"
}
$exe = Get-ChildItem -Path $extract -Recurse -Filter "ffmpeg.exe" | Select-Object -First 1
if (-not $exe) { throw "压缩包里没有 ffmpeg.exe" }
Copy-Item $exe.FullName $target -Force
Remove-Item -Recurse -Force $extract
Remove-Item $zip -Force
Write-Host "完成：$target（$([math]::Round((Get-Item $target).Length / 1MB, 1)) MB）"
