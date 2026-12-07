"""Configuration loading and system binary resolution."""

from __future__ import annotations

import glob
import os
import shutil
from dataclasses import dataclass
from pathlib import Path
from dotenv import load_dotenv


WINDOWS_FFMPEG_INSTALL_HELP = (
    "ffmpeg/ffprobe is not installed or not on PATH.\n"
    "Install it on Windows using winget in PowerShell:\n"
    "  winget install --id Gyan.FFmpeg -e --source winget\n"
    "Then open a new terminal (or restart your IDE/shell) so PATH refreshes.\n"
    "Alternatively, download a release build from https://www.gyan.dev/ffmpeg/builds/ "
    "and add its 'bin' folder to your User PATH."
)


class FFmpegNotFoundError(RuntimeError):
    """Raised when ffmpeg or ffprobe cannot be located."""


@dataclass(frozen=True)
class Settings:
    """Application settings loaded strictly from environment variables."""

    openrouter_api_key: str
    openrouter_model: str
    openrouter_fallback_model: str
    groq_api_key: str
    asr_provider: str
    whisper_model: str
    llm_min_interval_seconds: float
    llm_max_retries: int
    segment_seconds: int
    overlap_seconds: int
    max_segment_mb: float
    work_dir: Path


def load_settings(env_path: str | Path | None = None) -> Settings:
    """Load settings from `.env` and environment variables without exposing secrets."""
    load_dotenv(dotenv_path=env_path, override=False)

    asr_provider = os.getenv("ASR_PROVIDER", "groq").strip().lower() or "groq"
    if asr_provider not in {"groq", "local"}:
        raise ValueError(f"Unsupported ASR_PROVIDER={asr_provider!r}; expected 'groq' or 'local'.")

    segment_seconds = int(os.getenv("SEGMENT_SECONDS", "720"))
    overlap_seconds = int(os.getenv("OVERLAP_SECONDS", "12"))

    return Settings(
        openrouter_api_key=os.getenv("OPENROUTER_API_KEY", "").strip(),
        openrouter_model=os.getenv("OPENROUTER_MODEL", "nvidia/nemotron-3-ultra-550b-a55b:free").strip(),
        openrouter_fallback_model=os.getenv("OPENROUTER_FALLBACK_MODEL", "").strip(),
        groq_api_key=os.getenv("GROQ_API_KEY", "").strip(),
        asr_provider=asr_provider,
        whisper_model=os.getenv("WHISPER_MODEL", "small").strip() or "small",
        llm_min_interval_seconds=float(os.getenv("LLM_MIN_INTERVAL_SECONDS", "2.5")),
        llm_max_retries=int(os.getenv("LLM_MAX_RETRIES", "3")),
        segment_seconds=segment_seconds,
        overlap_seconds=overlap_seconds,
        max_segment_mb=float(os.getenv("MAX_SEGMENT_MB", "24.0")),
        work_dir=Path(os.getenv("LECTURE_WORK_DIR", "tmp/runs")),
    )


def _find_windows_winget_binary(exe_name: str) -> str | None:
    """Locate ffmpeg/ffprobe installed via WinGet even if current shell PATH is stale."""
    local_app_data = os.getenv("LOCALAPPDATA", "")
    if not local_app_data:
        return None
    pattern = os.path.join(
        local_app_data,
        "Microsoft",
        "WinGet",
        "Packages",
        "Gyan.FFmpeg*",
        "*",
        "bin",
        f"{exe_name}.exe",
    )
    matches = sorted(glob.glob(pattern))
    for match in matches:
        if os.path.isfile(match):
            return match
    return None


def find_ffmpeg_binaries() -> tuple[str, str]:
    """Return paths to `(ffmpeg, ffprobe)` or raise `FFmpegNotFoundError`."""
    ffmpeg = shutil.which("ffmpeg") or _find_windows_winget_binary("ffmpeg")
    ffprobe = shutil.which("ffprobe") or _find_windows_winget_binary("ffprobe")
    if not ffmpeg or not ffprobe:
        raise FFmpegNotFoundError(WINDOWS_FFMPEG_INSTALL_HELP)
    return ffmpeg, ffprobe
