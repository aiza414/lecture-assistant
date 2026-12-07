"""End-to-end lecture processing pipeline with per-step checkpointing and resume."""

from __future__ import annotations

import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable

from lecture_assistant.checkpoint import CheckpointStore
from lecture_assistant.chunker import TextChunk, chunk_plain_text, chunk_transcript
from lecture_assistant.config import Settings, load_settings
from lecture_assistant.extract_audio import AudioSegment, extract_and_segment_audio
from lecture_assistant.llm_client import OpenRouterClient
from lecture_assistant.notes import NotesBundle, generate_notes_map_reduce
from lecture_assistant.quiz import (
    PracticeQuestionsPayload,
    QuizPayload,
    generate_practice_questions,
    generate_quiz,
)
from lecture_assistant.transcribe import TranscriptResult, transcribe_segments
from lecture_assistant.verify import VerificationReport, verify_grounding


@dataclass
class PipelineOptions:
    """User-configurable options for processing a lecture."""

    title: str = "Untitled Lecture"
    subject: str = ""
    language: str = "mixed"
    technical_terms: list[str] = field(default_factory=list)
    script_preference: str = "auto"
    num_questions: int = 6
    difficulty: str = "mixed"
    topic: str | None = None
    run_id: str | None = None
    min_chunk_words: int = 1500
    target_chunk_words: int = 2200
    max_chunk_words: int = 3000


@dataclass
class PipelineOutput:
    """Complete result produced by the pipeline."""

    run_id: str
    run_dir: Path
    source_kind: str
    source_text: str
    notes: NotesBundle
    practice_questions: PracticeQuestionsPayload
    quiz: QuizPayload
    verification: VerificationReport
    notices: list[str] = field(default_factory=list)
    transcript: TranscriptResult | None = None


def _build_llm(settings: Settings, notices: list[str], on_progress: Callable[[str], None] | None) -> OpenRouterClient:
    def _on_notice(msg: str) -> None:
        notices.append(msg)
        if on_progress:
            on_progress(f"[NOTICE] {msg}")

    return OpenRouterClient(
        api_key=settings.openrouter_api_key,
        primary_model=settings.openrouter_model,
        fallback_model=settings.openrouter_fallback_model,
        min_interval_seconds=settings.llm_min_interval_seconds,
        max_retries=settings.llm_max_retries,
        on_notice=_on_notice,
    )


def _emit(on_progress: Callable[[str], None] | None, message: str) -> None:
    if on_progress:
        on_progress(message)


def run_audio_pipeline(
    media_path: str | Path,
    *,
    settings: Settings | None = None,
    options: PipelineOptions | None = None,
    on_progress: Callable[[str], None] | None = None,
) -> PipelineOutput:
    """Process an audio or video file through extraction, ASR, chunking, notes, quiz, and verification."""
    cfg = settings or load_settings()
    opts = options or PipelineOptions()
    run_id = opts.run_id or uuid.uuid4().hex[:12]
    run_dir = cfg.work_dir / run_id
    ckpt = CheckpointStore(run_dir)
    notices: list[str] = []

    _emit(on_progress, f"[1/6] Extracting & segmenting audio from {Path(media_path).name}...")
    cached_segs = ckpt.load_json("segments.json")
    if cached_segs is not None:
        segments = [AudioSegment(**s) for s in cached_segs]
        _emit(on_progress, f"Resumed {len(segments)} audio segment(s) from checkpoint.")
    else:
        segments = extract_and_segment_audio(
            media_path,
            run_dir / "audio_segments",
            segment_seconds=cfg.segment_seconds,
            overlap_seconds=cfg.overlap_seconds,
            max_segment_mb=cfg.max_segment_mb,
        )
        ckpt.save_json("segments.json", [s.to_dict() for s in segments])
        _emit(on_progress, f"Prepared {len(segments)} 16 kHz mono MP3 segment(s).")

    _emit(on_progress, f"[2/6] Transcribing audio (ASR_PROVIDER={cfg.asr_provider})...")

    def _asr_notice(msg: str) -> None:
        notices.append(msg)
        _emit(on_progress, f"[NOTICE] {msg}")

    transcript = transcribe_segments(
        segments,
        cfg,
        checkpoint=ckpt,
        language=opts.language,
        custom_vocabulary=opts.technical_terms,
        script_preference=opts.script_preference,
        on_notice=_asr_notice,
    )

    _emit(on_progress, "[3/6] Chunking transcript at topic boundaries...")
    cached_chunks = ckpt.load_json("chunks.json")
    if cached_chunks is not None:
        chunks = [TextChunk(**c) for c in cached_chunks]
    else:
        chunks = chunk_transcript(
            transcript.utterances,
            min_words=opts.min_chunk_words,
            target_words=opts.target_chunk_words,
            max_words=opts.max_chunk_words,
        )
        ckpt.save_json("chunks.json", [c.to_dict() for c in chunks])
    _emit(on_progress, f"Created {len(chunks)} semantic chunk(s).")

    return _run_llm_stages(
        source_text=transcript.full_text,
        source_kind="audio",
        chunks=chunks,
        cfg=cfg,
        opts=opts,
        ckpt=ckpt,
        run_id=run_id,
        run_dir=run_dir,
        notices=notices,
        transcript=transcript,
        on_progress=on_progress,
    )


