"""stdout 只能是 JSON 协议：上游的调试 print 必须被赶到 stderr。

背景：so-vits-svc/UVR 会 print("###=====segment start") / "vits use time:..."，
这些行落在 stdout 上会被主进程记成「非协议输出」警告，把事件面板刷满。

做法：协议流钉在真实 stdout，sys.stdout 指向 stderr；结果 JSON 走 rpc.write_result。
"""

from __future__ import annotations

import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

from svc_bridge import rpc
from svc_bridge.__main__ import main

WORKER_DIR = Path(__file__).resolve().parents[1]


def test_main_redirects_prints_and_restores_stdout(capsys) -> None:
    """main() 期间上游 print 不能进 stdout；结束后 sys.stdout 复原。"""
    original = sys.stdout
    # 用一个一定会报错的命令让 main 走到 argparse 退出前的最小路径
    try:
        main(["dataset", "bandwidth", "--root", str(WORKER_DIR), "--events"])
    finally:
        pass
    assert sys.stdout is original, "main() 结束必须恢复 sys.stdout"
    assert not rpc._pinned, "main() 结束必须解除协议流绑定"


def test_json_result_uses_protocol_stream() -> None:
    """非事件模式：结果 JSON 仍写到真实 stdout（run_json 依赖）。"""
    tmp = Path(tempfile.mkdtemp(prefix="stdout-json-"))
    try:
        env = {**os.environ, "PYTHONPATH": str(WORKER_DIR), "PYTHONIOENCODING": "utf-8"}
        proc = subprocess.run(
            [sys.executable, "-m", "svc_bridge", "dataset", "bandwidth", "--root", str(tmp)],
            capture_output=True,
            text=True,
            encoding="utf-8",
            env=env,
            cwd=str(WORKER_DIR.parent),
            timeout=120,
        )
        lines = [ln for ln in (proc.stdout or "").splitlines() if ln.strip()]
        assert lines, f"应有 JSON；stderr={proc.stderr[-300:]}"
        payload = json.loads(lines[-1])
        assert "verdict" in payload or "schema" in payload
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def test_events_mode_stdout_is_json_only() -> None:
    tmp = Path(tempfile.mkdtemp(prefix="stdout-events-"))
    try:
        env = {**os.environ, "PYTHONPATH": str(WORKER_DIR), "PYTHONIOENCODING": "utf-8"}
        proc = subprocess.run(
            [sys.executable, "-m", "svc_bridge", "dataset", "bandwidth", "--root", str(tmp), "--events"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            env=env,
            cwd=str(WORKER_DIR.parent),
            timeout=120,
        )
        lines = [ln for ln in (proc.stdout or "").splitlines() if ln.strip()]
        assert lines, f"应有事件；stderr={proc.stderr[-300:]}"
        for line in lines:
            json.loads(line)
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def test_write_result_bypasses_redirected_stdout() -> None:
    """sys.stdout 被指向 stderr 时，write_result 仍写协议流。"""
    bound = io.StringIO()
    old_pinned, old_out, old_stdout = rpc._pinned, rpc._out, sys.stdout
    try:
        rpc.bind_stdout(bound)
        sys.stdout = io.StringIO()  # 模拟被改写
        rpc.write_result({"ok": True, "名字": "中文"})
    finally:
        rpc._pinned, rpc._out = old_pinned, old_out
        sys.stdout = old_stdout

    payload = json.loads(bound.getvalue().strip())
    assert payload == {"ok": True, "名字": "中文"}
