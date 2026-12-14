"""浅扩散模型解析：训练产物是 model_<step>.pt，推理不能写死 model_0.pt。"""

from __future__ import annotations

from pathlib import Path

from svc_bridge.commands.infer import _latest_diffusion_model, _resolve_diffusion_model


def test_latest_picks_highest_step(work: Path) -> None:
    (work / "model_0.pt").write_bytes(b"x")
    (work / "model_1000.pt").write_bytes(b"x")
    (work / "model_6000.pt").write_bytes(b"x")
    (work / "config.yaml").write_text("x", encoding="utf-8")

    picked = _latest_diffusion_model(work)
    assert picked is not None and picked.name == "model_6000.pt"


def test_latest_returns_none_when_empty(work: Path) -> None:
    assert _latest_diffusion_model(work) is None


def test_resolve_prefers_explicit_existing_file(work: Path) -> None:
    explicit = work / "custom.pt"
    explicit.write_bytes(b"x")
    assert _resolve_diffusion_model(str(explicit)) == explicit
