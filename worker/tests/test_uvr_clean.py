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


def test_librosa_compat_keeps_uvr5_positional_calls_working() -> None:
    """uvr5_pack 用位置参数调 librosa.stft / resample；librosa 1.x 改成仅关键字。

    这条回归测试保证兼容垫片真的生效：直接按 pack 的写法调用不再抛 TypeError。
    """
    librosa = pytest.importorskip("librosa")
    np = pytest.importorskip("numpy")

    uvr_clean._apply_librosa_compat()

    wave = np.zeros(4096, dtype=np.float32)
    spec = librosa.stft(wave, 1024, hop_length=256)
    assert spec.shape[0] == 513

    out = librosa.resample(wave, 44100, 22050)
    assert out.shape[0] < wave.shape[0]

    # pack 里还有 librosa.core.resample 的调用点
    core_out = librosa.core.resample(wave, 44100, 22050, res_type="scipy")
    assert core_out.shape[0] < wave.shape[0]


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
    monkeypatch.setattr(uvr_clean, "ensure_models", lambda steps, on_event=None: {"downloaded": [], "skipped": list(steps)})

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
    monkeypatch.setattr(uvr_clean, "ensure_models", lambda steps, on_event=None: {"downloaded": [], "skipped": list(steps)})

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


# ---------- 按需下载（模型不再随安装包分发）----------


def test_find_model_prefers_data_root(monkeypatch) -> None:
    """数据目录里的模型优先（按需下载落在这里，安装目录通常不可写）。"""
    data = Path(tempfile.mkdtemp(prefix="uvr-data-"))
    up = Path(tempfile.mkdtemp(prefix="uvr-up-"))
    try:
        (data / "uvr5_models").mkdir(parents=True)
        model = data / "uvr5_models" / "UVR-DeNoise.pth"
        model.write_bytes(b"x")
        monkeypatch.setenv("SVCSTUDIO_DATA_ROOT", str(data))
        monkeypatch.setenv("SVCSTUDIO_UPSTREAM_DIR", str(up))
        assert uvr_clean.find_model("UVR-DeNoise") == model
    finally:
        shutil.rmtree(data, ignore_errors=True)
        shutil.rmtree(up, ignore_errors=True)


def test_ensure_models_skips_when_present(monkeypatch) -> None:
    calls: list[str] = []
    monkeypatch.setattr(uvr_clean, "find_model", lambda name: Path("x.pth"))
    monkeypatch.setattr(uvr_clean, "_download", lambda *a, **k: calls.append("dl"))
    out = uvr_clean.ensure_models(["dereverb"])
    assert calls == [], "已有模型不应再下载"
    assert out["downloaded"] == []


def test_ensure_models_downloads_missing(monkeypatch) -> None:
    data = Path(tempfile.mkdtemp(prefix="uvr-data-"))
    try:
        monkeypatch.setenv("SVCSTUDIO_DATA_ROOT", str(data))
        monkeypatch.setattr(uvr_clean, "find_model", lambda name: None)
        seen: list[Path] = []

        def fake_download(url: str, dest: Path, min_bytes: int, on_bytes=None) -> None:
            seen.append(dest)
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(b"model")

        monkeypatch.setattr(uvr_clean, "_download", fake_download)
        out = uvr_clean.ensure_models(["dereverb", "deharmony"])
        assert out["downloaded"] == ["UVR-DeEcho-DeReverb", "6_HP-Karaoke-UVR"]
        assert all(p.parent.name == "uvr5_models" for p in seen)
        assert str(data) in str(seen[0]), "应下载到数据目录"
    finally:
        shutil.rmtree(data, ignore_errors=True)


def test_ensure_models_raises_when_all_urls_fail(monkeypatch) -> None:
    data = Path(tempfile.mkdtemp(prefix="uvr-data-"))
    try:
        monkeypatch.setenv("SVCSTUDIO_DATA_ROOT", str(data))
        monkeypatch.setattr(uvr_clean, "find_model", lambda name: None)

        def boom(*_a, **_k):
            raise RuntimeError("网络不可用")

        monkeypatch.setattr(uvr_clean, "_download", boom)
        with pytest.raises(RuntimeError, match="下载 .* 失败"):
            uvr_clean.ensure_models(["dereverb"])
    finally:
        shutil.rmtree(data, ignore_errors=True)


def test_clean_tree_reports_model_download_failure(monkeypatch, dataset_dir: Path) -> None:
    """模型下载失败时不能静默跳过：必须把每个文件标成失败并带原因。"""
    def boom(steps, on_event=None):
        raise RuntimeError("网络不可用")

    monkeypatch.setattr(uvr_clean, "ensure_models", boom)
    report = uvr_clean.clean_tree(str(dataset_dir), steps=["dereverb"])
    assert report["cleaned"] == []
    assert len(report["failed"]) == 2
    assert "清洗模型不可用" in report["failed"][0]["error"]
    assert "网络不可用" in report["models"]["error"]


# ---------- 声道处理（曾导致 98 个文件全部 ZeroDivisionError）----------


def test_downmix_interleaved_stereo() -> None:
    """交织立体声必须下混：否则 2N 个样本被当单声道，时长翻倍。"""
    import numpy as np

    # 4 帧 × 2 声道：LRLR，左右恒为 0.5/0.25
    stereo = np.array([0.5, 0.25, 0.5, 0.25, 0.5, 0.25, 0.5, 0.25], dtype=np.float32)
    mono = uvr_clean.downmix(stereo, 2)
    assert mono.shape == (4,)
    assert np.allclose(mono, 0.375)


def test_downmix_keeps_mono_untouched() -> None:
    import numpy as np

    mono = np.array([0.1, 0.2, 0.3], dtype=np.float32)
    assert uvr_clean.downmix(mono, 1) is mono


def test_to_mono_output_handles_time_first_layout() -> None:
    """cmb_spectrogram_to_wave 返回 (时间, 声道)：按 axis=1 取均值。"""
    import numpy as np

    wave = np.ones((1000, 2), dtype=np.float32)
    out = uvr_clean.to_mono_output(wave)
    assert out.shape == (1000,), "不能把时间轴压成 2 个采样点"


def test_to_mono_output_handles_channel_first_layout() -> None:
    import numpy as np

    wave = np.ones((2, 1000), dtype=np.float32)
    out = uvr_clean.to_mono_output(wave)
    assert out.shape == (1000,)


def test_to_mono_output_passes_1d_through() -> None:
    import numpy as np

    wave = np.arange(10, dtype=np.float32)
    assert uvr_clean.to_mono_output(wave).shape == (10,)
