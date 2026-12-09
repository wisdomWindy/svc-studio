"""训练素材清洗：去混响 / 去和声 / 降噪（UVR VR Architecture）。

为什么需要：分离只拿走伴奏，混响尾巴、和声/伴唱、底噪仍在人声里。
它们会被模型当音色学进去，表现为长音发虚、齿音发沙（实测训练集 BAK 2.59）。

实现来源：整合包 v4.8.1 的 `app.py::vr_separate`（基于 RVC 的 `uvr5_pack`），
按原逻辑移植：
- 去混响 / 降噪 → `lib_v5.nets_new.CascadedNet` + `4band_v3.json`（nout: DeReverb 64 / 其它 48）
- 去和声       → `lib_v5.nets_61968KB.CascadedASPPNet` + `4band_v2.json`
- De-Echo 系与 Karaoke 系的 primary/secondary 命名相反，需按模型名交换，否则人声/伴奏颠倒
"""

from __future__ import annotations

import importlib.util
import os
import sys
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

DEFAULT_STEPS: List[str] = ["dereverb", "deharmony", "denoise"]

# 步骤 → UVR 模型文件名（不含扩展名）
STEP_MODELS: Dict[str, str] = {
    "dereverb": "UVR-DeEcho-DeReverb",
    "deharmony": "6_HP-Karaoke-UVR",
    "denoise": "UVR-DeNoise",
}

STEP_LABELS: Dict[str, str] = {
    "dereverb": "去混响",
    "deharmony": "去和声",
    "denoise": "降噪",
}


def downmix(samples: "np.ndarray", channels: int) -> "np.ndarray":
    """把可能交织的立体声样本下混成单声道。

    `decode_mono` 在部分容器上仍返回立体声（样本按 LRLR 交织存放）。
    若不下混，2N 个样本会被当成单声道：时长翻倍、内容错乱，分离结果全废。
    """
    import numpy as np

    if channels <= 1 or samples.size == 0 or samples.size % channels != 0:
        return samples
    return samples.reshape(-1, channels).mean(axis=1).astype(np.float32)


def to_mono_output(arr: "np.ndarray") -> "np.ndarray":
    """把 ISTFT 结果压成单声道。

    `spec_utils.cmb_spectrogram_to_wave` 返回 **(时间, 声道)**；
    早期实现按 axis=0 取均值，把时间轴压成 2 个采样点，写出 2 帧文件，
    下一步模型立刻 ZeroDivisionError。这里按「短轴是声道」判断。
    """
    import numpy as np

    out = np.asarray(arr)
    if out.ndim == 2:
        out = out.mean(axis=1) if out.shape[1] <= 8 else out.mean(axis=0)
    return out


def upstream_dir() -> Path:
    env = os.environ.get("SVCSTUDIO_UPSTREAM_DIR", "").strip()
    if env and Path(env).is_dir():
        return Path(env)
    # 从 worker 文件位置向上找 resources/upstream
    here = Path(__file__).resolve()
    for up in list(here.parents)[:7]:
        candidate = up / "resources" / "upstream"
        if (candidate / "uvr5_pack").is_dir():
            return candidate
    return Path(env) if env else here.parents[3]


def data_root() -> Optional[Path]:
    """数据目录（安装目录/data）：清洗模型下载到这里，避免写安装目录。"""
    env = os.environ.get("SVCSTUDIO_DATA_ROOT", "").strip()
    if env and Path(env).is_dir():
        return Path(env)
    # 兜底：<安装目录>/resources/upstream → <安装目录>/data
    up = upstream_dir()
    candidate = up.parent.parent / "data"
    return candidate if candidate.is_dir() else None


def model_roots() -> List[Path]:
    """清洗模型的搜索根：数据目录优先（可写、按需下载），再是随安装包分发的。"""
    roots: List[Path] = []
    data = data_root()
    if data is not None:
        roots.append(data / "uvr5_models")
    roots.append(upstream_dir() / "uvr5_models")
    return roots