def run_text_pipeline(
    text: str,
    *,
    source_kind: str = "transcript",
    settings: Settings | None = None,
    options: PipelineOptions | None = None,
    on_progress: Callable[[str], None] | None = None,
) -> PipelineOutput:
    """Process pasted text, transcript, article text, or extracted document text."""
    cleaned = text.strip()
    if not cleaned:
        raise ValueError("Input text is empty.")

    cfg = settings or load_settings()
    opts = options or PipelineOptions()
    run_id = opts.run_id or uuid.uuid4().hex[:12]
    run_dir = cfg.work_dir / run_id
    ckpt = CheckpointStore(run_dir)
    notices: list[str] = []

    ckpt.save_text("source.txt", cleaned)

    _emit(on_progress, "[1/4] Chunking text at topic/paragraph boundaries...")
    cached_chunks = ckpt.load_json("chunks.json")
    if cached_chunks is not None:
        chunks = [TextChunk(**c) for c in cached_chunks]
    else:
        chunks = chunk_plain_text(
            cleaned,
            min_words=opts.min_chunk_words,
            target_words=opts.target_chunk_words,
            max_words=opts.max_chunk_words,
        )
        ckpt.save_json("chunks.json", [c.to_dict() for c in chunks])
    _emit(on_progress, f"Created {len(chunks)} chunk(s).")

    return _run_llm_stages(
        source_text=cleaned,
        source_kind=source_kind,
        chunks=chunks,
        cfg=cfg,
        opts=opts,
        ckpt=ckpt,
        run_id=run_id,
        run_dir=run_dir,
        notices=notices,
        transcript=None,
        on_progress=on_progress,
        step_offset=1,
        total_steps=4,
    )


def _run_llm_stages(
    *,
    source_text: str,
    source_kind: str,
    chunks: list[TextChunk],
    cfg: Settings,
    opts: PipelineOptions,
    ckpt: CheckpointStore,
    run_id: str,
    run_dir: Path,
    notices: list[str],
    transcript: TranscriptResult | None,
    on_progress: Callable[[str], None] | None,
    step_offset: int = 3,
    total_steps: int = 6,
) -> PipelineOutput:
    llm = _build_llm(cfg, notices, on_progress)

    _emit(on_progress, f"[{step_offset + 1}/{total_steps}] Generating structured study notes & glossary...")
    notes = generate_notes_map_reduce(
        chunks,
        llm,
        checkpoint=ckpt,
        lecture_title=opts.title,
        subject=opts.subject,
        language=opts.language,
        technical_terms=opts.technical_terms,
        source_kind=source_kind,
        on_progress=on_progress,
    )

    _emit(on_progress, f"[{step_offset + 2}/{total_steps}] Generating practice questions & interactive quiz from finished notes...")
    practice = generate_practice_questions(
        notes.notes_markdown,
        llm,
        checkpoint=ckpt,
        num_questions=max(3, min(opts.num_questions, 10)),
        difficulty=opts.difficulty,
        topic=opts.topic,
    )
    quiz = generate_quiz(
        notes.notes_markdown,
        llm,
        checkpoint=ckpt,
        num_questions=opts.num_questions,
        difficulty=opts.difficulty,
        topic=opts.topic,
    )

    _emit(on_progress, f"[{step_offset + 3}/{total_steps}] Verifying notes and quiz grounding against source text...")
    verification = verify_grounding(
        source_text,
        notes.notes_markdown,
        quiz,
        llm,
        checkpoint=ckpt,
    )

    return PipelineOutput(
        run_id=run_id,
        run_dir=run_dir,
        source_kind=source_kind,
        source_text=source_text,
        notes=notes,
        practice_questions=practice,
        quiz=quiz,
        verification=verification,
        notices=notices,
        transcript=transcript,
    )
