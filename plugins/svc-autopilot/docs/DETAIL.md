# SVC Autopilot

把 SVC Studio 的多步流程（数据集 → 预处理 → 训练 → 推理）交给 Agent 自动编排：分析素材、按规则选参、生成候选、评分选优、交付成品与报告。

## 工具

| 工具 | 作用 |
| --- | --- |
| `svc_autopilot_plan` | 只分析不训练：`analysis.json` + `plan.json`，素材不可用直接拒绝 |
| `svc_autopilot_run` | 端到端：数据集 → 训练 → 推理 → 交付 |
| `svc_autopilot_status` | 运行状态与阶段进度 |
| `svc_autopilot_cancel` | 阶段边界取消（单实例串行） |
| `svc_autopilot_report` | 决策、候选评分、交付清单（`report.json` / `report.md`） |
| `svc_autopilot_projects` | 已有计划与运行 |

## 安装

```
npm install -g ./svc-autopilot-<version>.tgz
```

或在 DSH 中安装本仓库 `plugins/svc-autopilot` 目录。

## 只装插件（自举）

没有安装 SVC Studio 时，`plan` / `run` 会在 `autoBootstrap=true`（默认）下自动下载并校验：

| 资源 | 来源 | 大小 |
| --- | --- | --- |
| 运行时（Python + torch + worker） | App release `v0.5.5` 的 33 个分片 | 3.36 GB |
| 上游（源码 + pretrain + uvr5 分离/清洗模型） | `svc-bootstrap-v1` 的 3 个分片 | 3.1 GB |
| ffmpeg / ffprobe | `svc-bootstrap-v1` | 38.6 MB |
| 底模（按变体） | `pretrain-sovits44k-v1` | 0.3–0.4 GB |
| 清洗模型（缺失时） | `dataset ensure-models` | 455 MB |

流程：探测安装 → 未找到则下载分片并逐片 sha256 校验 → 拼接并校验整包 → 解压 → 再次探测 → doctor。

## 运行前提

插件包只包含编排代码（约 26 KB），**不含**模型与运行时。需要先安装 SVC Studio，它提供：

| 依赖 | 位置 | 大小 |
| --- | --- | --- |
| Python 运行时 + torch | `data/runtime` | ~12 GB |
| so-vits-svc 上游 | `resources/upstream` | ~1.5 GB |
| 底模权重 | `data/pretrain/sovits44k`、`nsf_hifigan` | ~1.1 GB |
| ffmpeg | `resources/bin/ffmpeg.exe` | ~105 MB |
| DNSMOS ONNX | `resources/pretrain/dnsmos` | 数 MB |

分离/清洗模型在 `weights=auto` 时由 `dataset ensure-models` 按需下载（清洗约 455 MB），失败则跳过并记 `degraded`。

## 配置

见 `lib/policy.js` 的 `DEFAULT_CONFIG`；常用项：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `dataRoot` | `~/.svcstudio` | 数据根（项目/模型/权重） |
| `runtimePython` | `<dataRoot>/runtime/python.exe` | 运行时 Python |
| `workerModule` | `<dataRoot>/worker` | `svc_bridge` 所在目录 |
| `ffmpegPath` | `ffmpeg` | ffmpeg 可执行文件 |
| `upstreamDir` | `<dataRoot>/upstream` | so-vits-svc 上游目录 |
| `qualityPreference` | `balanced` | `fast` / `balanced` / `best` |
| `maxHours` | 8 | 单次训练预算硬上限 |
| `maxCandidates` | 6 | 推理候选数上限 |
| `delivery` | `both` | `both` / `mix` / `vocals` / `flac` / `wav` |

## 启动前检查

`plan` / `run` 在动手前先跑 worker 的 `doctor`：

1. 未配置或配错的运行时路径会先按常见安装目录自动探测（`D:\program\svcstudio\SVC Studio`、`%LOCALAPPDATA%\Programs\svc-studio`、`%ProgramFiles%\SVC Studio`）；
2. 缺项时尝试自动修复：清洗模型缺失会调 `dataset ensure-models` 下载；
3. **底模权重按需下载**：`run` 会按 `plan` 选中的变体（`vec768l12` / `vol_emb` / `tiny`）从本仓库的 `pretrain-sovits44k-v1` release 下载 `G_0.pth`、`D_0.pth`，逐文件校验 sha256 与大小，已存在且校验通过则跳过；断点续传（`.part` + Range）；
4. 仍缺不可自动获取的项（运行时、ffmpeg、GPU）→ 返回 `AUT-1006`，列出每项的 `message` 与 doctor 给的 `fix`，不进入后续阶段。

## 限制

- 素材门禁：有效时长 <5 分钟、静音 >70%、削波 >5%、无人声、带宽 <2kHz、DNSMOS <1.8（1.8–2.3 需清洗复评）会被拒绝。
- 拒绝不是失败：不产生训练产物，只保留 `analysis.json` 供对照。
- 单实例串行：第二个 run 返回 `AUT-5001`。
- 取消在阶段边界生效，不强制结束子进程。
- 自动下载覆盖清洗模型与底模；运行时/ffmpeg 由 SVC Studio 安装包提供，缺了只能按 `AUT-1006` 的提示手工补齐。
- 底模下载约 1.06 GB（三个变体合计），单次 `run` 只下载所选变体（约 0.4 GB）。
