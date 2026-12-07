"""Unit tests for Step 2 pipeline modules (fast, offline, deterministic)."""

from __future__ import annotations

import json
import math
import struct
import wave
from pathlib import Path
from unittest.mock import MagicMock

import pytest

from lecture_assistant.chunker import chunk_plain_text, chunk_transcript
from lecture_assistant.config import load_settings
from lecture_assistant.extract_audio import AudioExtractionError, AudioSegment, extract_and_segment_audio
from lecture_assistant.llm_client import OpenRouterClient
from lecture_assistant.notes import generate_notes_map_reduce
from lecture_assistant.quiz import QuizPayload, generate_quiz, grade_quiz
from lecture_assistant.transcribe import (
    TranscriptUtterance,
    merge_segment_utterances,
    normalize_utterances_script,
)


def _write_test_wav(path: Path, duration_sec: float = 2.0, freq: float = 440.0, sample_rate: int = 16000) -> None:
    num_samples = int(duration_sec * sample_rate)
    with wave.open(str(path), "w") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(sample_rate)
        frames = bytearray()
        for i in range(num_samples):
            val = int(12000 * math.sin(2 * math.pi * freq * i / sample_rate))
            frames.extend(struct.pack("<h", val))
        wf.writeframes(bytes(frames))


def test_extract_and_segment_audio_and_validation(tmp_path: Path) -> None:
    wav_path = tmp_path / "sample.wav"
    _write_test_wav(wav_path, duration_sec=6.0)

    segments = extract_and_segment_audio(
        wav_path,
        tmp_path / "segs",
        segment_seconds=4,
        overlap_seconds=1,
    )
    assert len(segments) == 2
    assert segments[0].start_sec == 0.0
    assert segments[1].start_sec == 3.0
    assert segments[1].overlap_sec == 1.0
    for seg in segments:
        p = Path(seg.path)
        assert p.is_file()
        assert p.suffix == ".mp3"
        assert seg.size_bytes > 0

    bad_ext = tmp_path / "bad.xyz"
    bad_ext.write_text("not media", encoding="utf-8")
    with pytest.raises(AudioExtractionError, match="Unsupported media file type"):
        extract_and_segment_audio(bad_ext, tmp_path / "bad_segs")


def test_merge_segments_deduplicates_overlap_and_normalizes_script() -> None:
    seg0 = AudioSegment(index=0, path="s0.mp3", start_sec=0.0, end_sec=15.0, overlap_sec=0.0, size_bytes=100)
    seg1 = AudioSegment(index=1, path="s1.mp3", start_sec=10.0, end_sec=25.0, overlap_sec=5.0, size_bytes=100)

    u0 = [
        TranscriptUtterance(0.0, 5.0, "Welcome to Machine Learning."),
        TranscriptUtterance(5.5, 11.0, "Today we study gradient descent."),
        TranscriptUtterance(11.0, 14.5, "Gradient descent updates weights iteratively."),
    ]
    u1 = [
        TranscriptUtterance(0.0, 1.5, "Today we study gradient descent."),
        TranscriptUtterance(1.5, 5.0, "Gradient descent updates weights iteratively using learning rate alpha."),
        TranscriptUtterance(5.5, 10.0, "Next we check convergence."),
    ]

    merged = merge_segment_utterances([(seg0, u0), (seg1, u1)])
    joined = " ".join(u.text for u in merged)
    assert joined.count("Today we study gradient descent") == 1
    assert "using learning rate alpha." in joined
    assert merged[-1].start_sec == 15.5

    # Mixed script normalization: mostly Roman with stray Devanagari normalizes consistently
    mixed = [
        TranscriptUtterance(0.0, 3.0, "Today we learn linear regression and gradient descent in detail."),
        TranscriptUtterance(3.0, 6.0, "यह बहुत important concept है."),
    ]
    normed, stats, warnings = normalize_utterances_script(mixed, script_preference="auto")
    assert stats.normalized_mode == "roman"
    assert stats.devanagari_chars == 0
    assert any("normalized stray Devanagari" in w for w in warnings)
    assert "important concept" in normed[1].text


