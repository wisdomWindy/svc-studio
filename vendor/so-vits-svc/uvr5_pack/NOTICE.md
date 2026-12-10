# uvr5_pack（第三方，随安装包分发）

来源：RVC（Retrieval-based-Voice-Conversion-WebUI）的 `uvr5_pack`，经整合包 `SO-VITS-SVC4.8.1` 原样带入。

用途：`worker/svc_bridge/commands/uvr_clean.py` 的「去混响 / 去和声 / 降噪」与 VR 架构人声分离，
依赖 `lib_v5` 的网络定义、`modelparams/*.json` 频带参数与 `utils.py` 推理封装。

许可：MIT（上游 RVC 项目）。本目录仅保留代码与参数 JSON，不含任何模型权重；
清洗模型（DeEcho-DeReverb / 6_HP-Karaoke-UVR / DeNoise，约 455 MB）随运行时一起分发
（`scripts/build-runtime.ps1` 打进 `<runtime>/uvr5_models`），首次启动下载运行时即到位。

注意：
- 该目录必须出现在 `resources/upstream/uvr5_pack`（安装后），否则清洗会报
  `RuntimeError: 缺少 uvr5_pack`。`scripts/stage-runtime.ps1` 从 `vendor/so-vits-svc/` 复制整棵树，因此保存两份。
- 不要往这里放 `__pycache__` 或模型文件。
