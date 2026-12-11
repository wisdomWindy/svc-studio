"""推理前的人声分离与混音。

so-vits-svc 会把整个输入当成人声来转换：直接喂整首歌，伴奏也会被"唱"一遍。
这里先把输入拆成人声/伴奏，只转换人声，再把转换后的人声与**原伴奏**混合，
这样伴奏、混音比例保持不变。
"""

from __future__ import annotations

import math
import shutil
import sys
from pathlib import Path
from typing import Any, Dict, Optional

import numpy as np

from .. import audio

TARGET_SR = 44100


def _log(msg: str) -> None:
    """诊断信息一律走 stderr：stdout 是给主程序解析的 JSON，被日志污染会直接报 SVC-1001。"""
    print(msg, file=sys.stderr)


def _pick_device(requested: str = "") -> str:
    try:
        import torch

        if requested in ("cpu", "cuda"):
            return requested
        return "cuda" if torch.cuda.is_available() else "cpu"
    except Exception:
        return "cpu"


ROFORMER_MODEL = "model_bs_roformer_ep_368_sdr_12.9628"


def _load_roformer_config(path: Path):
    """读 UVR 的 roformer yaml。

    配置里带着 `!!python/tuple` 这类非安全标签，`yaml.safe_load` 会拒绝，所以先把
    标签去掉再按普通列表读；随后转成 SimpleNamespace，供推理核按属性访问。
    """
    import types

    import yaml

    text = path.read_text(encoding="utf-8").replace("!!python/tuple", "")
    raw = yaml.safe_load(text)

    def to_ns(obj):
        if isinstance(obj, dict):
            return types.SimpleNamespace(**{k: to_ns(v) for k, v in obj.items()})
        if isinstance(obj, list):
            return [to_ns(v) for v in obj]
        return obj

    return raw, to_ns(raw)


def _build_roformer(model_name: str, model_kwargs: dict):
    """构建 RoFormer 网络。

    优先用 UVR 兼容实现（`audio_separator` 里的 `uvr_lib_v5.roformer`）——它的键名与
    UVR 发布的权重一致；pip 上 `BS-RoFormer` 新版改了结构（多了 `branch`/`static_alpha`），
    拿它加载 UVR 权重会整片键名对不上，所以只作兜底。
    """
    import importlib
    import inspect
    import typing

    mel = "mel_roformer" in model_name.lower() or "melband" in model_name.lower()
    mod_cls = "MelBandRoformer" if mel else "BSRoformer"
    module_tail = "mel_band_roformer" if mel else "bs_roformer"
    candidates = [
        # 仓库自带的新实现（Applio roformer_lib）：旧实现在 torch 2.8 + RTX 50 系上会把
        # 权重跑成近似静音，同一权重换这份可正常分离。
        ("bs_roformer_module.roformer_lib.bs_roformer", mod_cls),
        # 旧实现：保留兜底（部分老环境只有它）
        (f"bs_roformer_module.roformer.{module_tail}", mod_cls),
        # 装了 audio-separator 时也可以直接用它的实现
        (f"audio_separator.separator.uvr_lib_v5.roformer.{module_tail}", mod_cls),
        # pip 的 BS-RoFormer（结构较新，UVR 权重通常对不上，仅兜底）
        ("bs_roformer", mod_cls),
    ]
    cls = None
    errors = []
    for module_name, class_name in candidates:
        try:
            module = importlib.import_module(module_name)
            cls = getattr(module, class_name)
            _log(f"[separate] RoFormer 实现：{module_name}")
            break
        except Exception as exc:  # noqa: BLE001
            errors.append(f"{module_name}: {exc}")
    if cls is None:
        raise RuntimeError("找不到可用的 RoFormer 实现（" + "; ".join(errors) + "）")

    params = list(inspect.signature(cls.__init__).parameters.values())
    if any(p.kind == p.VAR_KEYWORD for p in params if p.name != "self"):
        kwargs = dict(model_kwargs)
    else:
        accepted = {p.name for p in params if p.name != "self"}
        dropped = sorted(set(model_kwargs) - accepted)
        if dropped:
            _log(f"[separate] RoFormer 配置里这些键被忽略：{dropped}")
        kwargs = {k: v for k, v in model_kwargs.items() if k in accepted}

    # yaml 里 `!!python/tuple` 被剥掉后是 list，而实现用 beartype 校验 tuple[...] 会拒绝
    try:
        hints = typing.get_type_hints(cls.__init__)
    except Exception:  # noqa: BLE001
        hints = {}
    for key, val in list(kwargs.items()):
        if isinstance(val, list) and typing.get_origin(hints.get(key)) is tuple:
            kwargs[key] = tuple(val)
    return cls(**kwargs)


