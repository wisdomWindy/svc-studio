"""分离阶段必须先解码非 wav 输入（现场：m4a 报 Format not recognised）。

RoFormer/MDX 引擎内部走上游 audio_decode 的 ``librosa.load``，
libsndfile 打不开 m4a/aac/wma，所以必须先解成 wav 再喂给引擎；
且解码文件要保留原文件名，否则产物会变成 ``xxx.decoded.vocals.wav``。
"""

from __future__ import annotations

import shutil
import tempfile
from pathlib import Path

import numpy as np

from svc_bridge.commands import vocal_mix


def _project() -> Path:
    return Path(tempfile.mkdtemp(prefix="sep-decode-"))


def test_non_wav_input_is_decoded_before_engine(monkeypatch) -> None:
    root = _project()
    try:
        src = root / "song.m4a"
        src.write_bytes(b"fake")
        dest = root / "stems"
        captured: dict[str, Path] = {}

        def fake_roformer(path: Path, dest_dir: Path, device: str = ""):
            captured["path"] = Path(path)
            vocals = dest_dir / (Path(path).stem + ".vocals.wav")
            accomp = dest_dir / (Path(path).stem + ".accompaniment.wav")
            vocals.write_bytes(b"v")
            accomp.write_bytes(b"a")
            return {"ok": True, "vocals": vocals, "accompaniment": accomp, "engine": "fake"}

        monkeypatch.setattr(vocal_mix, "separate_song_roformer", fake_roformer)
        monkeypatch.setattr(
            vocal_mix.audio,
            "decode_any",
            lambda path: (np.zeros(44100 * 2, dtype=np.float32), 44100),
        )

        result = vocal_mix.separate_song(src, dest)

        assert result["ok"] is True
        engine_path = captured["path"]
        assert engine_path.suffix == ".wav", "引擎必须收到 wav"
        assert engine_path.stem == "song", "解码文件要保留原文件名"
        assert result["vocals"].name == "song.vocals.wav"
        assert result["accompaniment"].name == "song.accompaniment.wav"
    finally:
        shutil.rmtree(root, ignore_errors=True)


def test_wav_input_is_not_decoded(monkeypatch) -> None:
    root = _project()
    try:
        src = root / "song.wav"
        src.write_bytes(b"fake")
        dest = root / "stems"
        called: list[str] = []

        def fake_decode(path):
            called.append(str(path))
            return np.zeros(10, dtype=np.float32), 44100

        def fake_roformer(path: Path, dest_dir: Path, device: str = ""):
            vocals = dest_dir / (Path(path).stem + ".vocals.wav")
            accomp = dest_dir / (Path(path).stem + ".accompaniment.wav")
            vocals.write_bytes(b"v")
            accomp.write_bytes(b"a")
            return {"ok": True, "vocals": vocals, "accompaniment": accomp, "engine": "fake"}

        monkeypatch.setattr(vocal_mix, "separate_song_roformer", fake_roformer)
        monkeypatch.setattr(vocal_mix.audio, "decode_any", fake_decode)

        vocal_mix.separate_song(src, dest)
        assert called == [], "wav 不需要再解码"
    finally:
        shutil.rmtree(root, ignore_errors=True)
