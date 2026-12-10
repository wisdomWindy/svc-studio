"""分离的两个兜底：干声被判成伴奏时回退原音频；体检不合格不直接删素材。"""

from __future__ import annotations

import shutil
import tempfile
from pathlib import Path

import numpy as np
import pytest

from svc_bridge.audio import write_wav
from svc_bridge.commands import dataset_separate


def _work() -> Path:
    return Path(tempfile.mkdtemp(prefix="svcsep-"))


def _make_dataset(root: Path, name: str = "a.wav") -> Path:
    spk = root / "dataset_raw" / "spk"
    spk.mkdir(parents=True)
    src = spk / name
    write_wav(src, np.zeros(44100, dtype=np.float32), 44100, 1)
    return src


def test_quiet_vocals_fall_back_to_source(monkeypatch) -> None:
    root = _work()
    try:
        src = _make_dataset(root)
        base = root / "dataset_raw"
        src_bytes = src.stat().st_size

        monkeypatch.setattr(
            dataset_separate.source_gate,
            "analyze",
            lambda *_a, **_k: {"readable": True, "seconds": 1.0, "clipRatio": 0.0, "silenceRatio": 0.1},
        )
        monkeypatch.setattr(dataset_separate.source_gate, "gate_reason", lambda _m: None)
        monkeypatch.setattr(dataset_separate.source_gate, "vocal_too_quiet", lambda _p: -240.0)
        # 分离器输出了一个静音干声
        monkeypatch.setattr(
            dataset_separate,
            "_ensure_pcm16",
            lambda _p: None,
        )

        def fake_separate(_src: Path, out_dir: Path, **_kw):
            out_dir.mkdir(parents=True, exist_ok=True)
            vocals = out_dir / "vocals.wav"
            write_wav(vocals, np.zeros(44100, dtype=np.float32), 44100, 1)
            return {"vocals": str(vocals), "engine": "roformer:test"}

        monkeypatch.setattr("svc_bridge.commands.vocal_mix.separate_song", fake_separate)

        result = dataset_separate.separate_tree(str(base), device="cpu")

        assert result["failed"] == []
        assert result["skipped"] == []
        assert len(result["sourceFallback"]) == 1
        assert result["separated"][0]["fallback"] is True
        assert result["separated"][0]["engine"] == "source-fallback"
        # 原音频还在：被移到 _original，且干声文件等于原文件内容
        assert (base / "_original" / "spk" / "a.wav").is_file()
        dest = base / "spk" / "a.vocals.wav"
        assert dest.is_file() and dest.stat().st_size == src_bytes
    finally:
        shutil.rmtree(root, ignore_errors=True)


def test_rejected_source_is_moved_not_deleted(monkeypatch) -> None:
    root = _work()
    try:
        _make_dataset(root)
        base = root / "dataset_raw"

        monkeypatch.setattr(
            dataset_separate.source_gate,
            "analyze",
            lambda *_a, **_k: {"readable": True, "seconds": 1.0, "clipRatio": 0.0, "silenceRatio": 0.9},
        )
        monkeypatch.setattr(dataset_separate.source_gate, "gate_reason", lambda _m: "静音 90% ≥ 60%")

        result = dataset_separate.separate_tree(str(base), device="cpu", drop_rejected=True)

        assert len(result["skipped"]) == 1
        skipped = result["skipped"][0]
        assert skipped["deleted"] is True
        assert skipped["to"] == "_rejected/spk/a.wav"
        assert (base / "_rejected" / "spk" / "a.wav").is_file()
        assert not (base / "spk" / "a.wav").exists()
    finally:
        shutil.rmtree(root, ignore_errors=True)


def test_quiet_vocals_without_drop_still_keeps_original(monkeypatch) -> None:
    """drop_rejected=False 时也不应因为干声为空而丢源文件。"""
    root = _work()
    try:
        _make_dataset(root)
        base = root / "dataset_raw"

        monkeypatch.setattr(
            dataset_separate.source_gate,
            "analyze",
            lambda *_a, **_k: {"readable": True, "seconds": 1.0, "clipRatio": 0.0, "silenceRatio": 0.1},
        )
        monkeypatch.setattr(dataset_separate.source_gate, "gate_reason", lambda _m: None)
        monkeypatch.setattr(dataset_separate.source_gate, "vocal_too_quiet", lambda _p: -240.0)
        monkeypatch.setattr(dataset_separate, "_ensure_pcm16", lambda _p: None)

        def fake_separate(_src: Path, out_dir: Path, **_kw):
            out_dir.mkdir(parents=True, exist_ok=True)
            vocals = out_dir / "vocals.wav"
            write_wav(vocals, np.zeros(44100, dtype=np.float32), 44100, 1)
            return {"vocals": str(vocals), "engine": "roformer:test"}

        monkeypatch.setattr("svc_bridge.commands.vocal_mix.separate_song", fake_separate)

        result = dataset_separate.separate_tree(str(base), device="cpu", drop_rejected=False)
        assert len(result["sourceFallback"]) == 1
        assert (base / "_original" / "spk" / "a.wav").is_file()
    finally:
        shutil.rmtree(root, ignore_errors=True)