# 进程内缓存：同一批文件只加载一次模型。
# 之前每个文件都 build 网络 + torch.load(约 700MB 权重) + 推理后 empty_cache()，
# 几百个文件光"加载权重"就要几十分钟，这是分离慢的主因。
_ROFORMER_CACHE: Dict[tuple, Any] = {}


def _roformer_model(
    model_name: str, model_file: Path, cfg_path: Path, device_name: str
):
    """按 (模型名, 设备) 复用已加载的 RoFormer；返回 (model, cfg)。"""
    import torch

    key = (model_name, device_name)
    cached = _ROFORMER_CACHE.get(key)
    if cached is not None:
        return cached

    raw_cfg, cfg = _load_roformer_config(cfg_path)
    model = _build_roformer(model_name, raw_cfg["model"])
    state = torch.load(str(model_file), map_location="cpu", weights_only=False)
    if isinstance(state, dict) and "state_dict" in state:
        state = state["state_dict"]
    model.load_state_dict(state)
    model.to(torch.device(device_name)).eval()
    _ROFORMER_CACHE[key] = (model, cfg)
    return model, cfg


def separate_song_roformer(
    src: Path, dest_dir: Path, device: str = "", model_name: str = ROFORMER_MODEL
) -> Optional[Dict[str, Any]]:
    """BS-RoFormer 分离（MUSDB 人声 SDR 12.96，明显优于 MDX23C 的 10.4）。

    权重放 `<安装目录>/resources/separator/`，配置用 upstream 里同名 yaml；
    权重、配置、`bs_roformer` 包缺任意一个就返回 None，由调用方回退。
    """
    import os
    import sys

    model_file = _separator_asset(model_name + ".ckpt")
    up = os.environ.get("SVCSTUDIO_UPSTREAM_DIR", "")
    if model_file is None or not up:
        return None
    cfg_path = Path(up) / "mdx_model_data" / "mdx_c_configs" / (model_name + ".yaml")
    if not cfg_path.is_file():
        return None

    dest_dir.mkdir(parents=True, exist_ok=True)
    vocals = dest_dir / (src.stem + ".vocals.wav")
    accomp = dest_dir / (src.stem + ".accompaniment.wav")
    if vocals.is_file() and accomp.is_file():
        return {
            "ok": True,
            "vocals": vocals,
            "accompaniment": accomp,
            "cached": True,
            "engine": f"roformer:{model_name}",
        }

    if up not in sys.path:
        sys.path.insert(0, up)
    import bs_roformer_inference as bsr  # noqa: PLC0415 - 需要 upstream 在 sys.path 上
    import soundfile as sf
    import torch

    raw_cfg, cfg = _load_roformer_config(cfg_path)
    dev = torch.device(f"cuda" if torch.cuda.is_available() else "cpu")
    if device in ("cpu", "cuda"):
        dev = torch.device(device)

    # 复用缓存：同一进程内对整批文件只加载一次权重
    model, cfg = _roformer_model(model_name, model_file, cfg_path, str(dev))

    mix, _sr = bsr.load_audio_stereo_at_sr(str(src), TARGET_SR)
    overlap = getattr(getattr(cfg, "inference", None), "num_overlap", 4)
    sources = bsr.demix_roformer(model, mix, dev, cfg, overlap=overlap)

    # 目标是人声：取第一个 stem；伴奏用「原曲 - 人声」保持互补，和 MDX 路径一致
    stem = next(iter(sources.values())) if sources else None
    if stem is None:
        return None
    vocal = np.asarray(stem).squeeze()
    while vocal.ndim > 2:
        vocal = vocal[0]
    if vocal.ndim == 2 and vocal.shape[0] <= vocal.shape[1]:
        vocal = vocal.T
    n = min(vocal.shape[0], mix.shape[1])
    vocal = vocal[:n]
    acc = np.asarray(mix)[:, :n].T - vocal

    sf.write(str(vocals), vocal, TARGET_SR, subtype="FLOAT")
    sf.write(str(accomp), acc, TARGET_SR, subtype="FLOAT")

    # 不 del model、不 empty_cache()：缓存留给下一个文件复用（整批分离只加载一次权重）
    return {
        "ok": True,
        "vocals": vocals,
        "accompaniment": accomp,
        "cached": False,
        "engine": f"roformer:{model_name}",
    }


