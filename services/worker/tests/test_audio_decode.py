"""任意格式解码：m4a/aac/wma 必须能读（曾导致推理分离直接失败）。

现场报错：
  [separate] RoFormer 失败，回退: Error opening '...\\喝了啥子嘛.m4a':
  Format not recognised.

libsndfile 只认 wav/flac/ogg；m4a（AAC）必须回落到 ffmpeg。
"""

from __future__ import annotations

import shutil
import subprocess
import tempfile
from pathlib import Path

import pytest

from svc_bridge import audio


def _ffmpeg() -> str | None:
    ff = audio.find_ffmpeg()
    return ff if ff else None


def test_supported_formats_include_m4a() -> None:
    for ext in (".m4a", ".aac", ".mp4", ".wma", ".opus"):
        assert ext in audio.SUPPORTED_AUDIO_EXTS, f"{ext} 必须在支持列表里"


def test_decode_wav_without_ffmpeg() -> None:
    tmp = Path(tempfile.mkdtemp(prefix="decode-wav-"))
    try:
        pcm = audio.array.array("h", [0, 1000, -1000, 3000, -3000, 0] * 1000)
        path = tmp / "a.wav"
        audio.write_wav(path, pcm, 44100, 1)
        data, sr = audio.decode_any(path)
        assert sr == 44100
        assert data.shape[0] == len(pcm)
        assert abs(float(abs(data).max()) - 3000 / 32768) < 0.01
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def test_decode_m4a_via_ffmpeg() -> None:
    """真实生成一个 m4a 再解码：这是现场失败的那类文件。"""
    ff = _ffmpeg()
    if not ff:
        pytest.skip("没有 ffmpeg，跳过 m4a 解码测试")
    tmp = Path(tempfile.mkdtemp(prefix="decode-m4a-"))
    try:
        wav_path = tmp / "tone.wav"
        pcm = audio.array.array("h", [0] * 44100 * 2)
        for i in range(0, len(pcm), 2):
            pcm[i] = int(12000 * ((i // 100) % 2 * 2 - 1))
        audio.write_wav(wav_path, pcm, 44100, 1)

        m4a = tmp / "tone.m4a"
        proc = subprocess.run(
            [ff, "-v", "error", "-y", "-i", str(wav_path), "-c:a", "aac", "-b:a", "128k", str(m4a)],
            capture_output=True,
        )
        if proc.returncode != 0 or not m4a.is_file():
            pytest.skip("ffmpeg 无法编码 aac，跳过")

        data, sr = audio.decode_any(m4a)
        assert sr > 0
        assert data.shape[0] > sr * 1.5, "m4a 解码后应接近原始时长"
        assert float(abs(data).max()) > 0.01
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def test_decode_error_lists_supported_formats(monkeypatch) -> None:
    """既不是可读格式、又没有 ffmpeg 时，错误信息要告诉用户支持什么。"""
    tmp = Path(tempfile.mkdtemp(prefix="decode-bad-"))
    try:
        bad = tmp / "x.m4a"
        bad.write_bytes(b"not really audio")
        monkeypatch.setattr(audio, "find_ffmpeg", lambda: None)
        with pytest.raises(RuntimeError, match="支持"):
            audio.decode_any(bad)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)
