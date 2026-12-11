"""RoFormer 实现选择：优先用仓库自带的 roformer_lib（旧实现在 torch 2.8 上会输出静音）。"""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

from svc_bridge.commands import vocal_mix


def test_worker_prefers_vendored_roformer_lib() -> None:
    src = Path(vocal_mix.__file__).read_text(encoding="utf-8")
    assert "bs_roformer_module.roformer_lib.bs_roformer" in src


def test_vendored_roformer_lib_is_importable() -> None:
    pytest.importorskip("rotary_embedding_torch")
    pytest.importorskip("einops")
    repo = Path(__file__).resolve().parents[2]
    upstream = repo / "vendor" / "so-vits-svc"
    if not (upstream / "bs_roformer_module" / "roformer_lib").is_dir():
        pytest.skip("没有 vendor/so-vits-svc/bs_roformer_module/roformer_lib")
    sys.path.insert(0, str(upstream))
    try:
        from bs_roformer_module.roformer_lib.bs_roformer import BSRoformer

        assert BSRoformer is not None
    finally:
        sys.path.remove(str(upstream))
