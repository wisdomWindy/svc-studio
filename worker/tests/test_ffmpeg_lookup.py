"""ffmpeg 定位：环境变量 → PATH → 安装目录 resources/bin（缺一不可）。

真实事故：安装包已经带了 `resources/bin/ffmpeg.exe`（105MB），但因为某条调用链
没有注入 SVCSTUDIO_FFMPEG，doctor 报「找不到 ffmpeg」——检查漏了内置路径回落。
"""

from __future__ import annotations

import shutil
import tempfile
from pathlib import Path

import pytest

from svc_bridge.commands import doctor


@pytest.fixture()
def fake_install():
    """造一个「安装目录 + data/runtime/worker/svc_bridge/commands」结构。"""
    root = Path(tempfile.mkdtemp(prefix="ffmpeg-install-"))
    exe = root / "resources" / "bin" / "ffmpeg.exe"
    exe.parent.mkdir(parents=True)
    exe.write_bytes(b"fake-ffmpeg")
    start = root / "data" / "runtime" / "worker" / "svc_bridge" / "commands" / "doctor.py"
    start.parent.mkdir(parents=True)
    start.write_text("", encoding="utf-8")
    try:
        yield root, start, exe
    finally:
        shutil.rmtree(root, ignore_errors=True)


def test_env_wins(monkeypatch, fake_install) -> None:
    _root, start, exe = fake_install
    monkeypatch.setenv("SVCSTUDIO_FFMPEG", str(exe))
    assert doctor.find_ffmpeg(start) == str(exe)


def test_falls_back_to_bundled_resource_without_env(monkeypatch, fake_install) -> None:
    """没有环境变量时也要能找到安装目录里的内置 ffmpeg。"""
    _root, start, exe = fake_install
    monkeypatch.delenv("SVCSTUDIO_FFMPEG", raising=False)
    monkeypatch.setattr(shutil, "which", lambda _name: None)
    assert doctor.find_ffmpeg(start) == str(exe)


def test_path_is_used_when_no_bundled(monkeypatch, fake_install) -> None:
    _root, start, _exe = fake_install
    monkeypatch.delenv("SVCSTUDIO_FFMPEG", raising=False)
    monkeypatch.setattr(shutil, "which", lambda _name: r"C:\tools\ffmpeg.exe")
    assert doctor.find_ffmpeg(start) == r"C:\tools\ffmpeg.exe"


def test_returns_none_when_missing(monkeypatch) -> None:
    monkeypatch.delenv("SVCSTUDIO_FFMPEG", raising=False)
    monkeypatch.setattr(shutil, "which", lambda _name: None)
    start = Path(tempfile.mkdtemp(prefix="ffmpeg-none-")) / "a" / "b" / "doctor.py"
    assert doctor.find_ffmpeg(start) is None


def test_check_ffmpeg_reports_pass_with_bundled(monkeypatch) -> None:
    monkeypatch.setattr(doctor, "find_ffmpeg", lambda start=None: r"D:\app\resources\bin\ffmpeg.exe")
    item = doctor.check_ffmpeg()
    assert item["state"] == "pass"
    assert item["detail"]["path"].endswith("ffmpeg.exe")
    assert item["blocking"] is False


def test_check_ffmpeg_reports_fail(monkeypatch) -> None:
    monkeypatch.setattr(doctor, "find_ffmpeg", lambda start=None: None)
    item = doctor.check_ffmpeg()
    assert item["state"] == "fail"
    assert item["blocking"] is True
    assert "resources/bin" in item["cause"]
