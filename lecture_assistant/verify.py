"""Verification pass checking that generated notes and quiz facts are grounded in source text."""

from __future__ import annotations

from pydantic import BaseModel, Field

from lecture_assistant.checkpoint import CheckpointStore
from lecture_assistant.llm_client import OpenRouterClient
from lecture_assistant.quiz import QuizPayload


class FlaggedItem(BaseModel):
    """Single claim or quiz item flagged as unsupported or inconsistent with source text."""

    target: str = Field(..., description="'notes' or 'quiz'")
    location: str = Field(..., description="Section heading, question id, or timestamp.")
    claim: str = Field(..., description="The specific statement or answer flagged.")
    reason: str = Field(..., description="Why it appears unsupported or contradicted by the source.")


class VerificationReport(BaseModel):
    """Structured grounding verification report."""

    grounded: bool
    grounding_score: float = Field(..., ge=0.0, le=1.0)
    checked_claims_count: int = Field(..., ge=0)
    flagged_items: list[FlaggedItem] = Field(default_factory=list)
    summary: str


def verify_grounding(
    source_text: str,
    notes_markdown: str,
    quiz: QuizPayload,
    llm: OpenRouterClient,
    *,
    checkpoint: CheckpointStore | None = None,
) -> VerificationReport:
    """Verify that notes and quiz facts are grounded in the original source text."""
    if checkpoint:
        cached = checkpoint.load_json("verification.json")
        if cached is not None:
            return VerificationReport.model_validate(cached)

    source_excerpt = source_text[:20000]
    notes_excerpt = notes_markdown[:14000]
    quiz_json = quiz.model_dump_json(indent=2)[:8000]

    report = llm.complete_json(
        [
            {
                "role": "system",
                "content": (
                    "You are a strict fact-grounding auditor. Compare the generated STUDY NOTES and QUIZ "
                    "against the ORIGINAL SOURCE TEXT. Check definitions, numbers, dates, formulas, names, "
                    "and quiz correct_answers. Flag ONLY claims or answers that are fabricated, distorted, or "
                    "unsupported by the source text. Do NOT flag valid formatting, section headings, or `[unclear at ...]` markers. "
                    "Return ONLY valid JSON matching VerificationReport."
                ),
            },
            {
                "role": "user",
                "content": (
                    f"ORIGINAL SOURCE TEXT:\n{source_excerpt}\n\n"
                    f"GENERATED STUDY NOTES:\n{notes_excerpt}\n\n"
                    f"GENERATED QUIZ JSON:\n{quiz_json}"
                ),
            },
        ],
        VerificationReport,
        temperature=0.0,
        max_tokens=2000,
    )

    if checkpoint:
        checkpoint.save_json("verification.json", report.model_dump())
    return report
