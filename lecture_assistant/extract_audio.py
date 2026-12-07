"""Audio validation, 16 kHz mono MP3 extraction, and overlapped segmentation via ffmpeg."""

from __future__ import annotations

import json
import subprocess
from dataclasses import asdict, dataclass
from pathlib import Path

from lecture_assistant.config import find_ffmpeg_binaries

SUPPORTED_AUDIO_VIDEO_EXTENSIONS = {
    ".mp4",
    ".mkv",
    ".mov",
    ".mp3",
    ".wav",
    ".m4a",
    ".webm",
}


class AudioExtractionError(RuntimeError):
    """Raised when an input media file is invalid, unsupported, or has no audio."""


@dataclass(frozen=True)
class MediaProbe:
    """Metadata extracted from ffprobe."""

    duration_sec: float
    has_audio: bool
    audio_codec: str | None


@dataclass(frozen=True)
class AudioSegment:
    """One 16 kHz mono MP3 audio segment prepared for transcription."""

    index: int
    path: str
    start_sec: float
    end_sec: float
    overlap_sec: float
    size_bytes: int

    def to_dict(self) -> dict:
        return asdict(self)


def validate_media_extension(path: str | Path) -> Path:
    """Verify the input file exists and has a supported audio/video extension."""
    media_path = Path(path)
    if not media_path.is_file():
        raise AudioExtractionError(f"Media file does not exist: {media_path}")
    ext = media_path.suffix.lower()
    if ext not in SUPPORTED_AUDIO_VIDEO_EXTENSIONS:
        supported = ", ".join(sorted(SUPPORTED_AUDIO_VIDEO_EXTENSIONS))
        raise AudioExtractionError(f"Unsupported media file type '{ext}'. Supported: {supported}")
    if media_path.stat().st_size == 0:
        raise AudioExtractionError(f"Media file is empty (0 bytes): {media_path}")
    return media_path


def probe_media(path: str | Path) -> MediaProbe:
    """Inspect media streams and duration with ffprobe."""
    media_path = validate_media_extension(path)
    _, ffprobe = find_ffmpeg_binaries()
    cmd = [
        ffprobe,
        "-v",
        "error",
        "-show_entries",
        "format=duration:stream=codec_type,codec_name",
        "-of",
        "json",
        str(media_path),
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if res.returncode != 0:
        raise AudioExtractionError(f"ffprobe failed for '{media_path.name}': {res.stderr.strip()}")
    try:
        info = json.loads(res.stdout)
    except json.JSONDecodeError as exc:
        raise AudioExtractionError(f"Could not parse ffprobe output for '{media_path.name}'.") from exc

    streams = info.get("streams") or []
    audio_streams = [s for s in streams if s.get("codec_type") == "audio"]
    if not audio_streams:
        raise AudioExtractionError(f"Input file '{media_path.name}' has no audio stream.")

    fmt = info.get("format") or {}
    raw_dur = fmt.get("duration")
    try:
        duration_sec = float(raw_dur) if raw_dur is not None else 0.0
    except (TypeError, ValueError):
        duration_sec = 0.0
    if duration_sec <= 0.0:
        raise AudioExtractionError(f"Input file '{media_path.name}' has zero or unreadable audio duration.")

    return MediaProbe(
        duration_sec=duration_sec,
        has_audio=True,
        audio_codec=audio_streams[0].get("codec_name"),
    )


def _encode_segment_mp3(
    ffmpeg: str,
    input_path: Path,
    out_path: Path,
    start_sec: float,
    duration_sec: float,
    bitrate: str,
) -> None:
    cmd = [
        ffmpeg,
        "-y",
        "-ss",
        f"{start_sec:.3f}",
        "-t",
        f"{duration_sec:.3f}",
        "-i",
        str(input_path),
        "-vn",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-c:a",
        "libmp3lame",
        "-b:a",
        bitrate,
        str(out_path),
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, check=False)
    if res.returncode != 0 or not out_path.is_file() or out_path.stat().st_size == 0:
        raise AudioExtractionError(f"ffmpeg failed extracting segment to '{out_path.name}': {res.stderr.strip()}")


def extract_and_segment_audio(
    input_path: str | Path,
    output_dir: str | Path,
    *,
    segment_seconds: int = 720,
    overlap_seconds: int = 12,
    max_segment_mb: float = 24.0,
) -> list[AudioSegment]:
    """Extract 16 kHz mono MP3 segments (10-15 min each, 10-15s overlap, <25 MB)."""
    if segment_seconds <= overlap_seconds:
        raise ValueError("segment_seconds must be strictly greater than overlap_seconds.")

    media_path = validate_media_extension(input_path)
    ffmpeg, _ = find_ffmpeg_binaries()
    probe = probe_media(media_path)

    out_dir = Path(output_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    max_bytes = int(max_segment_mb * 1024 * 1024)

    segments: list[AudioSegment] = []
    step = segment_seconds - overlap_seconds
    cursor = 0.0
    index = 0

    while cursor < probe.duration_sec:
        seg_start = cursor
        seg_end = min(probe.duration_sec, seg_start + segment_seconds)
        seg_dur = seg_end - seg_start
        if seg_dur < 0.25 and index > 0:
            break

        seg_path = out_dir / f"segment_{index:04d}.mp3"
        size_bytes = 0
        for bitrate in ("48k", "32k", "24k", "16k"):
            _encode_segment_mp3(ffmpeg, media_path, seg_path, seg_start, seg_dur, bitrate)
            size_bytes = seg_path.stat().st_size
            if size_bytes <= max_bytes:
                break
        if size_bytes > max_bytes:
            raise AudioExtractionError(
                f"Segment {index} ({seg_path.name}) exceeds {max_segment_mb} MB even at 16k bitrate."
            )

        segments.append(
            AudioSegment(
                index=index,
                path=str(seg_path),
                start_sec=round(seg_start, 3),
                end_sec=round(seg_end, 3),
                overlap_sec=float(overlap_seconds if index > 0 else 0.0),
                size_bytes=size_bytes,
            )
        )

        if seg_end >= probe.duration_sec:
            break
        cursor += step
        index += 1

    return segments
