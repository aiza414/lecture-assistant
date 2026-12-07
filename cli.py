"""Command-line interface for running the Lecture Assistant pipeline."""

from __future__ import annotations

import argparse
import json
import sys
from dataclasses import replace
from pathlib import Path

from lecture_assistant.config import load_settings
from lecture_assistant.pipeline import PipelineOptions, run_audio_pipeline, run_text_pipeline


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Lecture Assistant CLI Pipeline")
    input_group = parser.add_mutually_exclusive_group(required=True)
    input_group.add_argument("--audio", type=str, help="Path to an audio or video lecture file.")
    input_group.add_argument("--text", type=str, help="Pasted lecture text or transcript.")
    input_group.add_argument("--text-file", type=str, help="Path to a UTF-8 text/transcript file.")

    parser.add_argument("--title", type=str, default="Lecture Study Notes", help="Lecture title.")
    parser.add_argument("--subject", type=str, default="", help="Subject/course name.")
    parser.add_argument("--language", type=str, default="mixed", help="Language: english, hindi, or mixed.")
    parser.add_argument("--terms", type=str, default="", help="Comma-separated custom technical terms.")
    parser.add_argument(
        "--script",
        choices=["auto", "roman", "devanagari"],
        default="auto",
        help="Transcript script normalization preference for Hindi/English mix.",
    )
    parser.add_argument(
        "--asr-provider",
        choices=["groq", "local"],
        default=None,
        help="Override ASR_PROVIDER from environment.",
    )
    parser.add_argument("--num-questions", type=int, default=6, help="Number of quiz questions to generate.")
    parser.add_argument(
        "--difficulty",
        choices=["easy", "medium", "hard", "mixed"],
        default="mixed",
        help="Target quiz difficulty.",
    )
    parser.add_argument("--topic", type=str, default=None, help="Optional topic filter for quiz.")
    parser.add_argument("--run-id", type=str, default=None, help="Run ID for checkpointing & resume.")
    parser.add_argument("--out-dir", type=str, default=None, help="Base directory for run checkpoints/outputs.")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    settings = load_settings()
    if args.asr_provider:
        settings = replace(settings, asr_provider=args.asr_provider)
    if args.out_dir:
        settings = replace(settings, work_dir=Path(args.out_dir))

    terms = [t.strip() for t in args.terms.split(",") if t.strip()]
    options = PipelineOptions(
        title=args.title,
        subject=args.subject,
        language=args.language,
        technical_terms=terms,
        script_preference=args.script,
        num_questions=args.num_questions,
        difficulty=args.difficulty,
        topic=args.topic,
        run_id=args.run_id,
    )

    def log(msg: str) -> None:
        print(msg, flush=True)

    if args.audio:
        result = run_audio_pipeline(args.audio, settings=settings, options=options, on_progress=log)
    else:
        raw_text = args.text if args.text is not None else Path(args.text_file).read_text(encoding="utf-8")
        result = run_text_pipeline(raw_text, settings=settings, options=options, on_progress=log)

    summary = {
        "run_id": result.run_id,
        "run_dir": str(result.run_dir),
        "notes_file": str(result.run_dir / "notes.md"),
        "glossary_terms": len(result.notes.glossary),
        "practice_questions": len(result.practice_questions.questions),
        "quiz_questions": len(result.quiz.questions),
        "grounded": result.verification.grounded,
        "grounding_score": result.verification.grounding_score,
        "flagged_items": len(result.verification.flagged_items),
        "notices": result.notices,
    }
    print("\n=== PIPELINE COMPLETE ===")
    print(json.dumps(summary, indent=2, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