def test_chunk_transcript_and_plain_text() -> None:
    utts = [
        TranscriptUtterance(i * 10.0, i * 10.0 + 8.0, " ".join(["concept"] * 40))
        for i in range(60)
    ]
    chunks = chunk_transcript(utts, min_words=500, target_words=700, max_words=1000)
    assert len(chunks) >= 2
    assert all(ch.word_count <= 1000 for ch in chunks)
    assert chunks[0].start_label == "00:00:00"

    para_text = "\n\n".join(" ".join(["lecture"] * 300) for _ in range(5))
    text_chunks = chunk_plain_text(para_text, min_words=400, target_words=600, max_words=900)
    assert len(text_chunks) >= 2


def test_openrouter_fallback_and_json_repair(monkeypatch: pytest.MonkeyPatch) -> None:
    notices: list[str] = []
    client = OpenRouterClient(
        api_key="test-key",
        primary_model="primary/free",
        fallback_model="fallback/free",
        min_interval_seconds=0.0,
        max_retries=1,
        on_notice=notices.append,
    )

    # First call (primary) fails; second call (fallback) returns broken JSON; third call repairs JSON.
    call_models: list[str] = []

    def fake_create(**kwargs):
        call_models.append(kwargs["model"])
        if len(call_models) == 1:
            raise RuntimeError("429 rate limited")
        msg = MagicMock()
        if len(call_models) == 2:
            msg.content = '{"title": "Quiz", "difficulty_filter": "easy", "questions": [{"id": 1, "question_type": "recall", "format": "mcq", "prompt": "What is ML?", "options": ["A", "B"], "correct_answer": "A", "explanation": "Because A.", "difficulty": "easy", "source_section": "Intro", "source_timestamp": "00:00:10"}]}'
        else:
            msg.content = json.dumps({
                "title": "Quiz",
                "difficulty_filter": "easy",
                "questions": [
                    {
                        "id": 1,
                        "question_type": "recall",
                        "format": "mcq",
                        "prompt": "What is ML?",
                        "options": ["A", "B", "C", "D"],
                        "correct_answer": "A",
                        "explanation": "Because A is defined in Intro.",
                        "difficulty": "easy",
                        "source_section": "Intro",
                        "source_timestamp": "00:00:10",
                    }
                ],
            })
        choice = MagicMock()
        choice.message = msg
        resp = MagicMock()
        resp.choices = [choice]
        return resp

    monkeypatch.setattr(client._client.chat.completions, "create", fake_create)
    quiz = client.complete_json([{"role": "user", "content": "Make quiz"}], QuizPayload)
    assert len(quiz.questions) == 1
    assert any("falling back to 'fallback/free'" in n for n in notices)
    assert any("repair prompt" in n for n in notices)

    graded = grade_quiz(quiz, {1: "B"})
    assert graded["correct"] == 0
    assert len(graded["missed"]) == 1
    assert graded["missed"][0]["source_section"] == "Intro"
    assert graded["missed"][0]["source_timestamp"] == "00:00:10"


def test_load_settings_defaults(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("ASR_PROVIDER", "local")
    monkeypatch.setenv("WHISPER_MODEL", "small")
    cfg = load_settings()
    assert cfg.asr_provider == "local"
    assert cfg.whisper_model == "small"


def test_transcribe_groq_falls_back_to_local(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    from lecture_assistant import transcribe as tr
    from lecture_assistant.config import Settings

    seg_file = tmp_path / "seg_0000.mp3"
    seg_file.write_bytes(b"fake-mp3")
    seg = AudioSegment(index=0, path=str(seg_file), start_sec=0.0, end_sec=5.0, overlap_sec=0.0, size_bytes=8)

    monkeypatch.setattr(tr, "_transcribe_with_groq", MagicMock(side_effect=RuntimeError("429 rate limit")))
    monkeypatch.setattr(
        tr,
        "_transcribe_with_local_whisper",
        MagicMock(return_value=[TranscriptUtterance(0.0, 4.0, "Fallback worked cleanly.")]),
    )

    notices: list[str] = []
    cfg = Settings(
        openrouter_api_key="x",
        openrouter_model="m",
        openrouter_fallback_model="f",
        groq_api_key="g",
        asr_provider="groq",
        whisper_model="small",
        llm_min_interval_seconds=0.0,
        llm_max_retries=1,
        segment_seconds=720,
        overlap_seconds=12,
        max_segment_mb=24.0,
        work_dir=tmp_path,
    )
    result = tr.transcribe_segments([seg], cfg, on_notice=notices.append)
    assert result.fallback_used is True
    assert result.providers_used == ["local"]
    assert "Fallback worked cleanly." in result.full_text
    assert any("falling back to local faster-whisper" in n for n in notices)