# 分离出来的「人声」低于这个电平就认为引擎没真正分离出人声（实测损坏的
# RoFormer 会给出 -121 dBFS 的近似静音，后续推理会整段跳过，用户只拿到伴奏）。
SEPARATION_MIN_VOCAL_DBFS = -60.0

# 本次进程里 RoFormer 已经证明不可用：后续文件直接跳过，避免每个文件都白跑一遍
_ROFORMER_BROKEN = False


def _vocals_usable(result: Optional[Dict[str, Any]]) -> bool:
    if not result:
        return False
    path = Path(str(result.get("vocals") or ""))
    if not path.is_file():
        return False
    try:
        import soundfile as sf  # RoFormer 写 FLOAT wav，audio.read_wav 只认 PCM16

        data, _sr = sf.read(str(path), dtype="float32", always_2d=True)
    except Exception:  # noqa: BLE001
        try:
            wav = audio.read_wav(path)
        except Exception:  # noqa: BLE001
            return False
        data = (
            np.frombuffer(wav.samples.tobytes(), dtype="<i2").astype("float32") / 32768.0
        )[:, None]
    if data.size == 0:
        return False
    mono = data.mean(axis=1)
    rms = float(np.sqrt((mono ** 2).mean()))
    return 20.0 * math.log10(max(rms, 1e-12)) > SEPARATION_MIN_VOCAL_DBFS


def _discard_separation(result: Optional[Dict[str, Any]]) -> None:
    """删掉不可用的分离产物：各引擎按同名缓存，留着会让下一个引擎直接返回它。"""
    if not result:
        return
    for key in ("vocals", "accompaniment"):
        path = Path(str(result.get(key) or ""))
        if path.is_file():
            path.unlink(missing_ok=True)


