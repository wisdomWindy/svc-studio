"""回归守卫：上游 train.py 必须把 volume（响度嵌入）搬到 GPU。

真实事故（TINY / vol_embedding 训练 0 步静默退出）：
  RuntimeError: Expected all tensors to be on the same device, but got mat1 is on cpu,
  different from other tensors on cuda:0
  at models.py:421  vol = self.emb_vol(vol[:,:,None]) ... if self.vol_embedding
上游的 eval 分支有 `volume[:1].cuda(0)`，训练分支却漏了，于是第一次前向就崩。
这个补丁写在 vendor 里（CI 会把 vendor/so-vits-svc 复制成 resources/upstream），
所以任何重新 vendor 上游的操作都可能把它冲掉——用测试盯住。
"""

from __future__ import annotations

from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
TRAIN_PY = REPO / "vendor" / "so-vits-svc" / "train.py"


def test_vendored_train_py_exists() -> None:
    assert TRAIN_PY.is_file(), f"找不到 vendored 上游训练脚本：{TRAIN_PY}"


def test_training_branch_moves_volume_to_device() -> None:
    text = TRAIN_PY.read_text(encoding="utf-8")
    assert "volume = volume.cuda(rank" in text, (
        "训练循环必须把 volume 搬到 GPU，否则 vol_embedding=true 时第一次前向就 device mismatch"
    )


def test_volume_move_is_guarded_for_none() -> None:
    """不开响度嵌入时 volume 是 None，搬运必须判空。"""
    text = TRAIN_PY.read_text(encoding="utf-8")
    idx = text.find("volume = volume.cuda(rank")
    assert idx > 0
    window = text[max(0, idx - 200) : idx]
    assert "if volume is not None" in window
