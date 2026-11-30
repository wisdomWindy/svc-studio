"""验证集为空会导致上游 evaluate() 崩溃，训练前必须补齐。

上游 train.py 的 evaluate() 在验证集为空时：
    UnboundLocalError: cannot access local variable 'y_hat_mel'
因为 eval 循环一次都没跑。实测新建项目（val.txt 空文件）训到第 50 步
第一次 eval 就崩，用户只看到 exitCode=1。
"""

from __future__ import annotations

import json
import shutil
import tempfile
from pathlib import Path

import pytest

from svc_bridge.commands import train


def make_project(with_val: str | None = None, train_lines: int = 3) -> Path:
    root = Path(tempfile.mkdtemp(prefix="svcval-"))
    (root / "configs").mkdir()
    (root / "filelists").mkdir()
    (root / "configs" / "config.json").write_text(
        json.dumps(
            {
                "data": {
                    "training_files": "filelists/train.txt",
                    "validation_files": "filelists/val.txt",
                }
            }
        ),
        encoding="utf-8",
    )
    lines = [f"dataset/44k/spk/{i}.wav|spk|{i}" for i in range(train_lines)]
    (root / "filelists" / "train.txt").write_text("\n".join(lines) + "\n", encoding="utf-8")
    if with_val is not None:
        (root / "filelists" / "val.txt").write_text(with_val, encoding="utf-8")
    return root


def test_empty_val_file_is_filled_from_training_list() -> None:
    root = make_project(with_val="")
    try:
        note = train.ensure_validation_file(root, root / "configs" / "config.json")
        assert note is not None and "为空" in note
        lines = [
            ln
            for ln in (root / "filelists" / "val.txt").read_text(encoding="utf-8").splitlines()
            if ln.strip()
        ]
        assert len(lines) == 3, "应填训练集前 3 条（不足 5 条时全用）"
    finally:
        shutil.rmtree(root, ignore_errors=True)


def test_missing_val_file_is_created() -> None:
    root = make_project(with_val=None)
    try:
        note = train.ensure_validation_file(root, root / "configs" / "config.json")
        assert note is not None
        assert (root / "filelists" / "val.txt").is_file()
    finally:
        shutil.rmtree(root, ignore_errors=True)


def test_existing_val_is_untouched() -> None:
    root = make_project(with_val="dataset/44k/spk/x.wav|spk|0\n")
    try:
        before = (root / "filelists" / "val.txt").read_text(encoding="utf-8")
        assert train.ensure_validation_file(root, root / "configs" / "config.json") is None
        after = (root / "filelists" / "val.txt").read_text(encoding="utf-8")
        assert before == after
    finally:
        shutil.rmtree(root, ignore_errors=True)


def test_whitespace_only_val_is_treated_as_empty() -> None:
    root = make_project(with_val="   \n\n")
    try:
        note = train.ensure_validation_file(root, root / "configs" / "config.json")
        assert note is not None
    finally:
        shutil.rmtree(root, ignore_errors=True)


def test_no_training_list_is_noop() -> None:
    root = make_project(with_val="")
    try:
        (root / "filelists" / "train.txt").unlink()
        assert train.ensure_validation_file(root, root / "configs" / "config.json") is None
    finally:
        shutil.rmtree(root, ignore_errors=True)
