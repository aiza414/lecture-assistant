"""Disk checkpointing so interrupted runs resume from the last completed step or chunk."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any


class CheckpointStore:
    """Stores intermediate pipeline artifacts as JSON/Markdown files under a run directory."""

    def __init__(self, run_dir: str | Path) -> None:
        self.run_dir = Path(run_dir)
        self.run_dir.mkdir(parents=True, exist_ok=True)
        (self.run_dir / "transcript_segments").mkdir(exist_ok=True)
        (self.run_dir / "chunk_notes").mkdir(exist_ok=True)

    def _path(self, rel_path: str) -> Path:
        return self.run_dir / rel_path

    def exists(self, rel_path: str) -> bool:
        return self._path(rel_path).is_file()

    def save_json(self, rel_path: str, data: Any) -> Path:
        target = self._path(rel_path)
        target.parent.mkdir(parents=True, exist_ok=True)
        tmp_path = target.with_suffix(target.suffix + ".tmp")
        tmp_path.write_text(json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")
        tmp_path.replace(target)
        return target

    def load_json(self, rel_path: str) -> Any | None:
        target = self._path(rel_path)
        if not target.is_file():
            return None
        return json.loads(target.read_text(encoding="utf-8"))

    def save_text(self, rel_path: str, content: str) -> Path:
        target = self._path(rel_path)
        target.parent.mkdir(parents=True, exist_ok=True)
        tmp_path = target.with_suffix(target.suffix + ".tmp")
        tmp_path.write_text(content, encoding="utf-8")
        tmp_path.replace(target)
        return target

    def load_text(self, rel_path: str) -> str | None:
        target = self._path(rel_path)
        if not target.is_file():
            return None
        return target.read_text(encoding="utf-8")
