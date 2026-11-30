"""去混响 / 去和声 / 降噪 链路：步骤解析与目录清洗逻辑。

真实推理需要 ~450MB UVR 权重，单测里用 monkeypatch 替换 `separate_vr`，
只验证编排（顺序、备份、失败收集、跳过）。
"""

from __future__ import annotations

import shutil
import tempfile
from pathlib import Path

import pytest
from svc_bridge.commands import uvr_clean


def test_parse_steps_accepts_known_steps() -> None:
    assert uvr_clean.parse_steps("dereverb,deharmony") == ["dereverb", "deharmony"]
    assert uvr_clean.parse_steps("denoise; dereverb") == ["denoise", "dereverb"]


def test_parse_steps_deduplicates_and_ignores_blank() -> None:
    assert uvr_clean.parse_steps("dereverb,,dereverb") == ["dereverb"]


def test_parse_steps_rejects_unknown() -> None:
    with pytest.raises(ValueError, match="未知清洗步骤"):
        uvr_clean.parse_steps("dereverb,reverb")


def test_parse_steps_off_returns_empty() -> None:
    assert uvr_clean.parse_steps("") == []
    assert uvr_clean.parse_steps("none") == []
    assert uvr_clean.parse_steps("off") == []


@pytest.fixture()
def dataset_dir():
    root = Path(tempfile.mkdtemp(prefix="uvr-clean-"))
    (root / "spk").mkdir()
    (root / "spk" / "a.vocals.wav").write_bytes(b"RIFF0000WAVE")
    (root / "spk" / "b.vocals.wav").write_bytes(b"RIFF0000WAVE")
    (root / "spk" / "c.wav").write_bytes(b"RIFF0000WAVE")  # 非 vocals，不该被处理
    try:
        yield root
    finally:
        shutil.rmtree(root, ignore_errors=True)


def test_clean_tree_skips_when_no_steps(dataset_dir: Path) -> None:
    report = uvr_clean.clean_tree(str(dataset_dir), steps=[])
    assert report["cleaned"] == []
    assert len(report["skipped"]) == 2


def test_clean_tree_applies_steps_in_order(monkeypatch, dataset_dir: Path) -> None:
    calls: list[tuple[str, str]] = []

    def fake_separate(src: Path, dest_dir: Path, model_name: str, device: str = "cuda"):
        calls.append((src.name, model_name))
        dest_dir.mkdir(parents=True, exist_ok=True)
        out = dest_dir / f"{src.stem}.{model_name}.vocal.wav"
        out.write_bytes(b"clean-" + src.read_bytes())
        return {"vocals": out, "seconds": 1.0, "model": model_name, "sampleRate": 44100}

    monkeypatch.setattr(uvr_clean, "separate_vr", fake_separate)
    report = uvr_clean.clean_tree(str(dataset_dir), steps=["dereverb", "deharmony"], device="cpu")

    assert len(report["cleaned"]) == 2
    assert report["failed"] == []
    # 每个文件都按 dereverb → deharmony 顺序跑
    models = [m for _, m in calls]
    assert models.count("UVR-DeEcho-DeReverb") == 2
    assert models.count("6_HP-Karaoke-UVR") == 2
    # 原文件已备份、内容被替换
    backup = dataset_dir / "_clean_backup" / "spk" / "a.vocals.wav"
    assert backup.is_file()
    assert (dataset_dir / "spk" / "a.vocals.wav").read_bytes() != b"RIFF0000WAVE"
    # 非 vocals 文件不参与清洗
    assert (dataset_dir / "spk" / "c.wav").read_bytes() == b"RIFF0000WAVE"


def test_clean_tree_collects_failures(monkeypatch, dataset_dir: Path) -> None:
    def boom(*_args, **_kwargs):
        raise RuntimeError("CUDA out of memory")

    monkeypatch.setattr(uvr_clean, "separate_vr", boom)
    report = uvr_clean.clean_tree(str(dataset_dir), steps=["dereverb"], device="cpu")
    assert report["cleaned"] == []
    assert len(report["failed"]) == 2
    assert "out of memory" in report["failed"][0]["error"]


def test_find_model_resolves_from_upstream(monkeypatch) -> None:
    # 不用 pytest 的 tmp_path：这台机器上 pytest 的临时根目录权限异常（WinError 5）
    up = Path(tempfile.mkdtemp(prefix="uvr-up-"))
    (up / "uvr5_models" / "去混响").mkdir(parents=True)
    model = up / "uvr5_models" / "去混响" / "UVR-DeEcho-DeReverb.pth"
    model.write_bytes(b"x")
    monkeypatch.setenv("SVCSTUDIO_UPSTREAM_DIR", str(up))
    assert uvr_clean.find_model("UVR-DeEcho-DeReverb") == model
    assert uvr_clean.find_model("不存在") is None
    shutil.rmtree(up, ignore_errors=True)
