"""收尾：项目里只保留最终的干声片段。

之前的中间产物（原始文件、分离出的整段干声、转换临时文件、quarantine 目录）
在切片成功后一律删除，避免项目目录里堆积无用数据。

**一个合格切片都没有时什么都不删**：那种情况通常意味着上游出了意外
（分离把干声判成伴奏、阈值配错、解码失败），再把原始文件删掉会让用户彻底失去素材。
"""

from __future__ import annotations

import shutil
from pathlib import Path
from typing import Any, Dict, List

from ..audio import read_wav

TARGET_SR = 44100
MAX_SECONDS = 15.5  # 切片上限 15s，留一点浮点余量


def _is_final(path: Path) -> bool:
    if path.suffix.lower() not in {".wav", ".wave"}:
        return False
    try:
        wav = read_wav(path)
    except Exception:  # noqa: BLE001
        return False
    return wav.sample_rate == TARGET_SR and wav.channels == 1 and 0 < wav.seconds <= MAX_SECONDS


def finalize_tree(root: str, on_progress=None) -> Dict[str, Any]:
    base = Path(root)

    # 先分类：合格的最终切片 / 其余（中间产物或不合格文件）
    entries = [
        (spk, entry)
        for spk in sorted(p for p in base.iterdir() if p.is_dir() and not p.name.startswith("_"))
        for entry in sorted(spk.iterdir())
    ]
    total = len(entries)
    if on_progress is not None:
        on_progress(0, total)

    kept: List[str] = []
    leftovers: List[tuple] = []
    for done, (spk, entry) in enumerate(entries, 1):
        if entry.is_file() and _is_final(entry):
            kept.append(f"{spk.name}/{entry.name}")
        else:
            leftovers.append((spk, entry))
        if on_progress is not None:
            on_progress(done, total)

    if not kept:
        # 一个合格切片都没有：保留现场，方便排查/重试，绝不删用户素材
        return {
            "schema": "svcstudio.dataset.finalize/1",
            "kept": [],
            "removed": [],
            "keptCount": 0,
            "note": "没有合格切片，已保留原始文件与中间产物（未清理）",
        }

    removed: List[str] = []
    for spk, entry in leftovers:
        if entry.is_dir():
            shutil.rmtree(entry, ignore_errors=True)
            removed.append(f"{spk.name}/{entry.name}/")
        else:
            entry.unlink(missing_ok=True)
            removed.append(f"{spk.name}/{entry.name}")

    for internal in ("_original", "_tmp"):
        target = base / internal
        if target.exists():
            shutil.rmtree(target, ignore_errors=True)
            removed.append(f"{internal}/")

    quarantine = base.parent / "quarantine"
    if quarantine.exists():
        shutil.rmtree(quarantine, ignore_errors=True)
        removed.append("quarantine/")

    return {
        "schema": "svcstudio.dataset.finalize/1",
        "kept": kept,
        "removed": removed,
        "keptCount": len(kept),
    }