def separate_song(src: Path, dest_dir: Path, device: str = "", model: str = "htdemucs") -> Dict[str, Any]:
    """把一首歌拆成 vocals / accompaniment（44.1k wav）。

    引擎顺序可用 `SVCSTUDIO_SEPARATOR` 指定：auto（默认）/ roformer / mdx23c / demucs。
    auto = RoFormer（有资源且可用时）→ MDX23C → Demucs；任何引擎给出近似静音的人声轨
    都会被丢弃并回退，避免下游拿到「只有伴奏」的输入。
    """
    global _ROFORMER_BROKEN
    dest_dir.mkdir(parents=True, exist_ok=True)
    vocals = dest_dir / (src.stem + ".vocals.wav")
    accomp = dest_dir / (src.stem + ".accompaniment.wav")
    if vocals.is_file() and accomp.is_file():
        return {"ok": True, "vocals": vocals, "accompaniment": accomp, "cached": True}

    # 引擎（RoFormer/MDX 会走上游 audio_decode 的 librosa.load）读不了
    # m4a/aac/wma/mp4 这类容器：先统一解码成 wav，再喂给引擎。
    if src.suffix.lower() not in {".wav", ".wave"}:
        import atexit
        import shutil
        import subprocess
        import tempfile

        # 解码到临时目录，但**保留原文件名**：引擎用 src.stem 命名输出，
        # 换成 xxx.decoded.wav 会让产物变成 xxx.decoded.vocals.wav，下游对不上。
        decoded_dir = Path(tempfile.mkdtemp(prefix="svc-dec-"))
        atexit.register(shutil.rmtree, decoded_dir, True)
        decoded = decoded_dir / (src.stem + ".wav")
        if not decoded.is_file():
            # **必须解成立体声**：分离器在单声道输入下会把伴奏也压成单声道，
            # BGM 的声场宽度在分离前就丢了，听感即「背景音乐变少」。
            ff = audio.find_ffmpeg()
            ok = False
            if ff:
                proc = subprocess.run(
                    [ff, "-v", "error", "-y", "-i", str(src), "-vn",
                     "-ac", "2", "-ar", "44100", "-c:a", "pcm_s16le", str(decoded)],
                    capture_output=True,
                )
                ok = proc.returncode == 0 and decoded.is_file()
            if not ok:
                # 没有 ffmpeg：用 soundfile 读双声道后自己写
                samples, sr = _read_multi(src)
                if samples.ndim == 1:
                    samples = np.stack([samples, samples], axis=1)
                pcm = (np.clip(samples, -1.0, 1.0) * 32767.0).astype(np.int16)
                audio.write_wav(decoded, pcm.reshape(-1), int(sr), samples.shape[1])
            _log(
                "[separate] 输入是 %s，已解码为 2 声道 wav（%.1fs）再分离"
                % (src.suffix, audio.read_wav(decoded).seconds)
            )
        src = decoded


    # 引擎顺序：RoFormer（有资源时）→ MDX23C → Demucs，可用 SVCSTUDIO_SEPARATOR 指定
    import os as _os

    choice = _os.environ.get("SVCSTUDIO_SEPARATOR", "auto").strip().lower()
    if choice in ("auto", "roformer", "bs-roformer", "bs_roformer", "mbr") and not _ROFORMER_BROKEN:
        try:
            rf = separate_song_roformer(src, dest_dir, device)
            if rf is not None:
                if _vocals_usable(rf):
                    return rf
                _ROFORMER_BROKEN = True
                _log("[separate] RoFormer 的人声轨接近静音，丢弃并回退到 MDX23C（本进程后续文件不再尝试）")
                _discard_separation(rf)
            elif choice != "auto":
                _log("[separate] RoFormer 资源不全（权重 / 配置 / bs_roformer 包），继续回退")
        except Exception as exc:  # noqa: BLE001
            _log(f"[separate] RoFormer 失败，回退：{exc}")
    if choice != "demucs":
        try:
            mdx_result = separate_song_mdx(src, dest_dir, device)
            if mdx_result is not None:
                if _vocals_usable(mdx_result):
                    return mdx_result
                _log("[separate] MDX23C 的人声轨接近静音，丢弃并回退到 Demucs")
                _discard_separation(mdx_result)
            # 返回 None 表示权重/配置没装上，不会抛异常，所以这里必须显式提示
            _log(
                "[separate] 找不到 MDX23C 权重或 mdx_model_data 配置，改用 Demucs；"
                "分离质量会明显下降（UVR5 模型优先级更高）"
            )
        except Exception as exc:  # noqa: BLE001
            _log(f"[separate] MDX23C 失败，回退 Demucs：{exc}")
    from demucs.api import Separator
    # Demucs 自己用 PATH 找 ffmpeg，找不到就报 "FFmpeg is not installed"
    _ff = audio.find_ffmpeg()
    if _ff:
        _os.environ["PATH"] = str(Path(_ff).parent) + _os.pathsep + _os.environ.get("PATH", "")
    from demucs.audio import save_audio

    # shifts>1 与更大的 overlap 能显著减少分离伪影（代价是更慢），可用环境变量调整
    shifts = int(_os.environ.get("SVCSTUDIO_DEMUCS_SHIFTS", "2"))
    overlap = float(_os.environ.get("SVCSTUDIO_DEMUCS_OVERLAP", "0.75"))
    model = _os.environ.get("SVCSTUDIO_DEMUCS_MODEL", model)
    separator = Separator(
        model=model,
        device=_pick_device(device),
        shifts=max(1, shifts),
        overlap=min(max(overlap, 0.1), 0.9),
        progress=False,
    )
    _origin, stems = separator.separate_audio_file(str(src))
    save_audio(stems["vocals"], str(vocals), separator.samplerate)

    # 伴奏 = 其余所有声部的和
    other: Optional[np.ndarray] = None
    for name, tensor in stems.items():
        if name == "vocals":
            continue
        arr = tensor.detach().cpu().numpy()
        other = arr if other is None else other + arr
    if other is None:
        raise RuntimeError("分离失败：Demucs 没有输出伴奏声部")

    from demucs.audio import save_audio as save

    import torch

    save(torch.from_numpy(other), str(accomp), separator.samplerate)
    result = {
        "ok": True,
        "vocals": vocals,
        "accompaniment": accomp,
        "cached": False,
        "engine": f"demucs:{model}",
    }
    if not _vocals_usable(result):
        _discard_separation(result)
        raise RuntimeError("分离失败：所有引擎都没有分离出可用人声（人声轨接近静音）")
    return result



def _mdx_overlap() -> int:
    """MDX 的重叠倍数：越大边界伪影越少、耗时线性上升。默认 8，可用环境变量调。"""
    import os

    try:
        return max(1, int(os.environ.get("SVCSTUDIO_MDX_OVERLAP", "8")))
    except ValueError:
        return 8