def find_model(name: str) -> Optional[Path]:
    """在数据目录 / upstream 的 uvr5_models（含子目录）里找模型文件。"""
    for base in model_roots():
        for ext in (".pth", ".ckpt", ".onnx"):
            direct = base / f"{name}{ext}"
            if direct.is_file():
                return direct
            if base.is_dir():
                for sub in base.iterdir():
                    if not sub.is_dir():
                        continue
                    cand = sub / f"{name}{ext}"
                    if cand.is_file():
                        return cand
    return None


# 清洗模型不再随安装包分发（那样 Windows 安装包会超过 NSIS 的 2GB 上限，
# 实测 makensis 报 "Internal compiler error #12345: error mmapping datablock"）。
# 首次使用时按需下载到 <数据目录>/uvr5_models/，之后离线可用。
MODEL_DOWNLOADS: Dict[str, List[str]] = {
    "UVR-DeEcho-DeReverb": [
        "https://hf-mirror.com/lorneluo/uvr5/resolve/main/models/VR_Models/UVR-DeEcho-DeReverb.pth",
        "https://huggingface.co/lorneluo/uvr5/resolve/main/models/VR_Models/UVR-DeEcho-DeReverb.pth",
    ],
    "6_HP-Karaoke-UVR": [
        "https://hf-mirror.com/jaman21/uvr/resolve/main/vr/6_HP-Karaoke-UVR.pth",
        "https://huggingface.co/jaman21/uvr/resolve/main/vr/6_HP-Karaoke-UVR.pth",
    ],
    "UVR-DeNoise": [
        "https://hf-mirror.com/jaman21/uvr/resolve/main/vr/UVR-DeNoise.pth",
        "https://huggingface.co/jaman21/uvr/resolve/main/vr/UVR-DeNoise.pth",
    ],
}

# 低于这个大小说明下载被截断（真模型：DeEcho 213MB / Karaoke 121MB / DeNoise 121MB）
MODEL_MIN_BYTES = 100 * 1024 * 1024


def _download(url: str, dest: Path, min_bytes: int, on_bytes=None) -> None:
    """下载到 .part 再原子改名；大小不足视为失败。"""
    import urllib.request

    dest.parent.mkdir(parents=True, exist_ok=True)
    part = dest.with_suffix(dest.suffix + ".part")
    with urllib.request.urlopen(url, timeout=120) as resp, part.open("wb") as fh:
        total = int(resp.headers.get("Content-Length") or 0)
        received = 0
        while True:
            chunk = resp.read(1024 * 256)
            if not chunk:
                break
            fh.write(chunk)
            received += len(chunk)
            if on_bytes is not None:
                on_bytes(received, total)
    size = part.stat().st_size
    if size < min_bytes:
        part.unlink(missing_ok=True)
        raise RuntimeError(f"下载不完整：{dest.name} 只有 {size // 1024 // 1024} MB")
    part.replace(dest)


def ensure_models(steps: List[str], on_event=None) -> Dict[str, Any]:
    """确保这些步骤需要的模型在本地；缺就下载。返回 {downloaded: [...], skipped: [...]}"""
    downloaded: List[str] = []
    missing: List[str] = []
    for step in steps:
        model = STEP_MODELS.get(step)
        if model is None:
            continue
        if find_model(model) is not None:
            continue
        missing.append(model)
    for model in missing:
        urls = MODEL_DOWNLOADS.get(model)
        if not urls:
            raise RuntimeError(f"没有 {model} 的下载地址")
        target = (data_root() or upstream_dir()) / "uvr5_models" / f"{model}.pth"
        if on_event is not None:
            on_event("download-start", {"model": model, "target": str(target)})
        last_error: Optional[Exception] = None
        for url in urls:
            try:
                _download(
                    url,
                    target,
                    MODEL_MIN_BYTES,
                    on_bytes=(
                        None
                        if on_event is None
                        else lambda got, total, m=model: on_event(
                            "download-progress", {"model": m, "received": got, "total": total}
                        )
                    ),
                )
                downloaded.append(model)
                last_error = None
                break
            except Exception as exc:  # noqa: BLE001
                last_error = exc
                continue
        if last_error is not None:
            raise RuntimeError(f"下载 {model} 失败：{last_error}")
    return {"downloaded": downloaded, "skipped": [m for m in (STEP_MODELS[s] for s in steps) if m not in downloaded]}



