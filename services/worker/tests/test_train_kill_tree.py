"""回归守卫：停止训练必须收掉整棵进程树。

真实事故：在界面里停止训练（或冒烟跑完自动停）后，上游 `train.py` 的
`mp.spawn` 子进程没有被杀——父进程 terminate 掉后子进程继续训练，
20 分钟后仍在写 checkpoint、显存从 1.2GB 涨到 7GB、GPU 一直 100%。

原因：finally 里只 `proc.terminate()`，而 `_kill_tree`（taskkill /T）只在
wait 超时才调用；父进程秒退，所以永远轮不到整树清理。
"""

from __future__ import annotations

import platform
import shutil
import subprocess
import tempfile
from pathlib import Path
from typing import Any

import pytest

from svc_bridge.commands import train as train_cmd


class FakeStream:
    """模拟上游 stdout：给几行就结束。"""

    def __init__(self, lines: list[str]) -> None:
        self._lines = list(lines)

    def readline(self) -> str:
        return self._lines.pop(0) if self._lines else ""

    def __iter__(self):
        while self._lines:
            yield self._lines.pop(0)


class FakeProc:
    """父进程在 stdout 结束后仍然存活（真实场景：子进程还在训练）。"""

    def __init__(self, lines: list[str]) -> None:
        self.stdout = FakeStream(lines)
        self.pid = 424242
        self.returncode = None
        self.terminated = False
        self.killed = False
        self.waits = 0

    def poll(self):
        return None if not (self.terminated or self.killed) else self.returncode

    def terminate(self) -> None:
        self.terminated = True
        self.returncode = 1

    def wait(self, timeout: float | None = None) -> int:
        self.waits += 1
        return self.returncode or 0

    def kill(self) -> None:
        self.killed = True
        self.returncode = 1


def _run_with_fake(monkeypatch, tmp_path, proc: FakeProc) -> dict[str, Any]:  # tmp_path 用 mkdtemp 替代
    """跑一次 run_train，Popen 换成 FakeProc，记录 _kill_tree 调用。"""
    killed: list[int] = []

    def fake_kill_tree(p: FakeProc) -> None:
        killed.append(p.pid)
        p.kill()

    monkeypatch.setattr(train_cmd.subprocess, "Popen", lambda *a, **k: proc)
    monkeypatch.setattr(train_cmd, "_kill_tree", fake_kill_tree)
    monkeypatch.setattr(train_cmd, "platform", platform)

    project = tmp_path / "proj"
    for sub in ("configs", "filelists", "logs/44k"):
        (project / sub).mkdir(parents=True, exist_ok=True)
    (project / "configs" / "config.json").write_text('{"data": {}}', encoding="utf-8")
    result = train_cmd.run_train(
        str(project),
        str(tmp_path / "up"),
        "configs/config.json",
        "44k",
        max_steps=2,
        train_script=str(tmp_path / "fake_train.py"),
        retry_oom=False,
        retry_crash=False,
    )
    return {"result": result, "killed": killed}


@pytest.mark.skipif(platform.system() != "Windows", reason="taskkill /T 只在 Windows 生效")
def test_stopping_on_windows_kills_process_tree(monkeypatch) -> None:
    # 不用 pytest 的 tmp_path：这台机器上 pytest 临时根目录权限异常（WinError 5）
    work = Path(tempfile.mkdtemp(prefix="killtree-"))
    try:
        proc = FakeProc(["Train Epoch: 0\n", "losses: [1.0, 2.0], step: 1, lr: 0.0001\n"])
        out = _run_with_fake(monkeypatch, work, proc)
        assert out["killed"] == [424242], "Windows 上必须走 _kill_tree（taskkill /T）收整棵树"
        assert proc.killed is True
    finally:
        shutil.rmtree(work, ignore_errors=True)
