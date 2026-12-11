"""推理输入归一化必须保留时长：裁掉头部静音会让人声相对伴奏提前。"""

from __future__ import annotations

import numpy as np

from svc_bridge import audio
from svc_bridge.commands.infer import normalize_input

SR = 44100


def _write(work, lead_seconds: float, tone_seconds: float):
    lead = np.zeros(int(SR * lead_seconds), dtype=np.int16)
    t = np.arange(int(SR * tone_seconds)) / SR
    tone = (0.3 * np.sin(2 * np.pi * 440 * t) * 32767).astype(np.int16)
    path = work / "lead.wav"
    audio.write_wav(path, np.concatenate([lead, tone]), SR, 1)
    return path


def test_normalize_input_keeps_leading_silence(work) -> None:
    src = _write(work, lead_seconds=3.0, tone_seconds=1.0)
    dst = work / "norm.wav"

    normalize_input(src, dst)

    out = audio.read_wav(dst)
    assert abs(out.seconds - 4.0) < 0.05, f"时长被裁短：{out.seconds}s（原 4s）"

    samples = np.frombuffer(out.samples.tobytes(), dtype="<i2")
    loud = np.flatnonzero(np.abs(samples) > 500)
    assert loud.size > 0
    onset = loud[0] / out.sample_rate
    assert abs(onset - 3.0) < 0.05, f"起音位置偏移：{onset:.2f}s（应在 3.0s）"


def test_normalize_input_keeps_trailing_silence(work) -> None:
    src = _write(work, lead_seconds=1.0, tone_seconds=1.0)
    # 追加 2 秒尾部静音
    wav = audio.read_wav(src)
    samples = np.frombuffer(wav.samples.tobytes(), dtype="<i2")
    padded = np.concatenate([samples, np.zeros(SR * 2, dtype=np.int16)])
    audio.write_wav(src, padded, SR, 1)
    dst = work / "norm.wav"

    normalize_input(src, dst)

    out = audio.read_wav(dst)
    assert abs(out.seconds - 4.0) < 0.05, f"尾部静音被裁：{out.seconds}s（原 4s）"
