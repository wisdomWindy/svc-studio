"""分离引擎的可用性校验：RoFormer 输出静音时必须自动回退到 MDX23C。"""

from __future__ import annotations

import shutil
import tempfile
from pathlib import Path

import numpy as np

from svc_bridge.audio import write_wav
from svc_bridge.commands import vocal_mix


def _work() -> Path:
    return Path(tempfile.mkdtemp(prefix="svcmix-"))


def _tone(path: Path) -> None:
    t = np.arange(4410, dtype=np.float32) * 0.05
    write_wav(path, (0.2 * np.sin(t)).astype(np.float32), 44100, 1)


def _silent(path: Path) -> None:
    write_wav(path, np.zeros(4410, dtype=np.float32), 44100, 1)


def _engine_result(src: Path, dest_dir: Path, engine: str, silent: bool):
    dest_dir.mkdir(parents=True, exist_ok=True)
    vocals = dest_dir / f"{src.stem}.vocals.wav"
    accomp = dest_dir / f"{src.stem}.accompaniment.wav"
    (_silent if silent else _tone)(vocals)
    (_silent if silent else _tone)(accomp)
    return {"ok": True, "vocals": vocals, "accompaniment": accomp, "cached": False, "engine": engine}


def test_vocals_usable_rejects_silent_track() -> None:
    work = _work()
    try:
        silent = work / "silent.vocals.wav"
        tone = work / "tone.vocals.wav"
        _silent(silent)
        _tone(tone)
        assert vocal_mix._vocals_usable({"vocals": silent}) is False
        assert vocal_mix._vocals_usable({"vocals": tone}) is True
        assert vocal_mix._vocals_usable({"vocals": work / "missing.wav"}) is False
        assert vocal_mix._vocals_usable(None) is False
    finally:
        shutil.rmtree(work, ignore_errors=True)


def test_silent_roformer_falls_back_to_mdx(monkeypatch) -> None:
    work = _work()
    try:
        src = work / "song.wav"
        _tone(src)
        dest = work / "out"

        monkeypatch.setattr(
            vocal_mix,
            "separate_song_roformer",
            lambda s, d, device="": _engine_result(s, d, "roformer:test", silent=True),
        )
        monkeypatch.setattr(
            vocal_mix,
            "separate_song_mdx",
            lambda s, d, device="": _engine_result(s, d, "mdx23c", silent=False),
        )
        monkeypatch.delenv("SVCSTUDIO_SEPARATOR", raising=False)
        monkeypatch.setattr(vocal_mix, "_ROFORMER_BROKEN", False)

        res = vocal_mix.separate_song(src, dest, device="cpu")
        assert res["engine"] == "mdx23c"
        # 静音产物被清掉后由 MDX 重新写出
        assert Path(res["vocals"]).is_file()
    finally:
        shutil.rmtree(work, ignore_errors=True)
