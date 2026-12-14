"""训练编排：命令构造、冒烟配置、日志解析与 100 步优雅停止。

冒烟不伪造训练：真的启动 `train.py`，只是把 `eval_interval` 降到 50 保证 100 步内落盘，
并在读到第 100 步后终止整棵进程树（Windows 上 train.py 会派生 DataLoader 子进程）。
"""

from __future__ import annotations

import json
import os
import platform
import re
import subprocess
import sys
import time
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

from .. import exit_codes

Emitter = Callable[[Dict[str, Any]], None]

STEP_RE = re.compile(r"Losses:\s*\[([^\]]*)\],\s*step:\s*(\d+)")
# 扩散训练（train_diff.py）的日志行：
# epoch: 791 |   1/  8 | logs/44k/diffusion | batch/s: 5.51 | lr: 0.0001 | loss: 0.033 | ... | step: 6330
DIFF_STEP_RE = re.compile(
    r"epoch:\s*(\d+)\s*\|\s*(\d+)\s*/\s*(\d+)\b.*?loss:\s*([0-9.eE+-]+).*?step:\s*(\d+)"
)
EPOCH_RE = re.compile(r"Train Epoch:\s*(\d+)")
OOM_HINTS = ("out of memory", "outofmemory")


def _now() -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S%z", time.localtime())


# 训练子进程是自己独占显存的，worker 无法直接读它的 torch 显存计数器；
# 用 nvidia-smi 采样整卡占用作为近似（对单任务训练，误差来自桌面/其他进程的尾部占用）。
_VRAM_QUERY = ("nvidia-smi", "--query-gpu=memory.used", "--format=csv,noheader,nounits")


def sample_vram_mb() -> Optional[int]:
    """采样显存占用（MB）；没有 nvidia-smi 时返回 None，绝不影响训练。"""
    try:
        proc = subprocess.run(
            list(_VRAM_QUERY), capture_output=True, text=True, timeout=3
        )
        if proc.returncode != 0:
            return None
        first = (proc.stdout or "").strip().splitlines()
        if not first:
            return None
        # 有的驱动会带单位（"5830 MiB"），只取第一个数字
        match = re.search(r"(\d+(?:\.\d+)?)", first[0])
        return int(float(match.group(1))) if match else None
    except Exception:  # noqa: BLE001
        return None