def _separator_asset(name: str) -> Optional[Path]:
    """分离模型与配置放在 <安装目录>\\resources\\separator（由 Rust 传入环境变量）。"""
    import os

    for key in ("SVCSTUDIO_SEPARATOR_DIR", "SVCSTUDIO_UPSTREAM_DIR"):
        root = os.environ.get(key, "")
        if not root:
            continue
        candidate = Path(root) / name
        if candidate.exists():
            return candidate
    return None


def separate_song_mdx(src: Path, dest_dir: Path, device: str = "") -> Optional[Dict[str, Any]]:
    """用 UVR5 MDX23C 分离人声（比 Demucs 干净、高频伪影少）。

    模型或配置缺失时返回 None，调用方回退 Demucs。
    """
    model_path = _separator_asset("MDX23C-8KFFT-InstVoc_HQ.ckpt")
    data_dir = _separator_asset("mdx_model_data")
    if model_path is None or data_dir is None:
        return None

    import importlib.util
    import os

    up = os.environ.get("SVCSTUDIO_UPSTREAM_DIR", "")
    if not up:
        return None
    mdx_py = Path(up) / "mdx_inference.py"
    dec_py = Path(up) / "audio_decode.py"
    if not mdx_py.is_file() or not dec_py.is_file():
        return None

    def _load(name: str, path: Path):
        spec = importlib.util.spec_from_file_location(name, path)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)  # type: ignore[union-attr]
        return mod

    mdx = _load("mdx_inference", mdx_py)
    dec = _load("audio_decode", dec_py)

    dest_dir.mkdir(parents=True, exist_ok=True)
    vocals = dest_dir / (src.stem + ".vocals.wav")
    accomp = dest_dir / (src.stem + ".accompaniment.wav")
    if vocals.is_file() and accomp.is_file():
        return {"ok": True, "vocals": vocals, "accompaniment": accomp, "cached": True, "engine": "mdx23c"}

    dev = _pick_device(device)
    mix, sr = dec.load_audio_stereo_at_sr(str(src), TARGET_SR)
    config_path = Path(data_dir) / "mdx_c_configs" / "model_2_stem_full_band_8k.yaml"
    if not config_path.is_file():
        return None

    import soundfile as sf
    import torch

    config = mdx.load_mdx_c_config(str(config_path))
    model = mdx.TFC_TDF_net(config, dev)
    state = torch.load(str(model_path), map_location="cpu", weights_only=False)
    model.load_state_dict(state)
    model.to(dev).eval()

    result = mdx.mdx_c_separate(model, config, mix, dev, overlap=_mdx_overlap(), batch_size=1)
    if not isinstance(result, dict):
        return None

    written = {}
    vocal_audio = None
    for stem_name, audio_arr in result.items():
        arr = np.asarray(audio_arr).squeeze()
        while arr.ndim > 2:
            arr = arr[0]
        if arr.ndim == 2 and arr.shape[0] <= arr.shape[1]:
            arr = arr.T
        key = stem_name.lower()
        target = vocals if "vocal" in key else accomp
        sf.write(str(target), arr, TARGET_SR, subtype="FLOAT")
        written[key] = target
        if target is vocals:
            vocal_audio = arr

    if vocals not in written.values():
        return None
    if not accomp.is_file() and vocal_audio is not None:
        # 单 stem 模型只输出人声：伴奏 = 原曲 - 人声
        vmat = vocal_audio if vocal_audio.ndim == 1 else vocal_audio.T  # (C, T)
        acc = mix[:, : vmat.shape[1]] - vmat
        sf.write(str(accomp), acc.T, TARGET_SR, subtype="FLOAT")
    return {"ok": True, "vocals": vocals, "accompaniment": accomp, "cached": False, "engine": "mdx23c"}

def _read(path: Path) -> tuple[np.ndarray, int]:
    """读音频成 (float32 单声道, 采样率)。

    wav 用自研解析，**必须按 channels 下混**：立体声 wav 的 samples 是 LRLR 交织的
    一维数组，直接当单声道会把时长翻倍、内容错乱（实测混音输出 337s vs 源 168s，
    背景音乐听起来"变少/变怪"就是这个原因）。
    flac/ogg 走 soundfile；m4a/aac/wma/mp4 这类容器 libsndfile 不认识，
    回落到 ffmpeg。
    """
    try:
        wav = audio.read_wav(path)
        if wav.channels > 1:
            data = np.asarray(wav.mono(), dtype=np.int16).astype(np.float32) / 32768.0
        else:
            data = np.asarray(wav.samples, dtype=np.int16).astype(np.float32) / 32768.0
        return data, wav.sample_rate
    except Exception:
        return audio.decode_any(path)


