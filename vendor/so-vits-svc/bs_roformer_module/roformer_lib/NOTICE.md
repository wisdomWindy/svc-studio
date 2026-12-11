# roformer_lib（第三方，随安装包分发）

来源：Applio（`app/uvr/roformer_lib`）的 BS-RoFormer 推理实现，MIT。
用途：替换仓库里旧的 `bs_roformer_module/roformer`——旧实现在本机 PyTorch 2.8 + RTX 50 系上
会把权重跑成近似静音（人声轨 -121 dBFS），同一权重换这份实现可正常分离（人声 -25 dBFS 量级）。

只复制了 `bs_roformer.py` 与 `attend.py`；`bs_roformer.py` 对 `.pope` 的导入是可选 try/except，
运行时不带 pope/triton 也能用。模型权重不在这里（见 `<安装目录>/resources/separator/`）。
