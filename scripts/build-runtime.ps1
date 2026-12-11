# 构建 GPU 运行时（Python 3.13 + torch 2.8 cu128 + fairseq-fixed）
param([switch]$DryRun)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

# 前置检查：磁盘与网络工具
$freeGb = [math]::Round((Get-PSDrive -Name ([System.IO.Path]::GetPathRoot($root).TrimEnd(":\"))).Free / 1GB, 1)
if (-not $DryRun -and $freeGb -lt 12) {
  throw "磁盘剩余 $freeGb GB，构建运行时需要至少 12GB（下载 4GB + 解压 7.6GB）"
}
if (-not (Get-Command curl.exe -ErrorAction SilentlyContinue)) {
  throw "找不到 curl.exe；Windows 10 1803+ 自带，请确认系统版本"
}

$out = "runtime"
$pyVer = "3.13.7"
$embedUrl = "https://mirrors.huaweicloud.com/python/$pyVer/python-$pyVer-embed-amd64.zip"
# PyPI 索引：**官方优先**（GitHub 托管 runner 在境外，清华镜像常超时/空索引），
# 失败后回落清华镜像。可用 SVCSTUDIO_PIP_INDEX 覆盖（分号分隔多个源）。
if ($env:SVCSTUDIO_PIP_INDEX) {
  $pipIndexes = $env:SVCSTUDIO_PIP_INDEX -split ";"
} else {
  $pipIndexes = @("https://pypi.org/simple", "https://pypi.tuna.tsinghua.edu.cn/simple")
}
$trustedHosts = @("--trusted-host", "pypi.org", "--trusted-host", "files.pythonhosted.org", "--trusted-host", "pypi.tuna.tsinghua.edu.cn")

function Invoke-PipInstall {
  param(
    [string[]]$PipArgs,
    [string]$Label
  )
  foreach ($idx in $pipIndexes) {
    Write-Host "    pip install -i $idx  [$Label]"
    & $python -m pip install --no-warn-script-location --retries 10 --timeout 60 @trustedHosts -i $idx @PipArgs
    if ($LASTEXITCODE -eq 0) { return }
    Write-Host "    源 $idx 失败，换下一个源重试" -ForegroundColor Yellow
  }
  throw "$Label 失败（已尝试：$($pipIndexes -join ' , ')）"
}
$wheelDir = Join-Path $env:TEMP "svcstudio-wheels"
New-Item -ItemType Directory -Force -Path $wheelDir | Out-Null
$torchWheelUrl = "https://mirror.sjtu.edu.cn/pytorch-wheels/cu128/torch-2.8.0%2Bcu128-cp313-cp313-win_amd64.whl"
$audioWheelUrl = "https://mirror.sjtu.edu.cn/pytorch-wheels/cu128/torchaudio-2.8.0%2Bcu128-cp313-cp313-win_amd64.whl"

if ($DryRun) {
  Write-Host "计划：下载 Python 3.13.7 embeddable + torch 2.8.0+cu128（3.3GB）+ 依赖 + fairseq-fixed" -ForegroundColor Cyan
  Write-Host "     仓库根目录：$root"
  Write-Host "     输出目录：$(Join-Path $root $out)；预计 7.6GB；耗时 5–10 分钟"
  Write-Host "     磁盘剩余：$freeGb GB（需要 ≥12GB）"
  Write-Host "DryRun 完成：未下载、未写入。" -ForegroundColor Green
  exit 0
}

Write-Host "==> 准备目录"
if (Test-Path $out) { Remove-Item -Recurse -Force $out }
New-Item -ItemType Directory -Force -Path $out | Out-Null

Write-Host "==> 下载 Python $pyVer embeddable"
$zip = Join-Path $out "python-embed.zip"
& curl.exe -L --fail --silent --show-error -o $zip $embedUrl
if ($LASTEXITCODE -ne 0) { throw "下载 Python 失败" }
Expand-Archive -Path $zip -DestinationPath $out -Force
Remove-Item $zip

$pth = Get-ChildItem $out -Filter "python*._pth" | Select-Object -First 1
if ($pth) {
  $content = Get-Content $pth.FullName
  $content = $content -replace "^#\s*import site", "import site"
  if ($content -notcontains "Lib\site-packages") { $content += "Lib\site-packages" }
  Set-Content -Path $pth.FullName -Value $content -Encoding ASCII
}

$python = Join-Path $out "python.exe"
Write-Host "==> 补齐 Python 头文件与导入库（fairseq-fixed 需要编译 C 扩展）"
$headersDone = (Join-Path $out "include\Python.h")
if (-not (Test-Path $headersDone)) {
  $nuget = Join-Path $wheelDir "python-nuget.zip"
  $nugetUrl = "https://www.nuget.org/api/v2/package/python/$pyVer"
  if (-not (Test-Path $nuget)) {
    & curl.exe -L --fail --retry 3 --retry-delay 2 -o $nuget $nugetUrl
    if ($LASTEXITCODE -ne 0) { throw "下载 Python nuget 包失败（需要 include/ 与 libs/）" }
  }
  $expand = Join-Path $wheelDir "python-nuget"
  if (Test-Path $expand) { Remove-Item -Recurse -Force $expand }
  Expand-Archive -Path $nuget -DestinationPath $expand -Force
  $tools = Join-Path $expand "tools"
  Copy-Item -Recurse -Force (Join-Path $tools "include") (Join-Path $out "include")
  Copy-Item -Recurse -Force (Join-Path $tools "libs") (Join-Path $out "libs")
  if (-not (Test-Path $headersDone)) { throw "解压后仍找不到 include\Python.h" }
  Write-Host "    已补齐 include/ 与 libs/"
}
$env:INCLUDE = Join-Path $out "include"
$env:LIB = Join-Path $out "libs"
$env:PATH = "$(Join-Path $out 'libs');$env:PATH"

Write-Host "==> 安装 pip"
$getPip = Join-Path $out "get-pip.py"
& curl.exe -L --fail --silent --show-error -o $getPip "https://bootstrap.pypa.io/get-pip.py"
$getPipOk = $false
foreach ($idx in $pipIndexes) {
  & $python $getPip --no-warn-script-location --retries 10 --timeout 60 @trustedHosts -i $idx
  if ($LASTEXITCODE -eq 0) { $getPipOk = $true; break }
  Write-Host "    get-pip 源 $idx 失败，换下一个" -ForegroundColor Yellow
}
if (-not $getPipOk) { throw "pip 安装失败（所有源都不可用）" }

# Python 3.13 不再自带 setuptools；fairseq-fixed 的构建钩子需要它
Invoke-PipInstall -PipArgs @("setuptools", "wheel") -Label "setuptools/wheel"

Write-Host "==> 准备 cu128 轮子（fairseq-fixed 构建时要 import torch，必须先装 torch）"
$torchWheel = Join-Path $wheelDir "torch-2.8.0+cu128-cp313-cp313-win_amd64.whl"
$audioWheel = Join-Path $wheelDir "torchaudio-2.8.0+cu128-cp313-cp313-win_amd64.whl"
if (-not (Test-Path $torchWheel)) {
  Write-Host "    下载 torch（约 3.3GB，断点续传，最多 5 次）"
  for ($i = 1; $i -le 5; $i++) {
    & curl.exe -L --fail --retry 5 --retry-delay 3 --retry-all-errors -C - -o $torchWheel $torchWheelUrl
    if ($LASTEXITCODE -eq 0 -and (Test-Path $torchWheel)) {
      $sizeGb = (Get-Item $torchWheel).Length / 1GB
      if ($sizeGb -gt 2.5) { Write-Host "    完成：$([math]::Round($sizeGb,2)) GB"; break }
    }
    Write-Host "    第 $i 次未完成，10 秒后续传"
    Start-Sleep -Seconds 10
  }
  if (-not (Test-Path $torchWheel)) { throw "torch 轮子下载失败" }
}
if (-not (Test-Path $audioWheel)) {
  & curl.exe -L --fail --retry 3 --retry-delay 2 -C - -o $audioWheel $audioWheelUrl
  if ($LASTEXITCODE -ne 0) { throw "torchaudio 轮子下载失败" }
}

Write-Host "==> 安装 cu128 版 torch/torchaudio"
& $python -m pip install --no-warn-script-location --no-deps --no-index --find-links $wheelDir "torch==2.8.0+cu128" "torchaudio==2.8.0+cu128"
if ($LASTEXITCODE -ne 0) { throw "cu128 torch 安装失败" }

Write-Host "==> 安装其余依赖"
# PyPI 偶发断流（IncompleteRead）：pip 自己重试不够，外层再重试并加大--retries/--timeout
$depsArgs = @("--prefer-binary",
  "numpy", "scipy", "librosa", "scikit-learn", "soundfile", "tensorboard", "faiss-cpu",
  "matplotlib", "pandas", "loguru",
  "omegaconf", "hydra-core", "tensorboardX", "demucs==4.1.0", "rich",
  "beartype", "rotary-embedding-torch", "einops", "onnxruntime")
$depsOk = $false
for ($attempt = 1; $attempt -le 3; $attempt++) {
  try {
    Invoke-PipInstall -PipArgs $depsArgs -Label "运行依赖"
    $depsOk = $true
    break
  } catch {
    Write-Host "    第 $attempt 次依赖安装失败（多为网络断流），$(20 * $attempt) 秒后重试"
    Start-Sleep -Seconds (20 * $attempt)
  }
}
if (-not $depsOk) { throw "依赖安装失败（已重试 3 次，请检查网络或镜像源）" }

Write-Host "==> 安装 fairseq-fixed"
$env:INCLUDE = Join-Path $out "include"
$env:LIB = Join-Path $out "libs"
# 优先安装预编译 wheel（含 libbleu/libnat 的 .pyd），把 C++ 编译从 CI 里彻底去掉
$installed = $false
if ($env:SVCSTUDIO_FAIRSEQ_WHEEL_URL) {
  $whl = Join-Path $wheelDir "fairseq_fixed-0.12.3.1-cp313-cp313-win_amd64.whl"
  if (-not (Test-Path $whl)) {
    Write-Host "    下载预编译 wheel"
    & curl.exe -L --fail --retry 3 --retry-delay 2 -o $whl $env:SVCSTUDIO_FAIRSEQ_WHEEL_URL
  }
  if ((Test-Path $whl) -and (Get-Item $whl).Length -gt 1MB) {
    & $python -m pip install --no-warn-script-location --no-deps --force-reinstall $whl
    if ($LASTEXITCODE -eq 0) {
      Write-Host "    补 fairseq 运行时依赖（不含 torch/torchaudio）"
      Invoke-PipInstall -PipArgs @("cffi", "cython", "regex", "sacrebleu>=1.4.12", "tqdm", "bitarray", "packaging") -Label "fairseq 依赖"
      $installed = $true
      Write-Host "    已安装预编译 wheel + 依赖"
    }
  }
}
if (-not $installed) {
  Write-Host "    回退到源码构建"
  Invoke-PipInstall -PipArgs @("--no-build-isolation", "fairseq-fixed==0.12.3.1") -Label "fairseq-fixed（源码构建）"
}

Write-Host "==> 补丁：fairseq 的 torch.load 需要 weights_only=False"
$ckpt = Join-Path $out "Lib\site-packages\fairseq\checkpoint_utils.py"
if (Test-Path $ckpt) {
  $text = Get-Content $ckpt -Raw -Encoding UTF8
  $patched = $text -replace 'torch\.load\(f, map_location=torch\.device\("cpu"\)\)', 'torch.load(f, map_location=torch.device("cpu"), weights_only=False)'
  if ($patched -ne $text) {
    [System.IO.File]::WriteAllText($ckpt, $patched, (New-Object System.Text.UTF8Encoding($false)))
    Write-Host "    checkpoint_utils.py 已打补丁"
  } else {
    Write-Host "    WARN: 未匹配到 torch.load 调用，需人工确认"
  }
} else {
  Write-Host "    WARN: 未找到 fairseq/checkpoint_utils.py"
}

# 让 svc_bridge 可导入
$pthFile = Join-Path $out "Lib\site-packages\zz_svcstudio_gpu.pth"
Set-Content -Path $pthFile -Value "..\..\worker" -Encoding ASCII

Write-Host "==> 写入 sitecustomize（修复 embeddable 隔离模式）"
$sitecustomize = @"
import os
import sys

_up = os.environ.get("SVCSTUDIO_UPSTREAM_DIR")
if _up and os.path.isdir(_up) and _up not in sys.path:
    sys.path.insert(0, _up)

# torch >= 2.6 默认 weights_only=True，老式 .tar 权重会报错；权重均为本地可信文件
try:
    import torch as _torch
    _orig_load = _torch.load
    def _load(*args, **kwargs):
        kwargs.setdefault("weights_only", False)
        return _orig_load(*args, **kwargs)
    _torch.load = _load
except Exception:
    pass
"@
[System.IO.File]::WriteAllText((Join-Path $out "Lib\site-packages\sitecustomize.py"), $sitecustomize, (New-Object System.Text.UTF8Encoding($false)))

Write-Host "==> 裁剪编译期产物（.lib / include，运行时不需要，可省约 2.6GB）"
$torchLib = Join-Path $out "Lib\site-packages\torch\lib"
if (Test-Path $torchLib) {
  Get-ChildItem $torchLib -Filter *.lib -ErrorAction SilentlyContinue | Remove-Item -Force
  Remove-Item -Recurse -Force (Join-Path $out "Lib\site-packages\torch\include") -ErrorAction SilentlyContinue
  Remove-Item -Recurse -Force (Join-Path $out "Lib\site-packages\torch\test") -ErrorAction SilentlyContinue
}

Write-Host "==> 预置 Demucs 人声分离权重（80MB，离线可用）"
$demucsDir = Join-Path $out "models\torch\hub\checkpoints"
New-Item -ItemType Directory -Force -Path $demucsDir | Out-Null
$demucsWeight = Join-Path $demucsDir "955717e8-8726e21a.th"
if (-not (Test-Path $demucsWeight)) {
  & curl.exe -L --fail --retry 3 --retry-delay 2 -C - -o $demucsWeight "https://dl.fbaipublicfiles.com/demucs/hybrid_transformer/955717e8-8726e21a.th"
  if ($LASTEXITCODE -ne 0) { throw "Demucs 权重下载失败" }
}

Write-Host "==> 复制 worker"
$dstWorker = Join-Path $out "worker"
New-Item -ItemType Directory -Force -Path $dstWorker | Out-Null
Copy-Item -Recurse -Force "services\worker\*" $dstWorker

# 清洗模型（UVR VR 架构）随运行时分发：首次启动下载运行时就把模型带到本地，
# 数据集页面不再按需下载 455MB。放 <runtime>/uvr5_models，worker 的 model_roots 会先查这里。
Write-Host "==> 预置清洗模型（去混响 / 去和声 / 降噪，约 455 MB）"
$uvrDir = Join-Path $out "uvr5_models"
New-Item -ItemType Directory -Force -Path $uvrDir | Out-Null
$uvrModels = @(
  @{
    name = "UVR-DeEcho-DeReverb.pth"
    minMb = 180
    urls = @(
      "https://hf-mirror.com/lorneluo/uvr5/resolve/main/models/VR_Models/UVR-DeEcho-DeReverb.pth",
      "https://huggingface.co/lorneluo/uvr5/resolve/main/models/VR_Models/UVR-DeEcho-DeReverb.pth"
    )
  },
  @{
    name = "6_HP-Karaoke-UVR.pth"
    minMb = 100
    urls = @(
      "https://hf-mirror.com/jaman21/uvr/resolve/main/vr/6_HP-Karaoke-UVR.pth",
      "https://huggingface.co/jaman21/uvr/resolve/main/vr/6_HP-Karaoke-UVR.pth"
    )
  },
  @{
    name = "UVR-DeNoise.pth"
    minMb = 100
    urls = @(
      "https://hf-mirror.com/jaman21/uvr/resolve/main/vr/UVR-DeNoise.pth",
      "https://huggingface.co/jaman21/uvr/resolve/main/vr/UVR-DeNoise.pth"
    )
  }
)
foreach ($model in $uvrModels) {
  $dest = Join-Path $uvrDir $model.name
  $minBytes = $model.minMb * 1MB
  if ((Test-Path $dest) -and ((Get-Item $dest).Length -ge $minBytes)) {
    Write-Host ("    {0} 已存在（{1} MB）" -f $model.name, [math]::Round((Get-Item $dest).Length / 1MB, 1))
    continue
  }
  $ok = $false
  foreach ($url in $model.urls) {
    & curl.exe -L --fail --retry 3 --retry-delay 3 -C - -o $dest $url
    if ((Test-Path $dest) -and ((Get-Item $dest).Length -ge $minBytes)) { $ok = $true; break }
  }
  if (-not $ok) { throw ("清洗模型下载失败：{0}" -f $model.name) }
  Write-Host ("    {0}：{1} MB" -f $model.name, [math]::Round((Get-Item $dest).Length / 1MB, 1))
}

Write-Host "==> 预置训练底模（vec768l12，G_0 + D_0，约 378 MB）"
$baseDir = Join-Path $out "pretrain\sovits44k\vec768l12"
New-Item -ItemType Directory -Force -Path $baseDir | Out-Null
$baseRelease = "https://github.com/wisdomWindy/svc-studio/releases/download/pretrain-sovits44k-v1"
$baseFiles = @(
  @{ name = "G_0.pth"; asset = "vec768l12__G_0.pth"; minMb = 190 },
  @{ name = "D_0.pth"; asset = "vec768l12__D_0.pth"; minMb = 170 }
)
foreach ($item in $baseFiles) {
  $dest = Join-Path $baseDir $item.name
  $minBytes = $item.minMb * 1MB
  if ((Test-Path $dest) -and ((Get-Item $dest).Length -ge $minBytes)) {
    Write-Host ("    已存在 {0}（{1} MB）" -f $item.name, [math]::Round((Get-Item $dest).Length / 1MB, 1))
    continue
  }
  & curl.exe -L --fail --retry 5 --retry-all-errors --connect-timeout 20 -C - -o $dest "$baseRelease/$($item.asset)"
  if (-not ((Test-Path $dest) -and ((Get-Item $dest).Length -ge $minBytes))) {
    throw ("训练底模下载失败：{0}" -f $item.name)
  }
  Write-Host ("    {0}：{1} MB" -f $item.name, [math]::Round((Get-Item $dest).Length / 1MB, 1))
}

Write-Host "==> 分离模型（MDX23C + BS-RoFormer，约 1.0 GB，随运行时一起分发）"
$sepDir = Join-Path $out "separator"
New-Item -ItemType Directory -Force -Path $sepDir | Out-Null
$sepFiles = @(
  @{ name = "MDX23C-8KFFT-InstVoc_HQ.ckpt"; minMb = 380; urls = @(
      "https://github.com/wisdomWindy/svc-studio/releases/download/assets-separator/MDX23C-8KFFT-InstVoc_HQ.ckpt"
    ) },
  @{ name = "model_bs_roformer_ep_368_sdr_12.9628.ckpt"; minMb = 590; urls = @(
      "https://hf-mirror.com/Politrees/UVR_resources/resolve/main/models/Roformer/BandSplit/model_bs_roformer_ep_368_sdr_12.9628.ckpt",
      "https://huggingface.co/Politrees/UVR_resources/resolve/main/models/Roformer/BandSplit/model_bs_roformer_ep_368_sdr_12.9628.ckpt"
    ) }
)
foreach ($item in $sepFiles) {
  $dest = Join-Path $sepDir $item.name
  $minBytes = $item.minMb * 1MB
  if ((Test-Path $dest) -and ((Get-Item $dest).Length -ge $minBytes)) {
    Write-Host ("    已存在 {0}（{1} MB）" -f $item.name, [math]::Round((Get-Item $dest).Length / 1MB, 1))
    continue
  }
  $ok = $false
  foreach ($url in $item.urls) {
    & curl.exe -L --fail --retry 3 --retry-delay 3 -C - -o $dest $url
    if ((Test-Path $dest) -and ((Get-Item $dest).Length -ge $minBytes)) { $ok = $true; break }
  }
  if (-not $ok) { throw ("分离模型下载失败：{0}" -f $item.name) }
  Write-Host ("    {0}：{1} MB" -f $item.name, [math]::Round((Get-Item $dest).Length / 1MB, 1))
}

Write-Host "==> 自检"
& $python -c "import torch, sys; print('python', sys.version.split()[0], 'torch', torch.__version__, 'cuda', torch.cuda.is_available()); from fairseq import checkpoint_utils; print('fairseq ok')"
if ($LASTEXITCODE -ne 0) { throw "GPU 运行时自检失败" }

$sizeGb = [math]::Round((Get-ChildItem -Recurse -File $out | Measure-Object Length -Sum).Sum / 1GB, 2)
Write-Host "==> 完成：$out（$sizeGb GB）"
Write-Host "下一步：pnpm run setup（安装权重）→ pnpm run tauri dev" -ForegroundColor Green