def _apply_librosa_compat() -> None:
    """uvr5_pack 是 2021 年的代码；librosa 1.x 把 `n_fft` / `orig_sr` / `target_sr` 改成仅关键字参数，
    老代码用位置参数会直接 TypeError（实测 stft、resample 都踩到）。

    这里在加载 pack 之前包一层，让位置参数继续可用；不去逐处改第三方源码，
    这样以后整包更新 uvr5_pack 也不会丢补丁。
    """
    import librosa

    if getattr(librosa, "_svc_positional_compat", False):
        return

    stft = librosa.stft
    resample = librosa.resample

    def stft_compat(y, n_fft=None, *args, **kwargs):
        return stft(y, n_fft=n_fft, *args, **kwargs)

    def resample_compat(y, orig_sr=None, target_sr=None, *args, **kwargs):
        return resample(y, orig_sr=orig_sr, target_sr=target_sr, *args, **kwargs)

    librosa.stft = stft_compat
    librosa.resample = resample_compat
    # pack 里还有 `librosa.core.resample(...)` 的调用，改顶层属性不会影响它
    librosa.core.resample = resample_compat
    librosa._svc_positional_compat = True


def _load_uvr5_modules():
    """把 uvr5_pack 加进 sys.path，返回 (Nets, CascadedNet, spec_utils, ModelParameters, inference)。"""
    pack_dir = upstream_dir() / "uvr5_pack"
    if not pack_dir.is_dir():
        raise RuntimeError(f"缺少 uvr5_pack：{pack_dir}")
    _apply_librosa_compat()
    if str(pack_dir) not in sys.path:
        sys.path.insert(0, str(pack_dir))
    from lib_v5 import nets_61968KB as Nets  # noqa: PLC0415
    from lib_v5 import spec_utils  # noqa: PLC0415
    from lib_v5.model_param_init import ModelParameters  # noqa: PLC0415
    from lib_v5.nets_new import CascadedNet  # noqa: PLC0415

    # 上游根目录也有 utils.py，用 importlib 直接加载 uvr5_pack/utils.py 避免撞名
    spec = importlib.util.spec_from_file_location("uvr5_pack_utils", str(pack_dir / "utils.py"))
    if spec is None or spec.loader is None:
        raise RuntimeError("无法加载 uvr5_pack/utils.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return Nets, CascadedNet, spec_utils, ModelParameters, mod.inference


def separate_vr(
    src: Path, dest_dir: Path, model_name: str, device: str = "cuda"
) -> Dict[str, Any]:
    """用 VR 模型分离一条音频，返回 {vocals, other, seconds, model}。

    命名遵循整合包逻辑：De-Echo/DeNoise 的 pred 是人声；Karaoke 系需要交换。
    """
    import librosa
    import numpy as np
    import soundfile as sf
    import torch

    model_path = find_model(model_name)
    if model_path is None:
        raise RuntimeError(f"找不到模型：{model_name}（应放在 upstream/uvr5_models）")

    Nets, CascadedNet, spec_utils, ModelParameters, inference = _load_uvr5_modules()
    is_decho = "De-Echo" in model_name or "DeEcho" in model_name
    is_denoise = "DeNoise" in model_name
    pack_dir = upstream_dir() / "uvr5_pack" / "lib_v5" / "modelparams"

    if is_decho or is_denoise:
        mp = ModelParameters(str(pack_dir / "4band_v3.json"))
        nout = 64 if "DeReverb" in model_name else 48
        model = CascadedNet(mp.param["bins"] * 2, nout)
    else:
        mp = ModelParameters(str(pack_dir / "4band_v2.json"))
        model = Nets.CascadedASPPNet(mp.param["bins"] * 2)

    state = torch.load(str(model_path), map_location="cpu")
    model.load_state_dict(state)
    model.eval()
    if device == "cpu":
        # oneDNN 的 conv 在这个 vendored 网络上会触发 access violation（实测 0xC0000005），
        # 关掉 mkldnn 走原生实现，慢一些但稳定。
        torch.backends.mkldnn.enabled = False
    model.to(device)

    # 解码成模型要求的采样率与立体声
    target_sr = int(round(float(mp.param["band"][len(mp.param["band"])]["sr"])))
    from svc_bridge.commands import source_gate

    wav = source_gate.decode_mono(src)
    if wav is None:
        raise RuntimeError(f"无法解码：{src}")
    samples = np.frombuffer(wav.samples.tobytes(), dtype="<i2").astype(np.float32) / 32768.0
    # decode_mono 可能仍返回立体声（交织存放）：必须显式下混
    samples = downmix(samples, wav.channels)
    if samples.size == 0:
        raise RuntimeError(f"解码结果为空：{src}")
    if wav.sample_rate != target_sr:
        samples = librosa.resample(samples, orig_sr=wav.sample_rate, target_sr=target_sr)
    X_wave = np.asfortranarray([samples, samples])

    bands_n = len(mp.param["band"])
    X_spec_s: Dict[int, Any] = {}
    input_high_end = None
    input_high_end_h = 0
    wav_next = X_wave
    for d in range(bands_n, 0, -1):
        bp = mp.param["band"][d]
        if d == bands_n:
            wav_d = X_wave
        else:
            wav_d = librosa.core.resample(
                wav_next,
                orig_sr=mp.param["band"][d + 1]["sr"],
                target_sr=bp["sr"],
                res_type=bp["res_type"],
            )
        wav_next = wav_d
        X_spec_s[d] = spec_utils.wave_to_spectrogram_mt(
            wav_d, bp["hl"], bp["n_fft"], mp.param["mid_side"], mp.param["mid_side_b2"], mp.param["reverse"]
        )
        if d == bands_n and mp.param.get("high_end_process", "mirroring") != "none":
            input_high_end_h = (bp["n_fft"] // 2 - bp["crop_stop"]) + (
                mp.param["pre_filter_stop"] - mp.param["pre_filter_start"]
            )
            input_high_end = X_spec_s[d][
                :, bp["n_fft"] // 2 - input_high_end_h : bp["n_fft"] // 2, :
            ]

    X_spec_m = spec_utils.combine_spectrograms(X_spec_s, mp)
    aggressiveness = {"value": 0.2, "split_bin": mp.param["band"][1]["crop_stop"]}
    # window_size 越小越省内存（CPU 上尤其明显），512 是整合包的默认值
    window = int(os.environ.get("SVCSTUDIO_UVR_WINDOW", "512") or 512)
    data = {
        "postprocess": False,
        "tta": False,
        "window_size": window,
        "agg": 20,
        "high_end_process": "mirroring",
    }

    with torch.no_grad():
        pred, X_mag, X_phase = inference(X_spec_m, device, model, aggressiveness, data)

    y_spec_m = pred * X_phase
    v_spec_m = X_spec_m - y_spec_m

    if is_decho or is_denoise:
        vocal_spec, other_spec = y_spec_m, v_spec_m
    else:
        vocal_spec, other_spec = v_spec_m, y_spec_m
    # Karaoke 系：主唱与和声的命名相反
    if "karaoke" in model_name.lower():
        vocal_spec, other_spec = other_spec, vocal_spec

    dest_dir.mkdir(parents=True, exist_ok=True)
    vocals = dest_dir / f"{src.stem}.{model_name}.vocal.wav"
    if input_high_end is not None:
        hi_v = spec_utils.mirroring(data["high_end_process"], vocal_spec, input_high_end, mp)
        wav_vocal = spec_utils.cmb_spectrogram_to_wave(vocal_spec, mp, input_high_end_h, hi_v)
    else:
        wav_vocal = spec_utils.cmb_spectrogram_to_wave(vocal_spec, mp)

    # 只保留人声，并且落成单声道：下游 convert 本来就要求 44.1k 单声道，
    # 立体声会白白多占一倍磁盘（实测 6 秒切片 492KB → 1965KB）。
    arr = to_mono_output(wav_vocal)
    if arr.size == 0:
        raise RuntimeError(f"分离结果为空：{src}（{model_name}）")
    sf.write(str(vocals), arr, mp.param["sr"], subtype="PCM_16")

    del model
    if torch.cuda.is_available():
        torch.cuda.empty_cache()
    return {
        "vocals": vocals,
        "seconds": round(len(samples) / target_sr, 2),
        "model": model_name,
        "sampleRate": mp.param["sr"],
    }


def available_steps() -> List[str]:
    """当前安装里真正可用的清洗步骤（模型文件存在）。"""
    return [step for step, model in STEP_MODELS.items() if find_model(model) is not None]


def parse_steps(raw: str) -> List[str]:
    """解析 `--steps dereverb,deharmony`（未知步骤直接报错，避免静默跳过）。"""
    if not raw or raw.strip() in ("", "none", "off"):
        return []
    out: List[str] = []
    for part in raw.replace(";", ",").split(","):
        key = part.strip().lower()
        if not key:
            continue
        if key not in STEP_MODELS:
            raise ValueError(f"未知清洗步骤：{key}（可选：{', '.join(STEP_MODELS)}）")
        if key not in out:
            out.append(key)
    return out


def clean_file(
    src: Path,
    steps: List[str],
    device: str = "cuda",
    work_dir: Optional[Path] = None,
    on_step: Optional[Callable[[str, int, int], None]] = None,
) -> Dict[str, Any]:
    """按顺序清洗一条人声；返回最终文件与每步耗时。"""
    import shutil
    import tempfile
    import time

    if not steps:
        return {"output": src, "applied": [], "elapsed": {}}

    tmp = Path(work_dir) if work_dir else Path(tempfile.mkdtemp(prefix="uvr-clean-"))
    tmp.mkdir(parents=True, exist_ok=True)
    current = src
    applied: List[str] = []
    elapsed: Dict[str, float] = {}
    try:
        for index, step in enumerate(steps, 1):
            if on_step is not None:
                on_step(step, index, len(steps))
            t0 = time.time()
            result = separate_vr(current, tmp / step, STEP_MODELS[step], device)
            elapsed[step] = round(time.time() - t0, 1)
            applied.append(step)
            current = result["vocals"]
        out = tmp / f"{src.stem}.clean.wav"
        shutil.copyfile(current, out)
        return {"output": out, "applied": applied, "elapsed": elapsed, "work": tmp}
    except Exception:
        shutil.rmtree(tmp, ignore_errors=True)
        raise


def clean_tree(
    root: str,
    steps: Optional[List[str]] = None,
    device: str = "cuda",
    on_progress: Optional[Callable[[int, int], None]] = None,
) -> Dict[str, Any]:
    """清洗目录下所有 `*.vocals.wav`（原地替换，原文件备份到 `_clean_backup/`）。"""
    import shutil
    import tempfile

    base = Path(root)
    chosen = steps if steps is not None else list(DEFAULT_STEPS)
    targets = sorted(p for p in base.rglob("*.vocals.wav") if p.is_file())
    report: Dict[str, Any] = {
        "schema": "svcstudio.dataset.clean/1",
        "steps": chosen,
        "cleaned": [],
        "failed": [],
        "skipped": [],
    }
    if not chosen:
        report["skipped"] = [str(p) for p in targets]
        return report
    if not targets:
        return report

    # 模型不再随安装包分发（NSIS 2GB 上限），首次使用前先确保下载到位
    try:
        ensured = ensure_models(chosen)
        report["models"] = ensured
    except Exception as exc:  # noqa: BLE001
        report["failed"] = [
            {"relPath": str(p.relative_to(base)), "error": f"清洗模型不可用：{exc}"} for p in targets
        ]
        report["models"] = {"downloaded": [], "error": str(exc)}
        return report

    total = len(targets)
    if on_progress is not None:
        on_progress(0, total)
    backup_root = base / "_clean_backup"

    for done, src in enumerate(targets, 1):
        try:
            with tempfile.TemporaryDirectory() as tmpdir:
                result = clean_file(src, chosen, device, Path(tmpdir))
                backup = backup_root / src.parent.name
                backup.mkdir(parents=True, exist_ok=True)
                if not (backup / src.name).is_file():
                    shutil.copyfile(src, backup / src.name)
                shutil.copyfile(result["output"], src)
                report["cleaned"].append(
                    {"relPath": str(src.relative_to(base)), "steps": result["applied"], "elapsed": result["elapsed"]}
                )
        except Exception as exc:  # noqa: BLE001
            report["failed"].append({"relPath": str(src.relative_to(base)), "error": f"{type(exc).__name__}: {exc}"})
        finally:
            if on_progress is not None:
                on_progress(done, total)

    report["seconds"] = None
    return report
