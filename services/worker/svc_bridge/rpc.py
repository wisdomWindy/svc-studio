"""JSON Lines 协议：事件上行、控制下行。

约束：
- stdout 只写协议行，每条一行、UTF-8、`\\n` 结尾、立即 flush；
- 单写者：所有事件都经 `emit`，内部加锁，避免多线程交错；
- 行内不含换行，`json.dumps(ensure_ascii=False)` 后不会产生裸换行。
"""

from __future__ import annotations

import json
import os
import sys
import threading
from typing import Any, Dict, Optional, TextIO

PROTOCOL_VERSION = 1
_lock = threading.Lock()
_out: Optional[TextIO] = None
_pinned = False


def _writer() -> TextIO:
    """返回协议流；bind_stdout 之后固定不变（否则上游 print 会把 JSON 挤到 stderr）。"""
    global _out
    if _pinned and _out is not None:
        return _out
    current = sys.stdout
    if _out is not current:
        _out = current
        try:  # 行缓冲，保证 Rust 侧逐行可读
            _out.reconfigure(encoding="utf-8", newline="\n", line_buffering=True)  # type: ignore[attr-defined]
        except (AttributeError, ValueError):
            pass
    return _out


def bind_stdout(stream: TextIO) -> None:
    """把协议输出固定到 `stream`（通常是真实的 stdout）。

    上游 so-vits-svc/UVR 会往 stdout 打调试信息（`###=====segment start`、
    `vits use time:...`）。stdout 是我们和主进程的 JSON 协议通道，这些行会被
    记成「非协议输出」警告，把事件面板刷满、也埋掉真正的告警。

    用法：启动时先 `bind_stdout(sys.stdout)`，然后把 `sys.stdout` 指向 stderr——
    此后所有普通 print 都走 stderr（主进程侧是 null），只有 emit 还写在协议流上。
    """
    global _out, _pinned
    _out = stream
    _pinned = True
    try:  # 行缓冲，保证主进程逐行可读
        _out.reconfigure(encoding="utf-8", newline="\n", line_buffering=True)  # type: ignore[attr-defined]
    except (AttributeError, ValueError):
        pass


def unbind_stdout() -> None:
    """恢复 _writer 的动态行为（测试里 main() 跑完要与真实 stdout 解绑）。"""
    global _out, _pinned
    _pinned = False
    _out = None


def write_result(payload: Any) -> None:
    """非事件模式：把结果 JSON 写到协议流（真实 stdout）。

    不能直接写 `sys.stdout`：worker 为了让上游 print 去 stderr，把 sys.stdout
    指向了 stderr；结果 JSON 必须仍落在原来那个流上，否则 run_json 那批命令
    （scan/doctor/preprocess/model check）解析不到。
    """
    line = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    stream = _writer()
    buffer = getattr(stream, "buffer", None)
    if buffer is not None:
        buffer.write(line.encode("utf-8") + b"\n")
        buffer.flush()
    else:
        stream.write(line + "\n")
        stream.flush()


def emit(kind: str, **fields: Any) -> None:
    """写一条事件。kind ∈ stage|progress|log|result|error|hello。"""
    payload: Dict[str, Any] = {"v": PROTOCOL_VERSION, "kind": kind}
    payload.update(fields)
    line = json.dumps(payload, ensure_ascii=False, separators=(",", ":"))
    with _lock:
        stream = _writer()
        stream.write(line + "\n")
        stream.flush()


def emit_log(message: str, level: str = "info") -> None:
    emit("log", level=level, message=message)


def emit_progress(stage: str, step: int, total: int) -> None:
    emit("progress", stage=stage, step=step, total=total)


def emit_error(code: str, message: str, cause: str = "", retriable: bool = False) -> None:
    emit(
        "error",
        code=code,
        message=message,
        cause=cause,
        retriable=retriable,
    )


def read_control() -> Optional[Dict[str, Any]]:
    """从 stdin 读一条控制指令；EOF 返回 None。"""
    line = sys.stdin.readline()
    if not line:
        return None
    line = line.strip()
    if not line:
        return {}
    try:
        data = json.loads(line)
    except json.JSONDecodeError:
        return {"cmd": "invalid"}
    return data if isinstance(data, dict) else {"cmd": "invalid"}


def redirect_stdout_to_stderr() -> None:
    """第三方库（torch/fairseq/tqdm）会往 stdout 打印，必须在导入前改道。"""
    sys.stdout = sys.stderr  # noqa: A001 - 协议要求


def is_cancelled() -> bool:
    """非阻塞检查取消标记（由外层轮询 stdin 的线程写入）。"""
    return os.environ.get("SVCSTUDIO_CANCEL") == "1"