def _read_multi(path: Path) -> tuple[np.ndarray, int]:
    """读音频并**保留声道**：返回一维（单声道）或 (帧数, 声道) 的 float32。

    混音要保住伴奏的立体声：分离模型的伴奏 stem 是 2 声道，下混成单声道会丢
    声场宽度，听感就是「背景音乐变少」。
    """
    try:
        wav = audio.read_wav(path)
        arr = np.frombuffer(wav.samples.tobytes(), dtype="<i2").astype(np.float32) / 32768.0
        if wav.channels > 1 and arr.size % wav.channels == 0:
            arr = arr.reshape(-1, wav.channels)
            if arr.shape[1] > 2:
                arr = arr[:, :2]
        return arr, wav.sample_rate
    except Exception:
        pass
    try:
        import soundfile as sf

        data, sr = sf.read(str(path), dtype="float32", always_2d=True)
        if data.shape[1] > 2:
            data = data[:, :2]
        return (data[:, 0] if data.shape[1] == 1 else data), int(sr)
    except Exception:
        return audio.decode_any(path)


def mix_tracks(vocal: Path, accompaniment: Path, out_path: Path, vocal_gain: float = 1.0) -> Dict[str, Any]:
    """人声 + 原伴奏混音；伴奏是立体声就输出立体声（保住 BGM 声场）。"""
    v, v_sr = _read(vocal)
    a, a_sr = _read_multi(accompaniment)
    if v_sr != TARGET_SR:
        v = _resample(v, v_sr, TARGET_SR)
    if a_sr != TARGET_SR:
        a = _resample(a, a_sr, TARGET_SR)

    stereo = a.ndim == 2 and a.shape[1] >= 2
    if stereo:
        a = a[:, :2]
        vocal_track = np.stack([v, v], axis=1)
    else:
        a = np.asarray(a).reshape(-1)
        vocal_track = v

    n = max(vocal_track.shape[0], a.shape[0])
    # 时长必须基本一致：曾经因为把立体声 wav 当单声道读，伴奏长度翻倍，
    # 混出来 337s（源 168s），听起来像「背景音乐变少/变怪」。
    warning = ""
    if vocal_track.shape[0] and a.shape[0]:
        ratio = max(vocal_track.shape[0], a.shape[0]) / min(vocal_track.shape[0], a.shape[0])
        if ratio > 1.25:
            warning = f"人声与伴奏时长相差 {ratio:.2f} 倍"
        # 接近 2 倍几乎只可能是「立体声被当单声道」回归：直接截断，
        # 绝不再输出两倍时长。其它差异（人声被切掉头尾）保留伴奏尾巴。
        if ratio >= 1.9 or ratio > 3.0:
            warning += "，已按较短者截断"
            n = min(vocal_track.shape[0], a.shape[0])
    if stereo:
        vocal_track = np.pad(vocal_track, ((0, max(0, n - vocal_track.shape[0])), (0, 0)))[:n]
        a = np.pad(a, ((0, max(0, n - a.shape[0])), (0, 0)))[:n]
    else:
        vocal_track = np.pad(vocal_track, (0, max(0, n - vocal_track.shape[0])))[:n]
        a = np.pad(a, (0, max(0, n - a.shape[0])))[:n]
    mixed = vocal_track * float(vocal_gain) + a

    peak = float(np.max(np.abs(mixed))) if n else 0.0
    gain = 1.0
    if peak > 0.98:
        gain = 0.98 / peak
        mixed = mixed * gain

    pcm = np.clip(mixed * 32767.0, -32768, 32767).astype(np.int16)
    channels = 2 if stereo else 1
    audio.write_wav(out_path, pcm.reshape(-1), TARGET_SR, channels)
    return {
        "output": str(out_path),
        "seconds": round(n / TARGET_SR, 3),
        "channels": channels,
        "appliedGain": round(gain, 4),
        "peak": round(peak, 4),
        "warning": warning,
    }


def _resample(data: np.ndarray, sr: int, target: int) -> np.ndarray:
    if sr == target:
        return data
    try:
        import librosa

        return librosa.resample(data, orig_sr=sr, target_sr=target)
    except Exception:
        # 最邻近兜底，保证长度与采样率正确
        idx = np.linspace(0, len(data) - 1, int(len(data) * target / sr))
        return data[idx.astype(np.int64)]


def cleanup(workdir: Path) -> None:
    shutil.rmtree(workdir, ignore_errors=True)