def build_smoke_config(
    src: str, dst: str, eval_interval: int = 50, log_interval: int = 10
) -> Dict[str, Any]:
    """复制正式配置并覆盖训练节奏；不修改原文件。"""
    doc = json.loads(Path(src).read_text(encoding="utf-8-sig"))
    train = doc.setdefault("train", {})
    train["eval_interval"] = eval_interval
    train["log_interval"] = log_interval
    train["keep_ckpts"] = 2
    target = Path(dst)
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_suffix(target.suffix + ".tmp")
    tmp.write_text(json.dumps(doc, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, target)
    return doc



def force_single_process_loader(config_path: str) -> None:
    """4.8.1 的 DataLoader 默认多进程；在 Windows 上由父进程 spawn 常崩，统一改成 0。"""
    try:
        path = Path(config_path)
        if not path.is_file():
            return
        doc = json.loads(path.read_text(encoding="utf-8-sig"))
        data = doc.setdefault("data", {})
        if data.get("n_workers") != 0:
            data["n_workers"] = 0
            path.write_text(json.dumps(doc, ensure_ascii=False, indent=2), encoding="utf-8")
    except Exception:  # noqa: BLE001
        pass

def build_argv(
    upstream: str,
    config_path: str,
    model_dir: str,
    python: Optional[str] = None,
    kind: str = "main",
) -> List[str]:
    py = python or "python"
    if kind == "diffusion":
        return [py, str(Path(upstream) / "train_diff.py"), "-c", config_path]
    return [py, str(Path(upstream) / "train.py"), "-c", config_path, "-m", model_dir]


def _kill_tree(proc: "subprocess.Popen[str]") -> None:
    """终止训练进程及其派生进程。Windows 用 taskkill /T，其它平台直接 kill。"""
    if platform.system() == "Windows":
        from ..procwin import no_window_kwargs

        subprocess.run(
            ["taskkill", "/T", "/F", "/PID", str(proc.pid)],
            capture_output=True,
            check=False,
            **no_window_kwargs(),
        )
        return
    proc.kill()


def _parse_step(line: str) -> Optional[Dict[str, Any]]:
    match = STEP_RE.search(line)
    if not match:
        return _parse_diff_step(line)
    raw = match.group(1)
    losses: List[float] = []
    for token in raw.split(","):
        token = token.strip().replace("tensor(", "").rstrip(")")
        try:
            losses.append(float(token))
        except ValueError:
            return None
    if any(v != v or v in (float("inf"), float("-inf")) for v in losses):
        return {"diverged": True, "step": int(match.group(2)), "losses": losses}
    lr_match = re.search(r"lr:\s*([0-9.eE+-]+)", line)
    return {
        "step": int(match.group(2)),
        "losses": losses,
        "lr": float(lr_match.group(1)) if lr_match else None,
    }


def _parse_diff_step(line: str) -> Optional[Dict[str, Any]]:
    """解析扩散训练的日志行，返回 step / loss / epoch 信息。"""
    match = DIFF_STEP_RE.search(line)
    if not match:
        return None
    loss = float(match.group(4))
    step = int(match.group(5))
    if loss != loss or loss in (float("inf"), float("-inf")):
        return {"diverged": True, "step": step, "losses": [loss]}
    lr_match = re.search(r"lr:\s*([0-9.eE+-]+)", line)
    return {
        "step": step,
        "losses": [loss],
        "lr": float(lr_match.group(1)) if lr_match else None,
        "epoch": int(match.group(1)),
        "batch": int(match.group(2)),
        "batches": int(match.group(3)),
    }



def classify_oom(text: str) -> str:
    """区分两类“out of memory”：

    - cuda：显存不足（torch.cuda.OutOfMemoryError / CUDA out of memory）
    - host：主机内存不足（MemoryError / 无法分配）

    只有 cuda 才值得把 batch_size 减半重试；主机内存不足减 batch 没用。
    """
    lowered = text.lower()
    if "cuda out of memory" in lowered or "cudaerroroutofmemory" in lowered:
        return "cuda"
    if "outofmemoryerror" in lowered and "cuda" in lowered:
        return "cuda"
    if "memoryerror" in lowered or "out of memory" in lowered or "outofmemory" in lowered:
        return "host"
    return ""

def halve_batch_size(config_path: str, minimum: int = 1) -> Optional[int]:
    """OOM 自愈：把 train.batch_size 减半并原子写回；没有该字段就返回 None。"""
    path = Path(config_path)
    try:
        doc = json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, json.JSONDecodeError):
        return None
    train = doc.get("train")
    if not isinstance(train, dict):
        return None
    current = train.get("batch_size")
    if not isinstance(current, int) or current <= minimum:
        return None
    train["batch_size"] = max(minimum, current // 2)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(doc, ensure_ascii=False, indent=2), encoding="utf-8")
    os.replace(tmp, path)
    return int(train["batch_size"])

def _list_paths(config_path: Path) -> tuple[str, str]:
    """读配置里的 (training_files, validation_files)。"""
    train_rel, val_rel = "filelists/train.txt", "filelists/val.txt"
    try:
        cfg = json.loads(config_path.read_text(encoding="utf-8-sig"))
        data = cfg.get("data") or {}
        train_rel = data.get("training_files") or train_rel
        val_rel = data.get("validation_files") or val_rel
    except Exception:  # noqa: BLE001
        pass
    return train_rel, val_rel


def ensure_validation_file(project_path: Path, config_path: Path) -> Optional[str]:
    """验证集为空时用训练集前几条填充，返回提示文案（未处理时返回 None）。

    上游 `train.py` 的 `evaluate()` 在验证集为空时会直接崩：
        UnboundLocalError: cannot access local variable 'y_hat_mel'
    因为 eval 循环一次都没跑，`y_hat_mel` 从未赋值。新建项目如果预处理没产出
    val.txt，训练会在第一次 eval（默认第 50 步）失败。
    """
    train_rel, val_rel = _list_paths(config_path)
    train_path = Path(train_rel)
    if not train_path.is_absolute():
        train_path = project_path / train_rel
    val_path = Path(val_rel)
    if not val_path.is_absolute():
        val_path = project_path / val_rel

    if val_path.is_file():
        existing = [ln for ln in val_path.read_text(encoding="utf-8-sig").splitlines() if ln.strip()]
        if existing:
            return None  # 已有验证集，不动
    if not train_path.is_file():
        return None
    lines = [ln for ln in train_path.read_text(encoding="utf-8-sig").splitlines() if ln.strip()]
    if not lines:
        return None

    filler = lines[: min(5, len(lines))]
    val_path.parent.mkdir(parents=True, exist_ok=True)
    val_path.write_text("\n".join(filler) + "\n", encoding="utf-8")
    return (
        f"验证集 {val_rel} 为空，已自动用训练集前 {len(filler)} 条填充"
        "（上游空验证集会崩在 evaluate）"
    )


def dataset_readiness(project_path: Path, config_path: Path) -> Optional[Dict[str, str]]:
    """训练前置检查：数据集/文件清单为空时给出明确原因，而不是让 DataLoader 抛
    `num_samples should be a positive integer value, but got num_samples=0`。

    返回 None 表示可以训练；否则返回 {code, message, detail}。
    """
    # 1) 读配置里的文件清单路径（上游默认 filelists/train.txt）
    list_rel = "filelists/train.txt"
    try:
        cfg = json.loads(config_path.read_text(encoding="utf-8-sig"))
        list_rel = (cfg.get("data") or {}).get("training_files") or list_rel
    except Exception:  # noqa: BLE001
        pass
    list_path = Path(list_rel)
    if not list_path.is_absolute():
        list_path = project_path / list_rel
    lines = []
    if list_path.is_file():
        lines = [ln for ln in list_path.read_text(encoding="utf-8-sig").splitlines() if ln.strip()]

    # 2) 数据集目录里的 wav 数量（更直观，也是用户能理解的口径）
    wavs = 0
    dataset_dir = project_path / "dataset" / "44k"
    if dataset_dir.is_dir():
        wavs = sum(1 for p in dataset_dir.rglob("*.wav") if p.is_file())

    if wavs == 0 or not lines:
        return {
            "code": "SVC-3003",
            "message": "没有可训练的音频",
            "detail": (
                f"dataset/44k 下 {wavs} 个 wav，文件清单 {list_rel} 有 {len(lines)} 行；"
                "请先在数据集页导入素材并完成处理（分离/切片/精修）"
            ),
        }
    return None


def checkpoint_readiness(project_path: Path, model_dir: str) -> Optional[Dict[str, str]]:
    """续训前置检查：`G_*.pth` 与 `D_*.pth` 必须成对。

    上游 train.py 的续训代码块先加载 G 再加载 D；只要缺一个就抛异常，
    被 except 吞掉后打印 'load old checkpoint failed...'，然后 **global_step=0、权重随机初始化**。
    用户看到的是「从第 N 步继续」的按钮，实际从零开始——必须提前拦住。
    """
    dir_path = project_path / "logs" / model_dir
    if not dir_path.is_dir():
        return None  # 还没训过，正常首次训练

    def steps(pattern: str) -> set:
        found = set()
        for p in dir_path.glob(pattern):
            tail = p.stem.rsplit("_", 1)[-1]
            if tail.isdigit():
                found.add(tail)
        return found

    g_steps, d_steps = steps("G_*.pth"), steps("D_*.pth")
    if not g_steps and not d_steps:
        return None
    only_g = sorted(g_steps - d_steps)
    only_d = sorted(d_steps - g_steps)
    if only_g or only_d:
        bits = []
        if only_g:
            bits.append(f"缺 D_{'、D_'.join(only_g)}.pth")
        if only_d:
            bits.append(f"缺 G_{'、G_'.join(only_d)}.pth")
        return {
            "code": "SVC-5005",
            "message": "checkpoint 不完整，续训会静默从零开始",
            "detail": (
                f"{'；'.join(bits)}（目录 logs/{model_dir}）。"
                "上游加载失败后会 global_step=0 重新开始，等于丢掉之前的训练；"
                "请补齐配对的 G/D 文件，或删除该目录里的残留下标后从头训练"
            ),
        }
    return None


def run_train(
    project: str,
    upstream: str,
    config_path: str,
    model_dir: str,
    max_steps: Optional[int] = None,
    kind: str = "main",
    emit: Optional[Emitter] = None,
    train_script: Optional[str] = None,
    timeout_seconds: Optional[float] = None,
    retry_oom: bool = True,
    retry_crash: bool = True,
    _emit_result: bool = True,
) -> Dict[str, Any]:
    project_path = Path(project)
    _cfg = Path(config_path)
    if not _cfg.is_absolute():
        _cfg = project_path / config_path
    force_single_process_loader(str(_cfg))

    argv = build_argv(upstream, config_path, model_dir, kind=kind)
    if train_script:
        argv[1] = train_script
    env = {
        **os.environ,
        "PYTHONPATH": str(Path(upstream)),
        "SVCSTUDIO_UPSTREAM_DIR": str(Path(upstream)),
        "PYTHONUTF8": "1",
        "PYTHONIOENCODING": "utf-8",
        # 必须无缓冲：上游崩溃时，缓冲里的 traceback 会随进程一起丢失，
        # 用户只看到「训练失败」而没有任何原因（实测 tiny 配置就是这样静默退出的）。
        "PYTHONUNBUFFERED": "1",
    }

    def send(event: Dict[str, Any]) -> None:
        if emit is not None:
            emit(event)

    # 训练启动时是否已有 checkpoint：决定 "load old checkpoint failed" 是「真续训失败」
    # 还是「首次训练本来就没有 checkpoint」（上游对两种情况都打同一行，不能一律告警）
    logs_dir = project_path / "logs" / model_dir
    had_checkpoints = logs_dir.is_dir() and any(logs_dir.glob("G_*.pth"))

    # 前置检查：空数据集直接给明确错误，不启动训练进程
    # （否则 DataLoader 会抛 num_samples should be a positive integer, 用户看不懂）
    # 只在真正跑上游训练时检查：注入自定义 train_script 的场景（单元测试）不涉及数据集。
    blocked = dataset_readiness(project_path, _cfg) if train_script is None else None
    if blocked is None and train_script is None:
        blocked = checkpoint_readiness(project_path, model_dir)
    if blocked is not None:
        send(
            {
                "kind": "error",
                "code": blocked["code"],
                "message": blocked["message"],
                "cause": blocked["detail"],
                "retriable": False,
            }
        )
        result = {
            "schema": "svcstudio.train/1",
            "exitCode": 1,
            "lastStep": 0,
            "oom": False,
            "hostOom": False,
            "diverged": False,
            "stoppedForSmoke": False,
            "elapsedSeconds": 0.0,
            "modelDir": model_dir,
            "finishedAt": _now(),
            "code": blocked["code"],
            "message": blocked["message"],
            "detail": blocked["detail"],
        }
        if _emit_result:
            send({"kind": "result", "data": result})
        return result

    # 验证集为空时上游 evaluate() 会崩（UnboundLocalError: y_hat_mel），先补齐再训
    if train_script is None:
        val_note = ensure_validation_file(project_path, _cfg)
        if val_note:
            send({"kind": "log", "level": "warn", "message": val_note})

    send({"kind": "stage", "stage": kind, "message": f"启动训练：{' '.join(argv)}"})
    started = time.time()
    from ..procwin import no_window_kwargs

    proc = subprocess.Popen(
        argv,
        cwd=str(project_path),
        **no_window_kwargs(),
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
        encoding="utf-8",
        errors="replace",
        bufsize=1,
    )

    last_step = 0
    last_progress_at = 0.0
    oom = False
    host_oom = False
    diverged = False
    # 训练遥测：耗时与显存峰值（供界面算 ETA、显示峰值）
    vram_mb: Optional[int] = None
    vram_peak = 0
    last_vram_at = 0.0
    saw_traceback = False
    resumed_from_zero = False
    # 训练日志落盘：驱动重置/崩溃时事件里可能什么都没有，文件是唯一线索
    log_dir = Path(project) / "logs"
    log_dir.mkdir(parents=True, exist_ok=True)
    stderr_log = log_dir / f"train-{time.strftime('%Y%m%d-%H%M%S')}.stderr.log"
    log_file = open(stderr_log, "a", encoding="utf-8", errors="replace")
    stopped_for_smoke = False
    assert proc.stdout is not None
    try:
        for line in proc.stdout:
            line = line.rstrip("\n")
            log_file.write(line + "\n")
            log_file.flush()
            if "Traceback (most recent call last)" in line:
                saw_traceback = True
            # 上游续训失败时只打印这行、然后从零开始：必须让用户看见，而不是悄悄重训
            if "load old checkpoint failed" in line and had_checkpoints:
                resumed_from_zero = True
                send(
                    {
                        "kind": "log",
                        "level": "warn",
                        "message": (
                            "续训失败：上游没能加载已有 checkpoint，已从第 0 步重新开始"
                            "（此前训练没有继承）。请检查 logs 目录里的 G_*.pth 与 D_*.pth 是否成对"
                        ),
                    }
                )
            lowered = line.lower()
            oom_kind = classify_oom(lowered)
            if oom_kind == "cuda":
                oom = True
                send(
                    {
                        "kind": "error",
                        "code": "SVC-5001",
                        "message": "显存不足",
                        "cause": line,
                    }
                )
                break
            if oom_kind == "host":
                host_oom = True
                send(
                    {
                        "kind": "log",
                        "level": "error",
                        "message": "内存不足：这是主机 RAM 不足（不是显存），请关闭其他程序后重试",
                    }
                )
                break
            parsed = _parse_step(line)
            if parsed and parsed.get("diverged"):
                diverged = True
                send(
                    {
                        "kind": "error",
                        "code": "SVC-5002",
                        "message": "训练发散（NaN/Inf）",
                        "cause": line,
                    }
                )
                break
            if parsed:
                last_step = max(last_step, int(parsed["step"]))
                total = max_steps if max_steps else 0
                now_ts = time.time()
                # 限频采样（>=2s 一次）：每步都 fork nvidia-smi 会拖慢训练
                if now_ts - last_vram_at >= 2.0:
                    sampled = sample_vram_mb()
                    if sampled is not None:
                        vram_mb = sampled
                        vram_peak = max(vram_peak, sampled)
                    last_vram_at = now_ts
                is_diffusion_line = parsed.get("epoch") is not None
                should_send = (not is_diffusion_line) or (now_ts - last_progress_at >= 5.0)
                if should_send:
                    last_progress_at = now_ts
                    send(
                        {
                            "kind": "progress",
                            "stage": kind,
                            "step": last_step,
                            "total": total,
                            "losses": parsed["losses"],
                            "lr": parsed.get("lr"),
                            # 遥测：界面据此算 ETA、显示显存峰值
                            "elapsed": round(now_ts - started, 1),
                            "vramMb": vram_mb,
                            "vramPeakMb": vram_peak or None,
                        }
                    )
                if max_steps and last_step >= max_steps:
                    stopped_for_smoke = True
                    break
            else:
                epoch = EPOCH_RE.search(line)
                if epoch:
                    send({"kind": "log", "level": "info", "message": line})
                elif line.strip():
                    send({"kind": "log", "level": "debug", "message": line})
            if timeout_seconds and time.time() - started > timeout_seconds:
                send(
                    {
                        "kind": "error",
                        "code": "SVC-5004",
                        "message": "训练超时",
                        "cause": f"{timeout_seconds}s",
                    }
                )
                break
    finally:
        try:
            log_file.close()
        except Exception:  # noqa: BLE001
            pass
        if proc.poll() is None:
            # Windows 必须整棵进程树一起收：上游 train.py 用 mp.spawn 起训练子进程，
            # 只 terminate 父进程会留下孤儿——实测停止后 20 分钟仍在训练、继续写
            # checkpoint、继续占显存（GPU 从 1.2GB 涨到 7GB）。
            if platform.system() == "Windows":
                _kill_tree(proc)
            else:
                proc.terminate()
            try:
                proc.wait(timeout=10)
            except subprocess.TimeoutExpired:
                _kill_tree(proc)
                try:
                    proc.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    pass

    exit_code = proc.returncode

    # 驱动重置 / 进程被外部终止：没有 traceback、没有 OOM/发散，且已有 checkpoint
    # → 自动从最近 checkpoint 续训一次，避免整晚白跑
    if (
        retry_crash
        and exit_code not in (0, None)
        and not saw_traceback
        and not oom
        and not host_oom
        and not diverged
        and not stopped_for_smoke
    ):
        send(
            {
                "kind": "log",
                "level": "warn",
                "message": f"训练进程异常退出（exit={exit_code}，无异常栈，常见于显卡驱动重置），已自动续训一次",
            }
        )
        data = run_train(
            project,
            upstream,
            config_path,
            model_dir,
            max_steps,
            kind,
            emit,
            train_script,
            timeout_seconds,
            retry_oom=False,
            retry_crash=False,
            _emit_result=False,
        )
        data["retriedAfterCrash"] = True
        if _emit_result:
            send({"kind": "result", "data": data})
        return data

    if stopped_for_smoke:
        exit_code = 0

    data = {
        "exitCode": exit_code,
        "lastStep": last_step,
        "oom": oom,
        "hostOom": host_oom,
        "diverged": diverged,
        "stoppedForSmoke": stopped_for_smoke,
        "resumedFromZero": resumed_from_zero,
        "elapsedSeconds": round(time.time() - started, 1),
        "modelDir": model_dir,
        "finishedAt": _now(),
    }
    # 主机内存不足（不是显存）：减 batch 没用，直接给出可操作提示
    if host_oom and not oom:
        send(
            {
                "kind": "log",
                "level": "error",
                "message": "内存不足：这是主机 RAM 不足（不是显存）。请关闭其他程序，"
                "或在设置里把并发降下来后重试；减 batch_size 对这种情况无效。",
            }
        )

    # OOM 自愈：降一半 batch_size 后重试一次；只重试一次，避免死循环。
    if oom and retry_oom:
        cfg_abs = Path(config_path)
        if not cfg_abs.is_absolute():
            cfg_abs = Path(project) / config_path
        new_size = halve_batch_size(str(cfg_abs))
        if new_size is not None:
            send(
                {
                    "kind": "log",
                    "level": "warn",
                    "message": f"显存不足，已把 batch_size 降到 {new_size} 并重试一次",
                }
            )
            data = run_train(
                project,
                upstream,
                config_path,
                model_dir,
                max_steps,
                kind,
                emit,
                train_script,
                timeout_seconds,
                retry_oom=False,
                _emit_result=False,
            )
            data["retried"] = True
            data["oomDetected"] = True
            data["batchSizeAfterRetry"] = new_size
        else:
            send(
                {
                    "kind": "log",
                    "level": "error",
                    "message": "显存不足且 batch_size 无法再降（或配置缺字段），不再重试",
                }
            )

    if _emit_result:
        send({"kind": "result", "data": data})
    return data


def main(argv: Optional[List[str]] = None) -> int:
    import argparse

    parser = argparse.ArgumentParser(prog="svc_bridge train")
    parser.add_argument("--project", required=True)
    parser.add_argument("--upstream", required=True)
    parser.add_argument("--config", default="configs/config.json")
    parser.add_argument("--model", default="44k")
    parser.add_argument("--kind", choices=["main", "diffusion"], default="main")
    parser.add_argument("--smoke", action="store_true")
    parser.add_argument("--smoke-steps", type=int, default=100)
    args = parser.parse_args(argv)

    from ..rpc import emit

    config_path = args.config
    model_dir = args.model
    max_steps: Optional[int] = None

    if args.smoke:
        project = Path(args.project)
        source = project / args.config
        smoke_config = project / "reports" / "smoke_config.json"
        build_smoke_config(str(source), str(smoke_config))
        config_path = str(smoke_config)
        model_dir = "_smoke"
        max_steps = args.smoke_steps

    data = run_train(
        args.project,
        args.upstream,
        config_path,
        model_dir,
        max_steps=max_steps,
        kind=args.kind,
        emit=lambda event: emit(event.pop("kind"), **event),
    )
    if data["oom"] or data["diverged"]:
        return exit_codes.TRAIN
    if data["exitCode"] not in (0, None):
        return exit_codes.TRAIN
    return exit_codes.OK
