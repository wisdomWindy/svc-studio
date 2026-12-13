"""上游扩散训练必须兼容 librosa 1.x 的 get_duration 签名。

librosa 1.0 移除了 ``get_duration(filename=...)``，只保留 ``path=``；
扩散训练在数据加载阶段会直接 TypeError（现场：训练扩散模型 5 秒失败 SVC-5004）。
"""

from __future__ import annotations

from pathlib import Path

REPO = Path(__file__).resolve().parents[3]
LOADER = REPO / "vendor" / "so-vits-svc" / "diffusion" / "data_loaders.py"


def test_diffusion_loader_uses_librosa_1x_api() -> None:
    assert LOADER.is_file(), f"找不到 {LOADER}"
    text = LOADER.read_text(encoding="utf-8")
    assert "librosa.get_duration(path" in text, "扩散数据加载必须用 librosa 1.x 的 path= 参数"
    assert "except TypeError" in text, "需要保留旧版 librosa 的 filename= 兜底"
