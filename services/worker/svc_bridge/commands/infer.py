"""推理执行：批次目录、参数映射、批量隔离、指标报告。

真正的模型调用在 `_real_runner`（延迟导入上游 `inference.infer_tool.Svc`）。
测试注入 `runner`，因此批次/失败隔离/报告逻辑不依赖 torch 与真实权重。
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import shutil
import sys
import time
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

from . import vocal_mix
from .. import audio
from ..audio import clipping_ratio, peak_dbfs, protect_peak, read_wav, resample_linear, to_mono_if_needed, write_wav

Runner = Callable[[Dict[str, Any], Path], None]

TARGET_SR = 44100


def resolve_device(explicit: Optional[str] = None, cuda_available: Optional[bool] = None) -> str:
    """推理设备：显式优先；否则有 CUDA 用 cuda，没有就 cpu。

    上游 `Svc(device=None)` 自己也会这样选，但我们把结果写进报告，
    用户能一眼看出"为什么这么慢"。
    """
    if explicit:
        return explicit
    if cuda_available is None:
        try:
            import torch  # noqa: F401

            cuda_available = bool(__import__("torch").cuda.is_available())
        except Exception:  # noqa: BLE001
            cuda_available = False
    return "cuda" if cuda_available else "cpu"


def _now_stamp() -> str:
    return time.strftime("%Y%m%d-%H%M", time.localtime())


def _sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def params_hash(params: Dict[str, Any]) -> str:
    payload = json.dumps(params, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def to_svc_kwargs(params: Dict[str, Any], spk: str, raw_audio_path: Path) -> Dict[str, Any]:
    """UI 参数 → 上游 `Svc.slice_inference` 关键字（名字严格对齐 inference_main.py）。"""
    return {
        "raw_audio_path": str(raw_audio_path),
        "spk": spk,
        "tran": int(params.get("trans") or 0),
        "slice_db": int(params.get("sliceDb") or -40),
        "cluster_infer_ratio": float(params.get("clusterInferRatio") or 0.0),
        "auto_predict_f0": bool(params.get("autoPredictF0")),
        "noice_scale": float(params.get("noiseScale") or 0.4),
        "pad_seconds": float(params.get("padSeconds") or 0.5),
        # 0/未填时给 25s 上限：整首歌一次性推理会直接打爆显存（实测 17GB）
        "clip_seconds": float(params.get("clip") or 0.0) or 25.0,
        "lg_num": float(params.get("linearGradient") or 0.0),
        "lgr_num": float(params.get("linearGradientRetain") or 0.75),
        "f0_predictor": params.get("f0Predictor"),
        "enhancer_adaptive_key": int(params.get("enhancerAdaptiveKey") or 0),
        "cr_threshold": float(params.get("f0FilterThreshold") or 0.05),
        "k_step": int(params.get("kStep") or 100),
        "use_spk_mix": bool(params.get("useSpkMix")),
        "second_encoding": bool(params.get("secondEncoding")),
        "loudness_envelope_adjustment": float(params.get("loudnessEnvelopeAdjustment") or 1.0),
    }


def _f0_median(path: Path, fmin: float = 60.0, fmax: float = 1100.0) -> Optional[float]:
    """测一段音频的基频中位（Hz）；失败返回 None（审计用，绝不能影响推理）。"""
    try:
        import librosa  # type: ignore
        import numpy as np

        # 不能直接用 librosa.load：m4a/aac 这类容器它读不了（libsndfile 报
        # Format not recognised），统一走 audio.decode_any（必要时回落 ffmpeg）
        data, native_sr = audio.decode_any(path)
        sr = 22050
        if native_sr != sr and len(data):
            data = librosa.resample(data, orig_sr=native_sr, target_sr=sr)
        if len(data) < sr // 2:
            return None
        f0, voiced, _ = librosa.pyin(
            data, fmin=fmin, fmax=fmax, sr=sr, frame_length=2048, hop_length=512
        )
        mask = voiced & np.isfinite(f0) & (f0 > 0)
        return float(np.median(f0[mask])) if bool(mask.any()) else None
    except Exception:  # noqa: BLE001
        return None


def _f0_audit(
    before_path: Path, after_path: Path, trans: int, target_hz: float
) -> Dict[str, Any]:
    """F0 审计：源 → 期望（理论升调）→ 输出实测，并给升调建议。

    `applied` 是这次推理最关键的诊断：如果实测输出没有按 trans 移动，
    说明变调没生效（界面应给出警告，而不是让用户以为调过了）。
    """
    before = _f0_median(before_path)
    after = _f0_median(after_path)
    expected = before * 2 ** (trans / 12.0) if before else None
    applied: Optional[bool] = None
    if before and expected and after:
        # 允许 1.5 半音误差（约 9%）:分离/混音会轻微影响基频估计
        applied = abs(12 * math.log2(after / expected)) <= 1.5

    # 模型自行重定音高：trans=0 但输出明显偏离源音高（≥6 半音≈半个八度），
    # 说明源音高远在模型训练音域之外，模型把它"搬"进了自己的音域——
    # 这是沙哑的典型成因，必须单独标出来，不能只报"变调没生效"。
    register_mismatch = False
    shift_semitones: Optional[float] = None
    if before and after:
        shift_semitones = round(12 * math.log2(after / before), 1)
        if trans == 0 and abs(shift_semitones) >= 6:
            register_mismatch = True

    # 升调建议以「实际落点」为准：模型可能已经自己搬了音高，
    # 这时再按源音高给建议（比如 +22）会把用户带偏。
    anchor = after if after else before
    suggest = None
    if anchor and anchor > 0 and target_hz > 0:
        semis = round(12 * math.log2(target_hz / anchor))
        if abs(semis) >= 2:
            suggest = semis
    return {
        "beforeHz": round(before, 1) if before else None,
        "expectedHz": round(expected, 1) if expected else None,
        "afterHz": round(after, 1) if after else None,
        "transSemitones": trans,
        "applied": applied,
        "shiftSemitones": shift_semitones,
        "registerMismatch": register_mismatch,
        "suggestTransSemitones": suggest,
        "targetHz": round(target_hz, 1),
    }


def normalize_input(src: Path, dst: Path) -> None:
    """推理输入统一成 44.1k 单声道、峰值 -1dBFS；原文件不动。"""
    source = src
    from .dataset_convert import _convert_one, find_ffmpeg

    ffmpeg = find_ffmpeg()
    if src.suffix.lower() not in {".wav", ".wave"}:
        # 非 wav（mp3/m4a/flac…）先解码成临时 wav，再走后面的统一处理
        if ffmpeg is None:
            raise RuntimeError("找不到 ffmpeg，无法解码非 wav 输入（安装包应内置 ffmpeg）")
        decoded = dst.with_name(dst.stem + ".decoded.wav")
        _convert_one(ffmpeg, src, decoded)
        source = decoded
    else:
        probe = read_wav(src)
        if (probe.sample_rate != TARGET_SR or probe.channels != 1) and ffmpeg is not None:
            # 非 44.1k 单声道 wav 也交给 ffmpeg：线性插值不做抗混叠，会引入"电音"
            converted = dst.with_name(dst.stem + ".converted.wav")
            _convert_one(ffmpeg, src, converted)
            source = converted
    try:
        wav = read_wav(source)
    finally:
        if source is not src:
            source.unlink(missing_ok=True)
    mono = to_mono_if_needed(wav)
    # 不能裁静音：分离路径是「转换后的人声 + 整段伴奏」混音，一旦把输入的人声头部静音裁掉，
    # 人声就会相对伴奏整体提前（现场：前奏几秒的歌，输出人声提前同样时长）。
    # 静音交给切片器（slice_db）和混音阶段处理，这里必须保持时长不变。
    trimmed = mono
    resampled = resample_linear(trimmed, wav.sample_rate, TARGET_SR)
    write_wav(dst, protect_peak(resampled, -1.0), TARGET_SR, 1)


def prepare_batch(
    root: Path, batch_name: str, inputs: List[Path]
) -> tuple[Path, List[tuple[Path, str]]]:
    """返回 (批次目录, 预处理失败清单)。单个坏文件不能拖垮整批。"""
    batch = root / "outputs" / f"{_now_stamp()}_{batch_name}"
    (batch / "inputs").mkdir(parents=True, exist_ok=True)
    failures: List[tuple[Path, str]] = []
    for src in inputs:
        try:
            # 统一落到 .wav：下游读取与输出命名都以 wav 为准
            normalize_input(src, batch / "inputs" / (src.stem + ".wav"))
        except Exception as exc:  # noqa: BLE001 - 坏文件进失败清单
            failures.append((src, f"{type(exc).__name__}: {exc}"))
    return batch, failures


def _latest_diffusion_model(directory: Path) -> Optional[Path]:
    """在 logs/44k/diffusion 里找最新的 model_<step>.pt。

    训练保存的是 model_6000.pt 这类带步数的文件，而推理曾经写死 model_0.pt，
    于是即使勾了「浅扩散」，Svc 也只会打印 "No diffusion model found" 然后静默退回。
    """
    pat = re.compile(r"model_(\d+)\.pt$")
    candidates = []
    try:
        for path in Path(directory).glob("model_*.pt"):
            matched = pat.match(path.name)
            if matched:
                candidates.append((int(matched.group(1)), path))
    except OSError:
        return None
    return max(candidates)[1] if candidates else None


def _resolve_diffusion_model(configured: Optional[str]) -> Optional[Path]:
    if configured:
        candidate = Path(configured)
        if candidate.is_file():
            return candidate
    return _latest_diffusion_model(Path("logs/44k/diffusion"))


def _real_runner_factory(
    model_path: str,
    config_path: str,
    diffusion_model_path: Optional[str],
    diffusion_config_path: Optional[str],
    cluster_model_path: str,
    enhance: bool,
    shallow_diffusion: bool,
    only_diffusion: bool,
    feature_retrieval: bool,
    device: Optional[str] = None,
) -> Runner:
    # 延迟导入：没有 torch 时给出可读错误，而不是在 import 阶段炸掉整个 worker。
    from inference.infer_tool import Svc  # type: ignore
    import soundfile  # type: ignore

    svc = Svc(
        model_path,
        config_path,
        device,
        cluster_model_path,
        enhance,
        diffusion_model_path or "logs/44k/diffusion/model_0.pt",
        diffusion_config_path or "logs/44k/diffusion/config.yaml",
        shallow_diffusion,
        only_diffusion,
        False,
        feature_retrieval,
    )

    def runner(kwargs: Dict[str, Any], output: Path) -> None:
        audio = svc.slice_inference(**kwargs)
        soundfile.write(str(output), audio, svc.target_sample, format=output.suffix.lstrip(".") or "flac")

    return runner


def _samples_of(path: Path):
    """读样点做峰值/削波统计：wav 用自研解析，其它格式用 soundfile。"""
    if path.suffix.lower() in {".wav", ".wave"}:
        try:
            return read_wav(path).samples
        except Exception:  # noqa: BLE001
            pass
    try:
        import array

        import numpy as np
        import soundfile  # type: ignore

        data, _ = soundfile.read(str(path), dtype="float32", always_2d=False)
        data = np.clip(np.asarray(data).reshape(-1), -1.0, 1.0)
        ints = (data * 32767.0).astype("<i2")
        return array.array("h", ints.tobytes())
    except Exception:  # noqa: BLE001
        return None


def _peak_dbfs(path: Path) -> float:
    samples = _samples_of(path)
    return peak_dbfs(samples) if samples is not None else 0.0


def _clip_ratio(path: Path) -> float:
    samples = _samples_of(path)
    return clipping_ratio(samples) if samples is not None else 0.0


def _seconds_of(path: Path) -> float:
    """读音频时长：wav 用自研解析，其它格式先 soundfile，再看 ffmpeg。

    m4a/aac 这类容器 soundfile 不认（Format not recognised），
    拿不到时长会让进度条按 3 分钟瞎估，所以补一条 ffmpeg 解析 `Duration:` 的路径。
    """
    if path.suffix.lower() in {".wav", ".wave"}:
        try:
            return read_wav(path).seconds
        except Exception:  # noqa: BLE001
            pass
    try:
        import soundfile  # type: ignore

        info = soundfile.info(str(path))
        return float(info.frames) / float(info.samplerate or 1)
    except Exception:  # noqa: BLE001
        pass

    ff = audio.find_ffmpeg()
    if not ff:
        return 0.0
    import re
    import subprocess

    try:
        proc = subprocess.run([ff, "-i", str(path)], capture_output=True, text=True, errors="ignore")
    except Exception:  # noqa: BLE001
        return 0.0
    match = re.search(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)", proc.stderr or "")
    if not match:
        return 0.0
    hours, minutes, seconds = match.groups()
    return int(hours) * 3600 + int(minutes) * 60 + float(seconds)



def resolve_spk(config_path: str, spk: str) -> tuple[str, str]:
    """上游按 config.json 的 spk 表校验说话人；名字对不上时退回表里的第一个。

    返回 (实际使用的 spk, 提示信息)。提示信息为空表示无需告知。
    """
    try:
        data = json.loads(Path(config_path).read_text(encoding="utf-8"))
    except Exception:
        return spk, ""
    table = data.get("spk") or {}
    if not isinstance(table, dict) or not table:
        return spk, ""
    if spk in table:
        return spk, ""
    first = next(iter(table))
    return first, f"模型里的说话人是「{first}」，请求的「{spk}」不存在，已自动改用「{first}」"



def cleanup_intermediates(batch: Path) -> None:
    """删掉推理用的临时副本：inputs/（参考音频拷贝）与 stems/（分离中间件）。

    用户的原始文件在别处，这里只是副本；留着既占空间又容易和训练素材混淆。
    """
    import shutil

    for name in ("inputs", "stems"):
        shutil.rmtree(batch / name, ignore_errors=True)

def run_batch(
    root: Path,
    model_path: str,
    config_path: str,
    params: Dict[str, Any],
    spk: str,
    inputs: List[Path],
    batch_name: str = "batch",
    runner: Optional[Runner] = None,
    runner_factory: Optional[Callable[[], Runner]] = None,
    on_item: Optional[Callable[[int, int, Dict[str, Any]], None]] = None,
) -> Dict[str, Any]:
    resolved_spk, spk_note = resolve_spk(config_path, spk)
    spk = resolved_spk

    batch, prep_failures = prepare_batch(root, batch_name, inputs)
    out_dir = batch / "outputs"
    out_dir.mkdir(parents=True, exist_ok=True)

    if runner is None:
        if bool(params.get("shallowDiffusion")):
            resolved = _resolve_diffusion_model(params.get("diffusionModelPath"))
            if resolved is None:
                print(
                    "[infer] 浅扩散已勾选，但没有找到 logs/44k/diffusion/model_*.pt；"
                    "本次退回普通推理（先训练扩散模型再勾选）",
                    file=sys.stderr,
                )
                params["shallowDiffusion"] = False
            else:
                params["diffusionModelPath"] = str(resolved)
                params["diffusionConfigPath"] = str(resolved.parent / "config.yaml")
                print(f"[infer] 浅扩散模型：{resolved.name}", file=sys.stderr)
        if runner_factory is None:
            runner = _real_runner_factory(
                model_path,
                config_path,
                params.get("diffusionModelPath"),
                params.get("diffusionConfigPath"),
                params.get("clusterModelPath") or "",
                bool(params.get("enhance")),
                bool(params.get("shallowDiffusion")),
                bool(params.get("onlyDiffusion")),
                bool(params.get("featureRetrieval")),
                device=resolve_device(params.get("device")),
            )
        else:
            runner = runner_factory()

    fmt = str(params.get("wavFormat") or "flac")
    items: List[Dict[str, Any]] = []
    started_all = time.time()

    for src, error in prep_failures:
        items.append(
            {
                "input": str(src),
                "inputSha256": None,
                "output": None,
                "status": "failed",
                "error": error,
            }
        )

    failed_sources = {str(src) for src, _ in prep_failures}
    for src in inputs:
        if str(src) in failed_sources:
            continue
        staged = batch / "inputs" / (src.stem + ".wav")
        out_path = out_dir / f"{Path(src.name).stem}.{fmt}"
        item: Dict[str, Any] = {
            "input": str(staged),
            "inputSha256": _sha256_file(staged) if staged.is_file() else None,
            "output": str(out_path),
            "status": "queued",
        }
        separate = bool(params.get("separateVocals", True))
        source_for_infer = staged
        accompaniment = None
        if separate:
            try:
                # 用**原始文件**分离：staged 已经把立体声降混成单声道，
                # 而分离器是按立体声训练的，先降混会丢掉它区分人声/伴奏的空间信息。
                stems = vocal_mix.separate_song(src, batch / "stems", params.get("device", ""))
                if stems.get("ok"):
                    vocals_path = Path(stems["vocals"])
                    vocal_norm = batch / "inputs" / (src.stem + ".vocals.wav")
                    normalize_input(vocals_path, vocal_norm)  # 分离后的人声再统一成 44.1k 单声道
                    source_for_infer = vocal_norm
                    accompaniment = Path(stems["accompaniment"])
                    item["separated"] = True
            except Exception as exc:  # noqa: BLE001 - 分离失败就退回整段转换
                item["separateError"] = f"{type(exc).__name__}: {exc}"

        try:
            kwargs = to_svc_kwargs(params, spk, source_for_infer)
            t0 = time.time()
            converted = out_dir / f"{Path(src.name).stem}.vocals.{fmt}" if accompaniment else out_path
            runner(kwargs, converted)
            if accompaniment is not None:
                vocal_mix.mix_tracks(converted, accompaniment, out_path)
            elapsed = time.time() - t0
            seconds_out = _seconds_of(out_path)
            seconds_in = _seconds_of(staged)
            item.update(
                {
                    "status": "ok",
                    "rtf": round(elapsed / seconds_in, 3) if seconds_in else None,
                    "secondsIn": round(seconds_in, 3),
                    "secondsOut": round(seconds_out, 3),
                    "peakDbfs": round(_peak_dbfs(out_path), 2),
                    "clipRatio": round(_clip_ratio(out_path), 6),
                    # F0 审计：源 → 期望（升调后）→ 输出实测；applied=False 说明变调没生效
                    "f0": _f0_audit(
                        source_for_infer,
                        converted,
                        int(params.get("trans") or 0),
                        float(params.get("targetF0") or 300.0),
                    ),
                }
            )
        except Exception as exc:  # noqa: BLE001 - 单条失败不能拖垮批次
            item.update({"status": "failed", "error": f"{type(exc).__name__}: {exc}"})
        if on_item is not None:
            try:
                on_item(len(items) + 1, len(inputs), item)
            except Exception:  # noqa: BLE001
                pass
        items.append(item)

    ok = sum(1 for i in items if i["status"] == "ok")
    failed = len(items) - ok
    status = "succeeded" if failed == 0 else ("failed" if ok == 0 else "succeeded_with_errors")

    cleanup_intermediates(batch)

    report = {
        "schema": "svcstudio.infer/1",
        "batch": str(batch),
        "createdAt": time.strftime("%Y-%m-%dT%H:%M:%S%z", time.localtime()),
        "modelPath": model_path,
        "configPath": config_path,
        "spk": spk,
        "spkNote": spk_note,
        "device": resolve_device(params.get("device")),
        "params": params,
        "paramsHash": params_hash(params),
        "items": items,
        "summary": {
            "ok": ok,
            "failed": failed,
            "status": status,
            "elapsedSeconds": round(time.time() - started_all, 1),
        },
    }

    report_path = batch / "report.json"
    tmp = report_path.with_suffix(".json.tmp")
    tmp.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, report_path)
    return report


def retry_failed(report: Dict[str, Any], runner: Runner, fmt: Optional[str] = None) -> Dict[str, Any]:
    """只重跑失败项；成功项保持原样。"""
    items = report["items"]
    fmt = fmt or str(report["params"].get("wavFormat") or "flac")
    for item in items:
        if item["status"] == "ok":
            continue
        if not item.get("input") or not item.get("output"):
            item["error"] = "原始输入不可用（导入阶段就失败了），需要重新提供文件"
            continue
        src = Path(item["input"])
        out_path = Path(item["output"])
        try:
            runner(to_svc_kwargs(report["params"], report.get("spk", ""), src), out_path)
            wav = read_wav(out_path)
            item.update(
                {
                    "status": "ok",
                    "secondsOut": round(wav.seconds, 3),
                    "peakDbfs": round(peak_dbfs(wav.samples), 2),
                    "clipRatio": round(clipping_ratio(wav.samples), 6),
                }
            )
            item.pop("error", None)
        except Exception as exc:  # noqa: BLE001
            item["error"] = f"{type(exc).__name__}: {exc}"
    ok = sum(1 for i in items if i["status"] == "ok")
    failed = len(items) - ok
    report["summary"].update(
        {
            "ok": ok,
            "failed": failed,
            "status": "succeeded" if failed == 0 else ("failed" if ok == 0 else "succeeded_with_errors"),
        }
    )
    return report
