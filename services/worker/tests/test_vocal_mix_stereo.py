"""混音：伴奏立体声必须保留，且绝不能让时长翻倍。

现场问题：分离出的伴奏 stem 是 2 声道，`_read` 把它当单声道读（LRLR 交织），
混音输出 337s（源 168s），听感是「背景音乐少了很多/变怪」。
"""

from __future__ import annotations

import shutil
import tempfile
from pathlib import Path

import numpy as np
import pytest

from svc_bridge import audio
from svc_bridge.commands import vocal_mix


def _root() -> Path:
    return Path(tempfile.mkdtemp(prefix="mix-test-"))


def _wav(path: Path, data: np.ndarray, channels: int) -> None:
    pcm = (np.clip(data, -1.0, 1.0) * 32767.0).astype(np.int16).reshape(-1)
    audio.write_wav(path, pcm, vocal_mix.TARGET_SR, channels)


def test_stereo_accompaniment_is_preserved() -> None:
    root = _root()
    try:
        sr = vocal_mix.TARGET_SR
        n = sr  # 1 秒
        t = np.linspace(0, 1, n, endpoint=False)
        vocal = 0.2 * np.sin(2 * np.pi * 440 * t)
        # 左右不同内容：下混会明显改变能量
        left = 0.3 * np.sin(2 * np.pi * 110 * t)
        right = 0.3 * np.sin(2 * np.pi * 220 * t)
        acc = np.stack([left, right], axis=1)

        vp, ap, out = root / "v.wav", root / "a.wav", root / "mix.wav"
        _wav(vp, vocal, 1)
        _wav(ap, acc, 2)

        meta = vocal_mix.mix_tracks(vp, ap, out)
        assert meta["channels"] == 2, "伴奏是立体声，输出必须保持立体声"
        assert abs(meta["seconds"] - 1.0) < 0.02, "时长不能翻倍"
        wav = audio.read_wav(out)
        assert wav.sample_rate == sr
        assert wav.channels == 2, "写出的 wav 必须是 2 声道"
        assert wav.frames == n, "帧数不能翻倍"
    finally:
        shutil.rmtree(root, ignore_errors=True)


def test_mono_accompaniment_stays_mono() -> None:
    root = _root()
    try:
        sr = vocal_mix.TARGET_SR
        n = sr // 2
        t = np.linspace(0, 0.5, n, endpoint=False)
        vocal = 0.2 * np.sin(2 * np.pi * 440 * t)
        acc = 0.3 * np.sin(2 * np.pi * 110 * t)
        vp, ap, out = root / "v.wav", root / "a.wav", root / "mix.wav"
        _wav(vp, vocal, 1)
        _wav(ap, acc, 1)

        meta = vocal_mix.mix_tracks(vp, ap, out)
        assert meta["channels"] == 1
        assert abs(meta["seconds"] - 0.5) < 0.02
    finally:
        shutil.rmtree(root, ignore_errors=True)


def test_length_mismatch_is_clamped_with_warning() -> None:
    """立体声被误读时长度会差 2 倍；兜底截断并给出 warning，绝不输出两倍时长。"""
    root = _root()
    try:
        sr = vocal_mix.TARGET_SR
        n = sr
        t = np.linspace(0, 1, n, endpoint=False)
        vocal = 0.2 * np.sin(2 * np.pi * 440 * t)
        acc = 0.3 * np.sin(2 * np.pi * 110 * np.linspace(0, 2, 2 * n, endpoint=False))
        vp, ap, out = root / "v.wav", root / "a.wav", root / "mix.wav"
        _wav(vp, vocal, 1)
        _wav(ap, acc, 1)

        meta = vocal_mix.mix_tracks(vp, ap, out)
        assert meta["warning"], "时长差 2 倍必须报警"
        assert abs(meta["seconds"] - 1.0) < 0.05
    finally:
        shutil.rmtree(root, ignore_errors=True)


def true_len(samples: np.ndarray, channels: int) -> int:
    return samples.size // channels


def test_read_multi_keeps_channels() -> None:
    root = _root()
    try:
        sr = vocal_mix.TARGET_SR
        arr = np.stack([np.full(sr, 0.1), np.full(sr, -0.1)], axis=1)
        p = root / "a.wav"
        _wav(p, arr, 2)
        data, got_sr = vocal_mix._read_multi(p)
        assert got_sr == sr
        assert data.ndim == 2 and data.shape[1] == 2
        assert data.shape[0] == sr, "帧数不能翻倍"
    finally:
        shutil.rmtree(root, ignore_errors=True)
