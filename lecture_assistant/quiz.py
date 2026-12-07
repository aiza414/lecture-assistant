"""Practice questions and strict-JSON gradable quiz generation from finished notes."""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field, model_validator

from lecture_assistant.checkpoint import CheckpointStore
from lecture_assistant.llm_client import OpenRouterClient

QuestionType = Literal["recall", "conceptual", "application"]
QuestionFormat = Literal["mcq", "true_false", "short_answer"]
DifficultyLevel = Literal["easy", "medium", "hard"]


class PracticeQuestion(BaseModel):
    """Open-ended practice question derived from finished notes."""

    id: int
    question_type: QuestionType
    prompt: str = Field(..., min_length=5)
    answer: str = Field(..., min_length=1)
    explanation: str = Field(..., min_length=5)
    difficulty: DifficultyLevel
    source_section: str = Field(..., min_length=2)
    source_timestamp: str = Field(..., min_length=2)


class PracticeQuestionsPayload(BaseModel):
    """Collection of practice questions."""

    questions: list[PracticeQuestion] = Field(..., min_length=1)


class QuizQuestion(BaseModel):
    """Single interactive, gradable quiz question."""

    id: int
    question_type: QuestionType
    format: QuestionFormat
    prompt: str = Field(..., min_length=5)
    options: list[str] | None = None
    correct_answer: str = Field(..., min_length=1)
    explanation: str = Field(..., min_length=5)
    difficulty: DifficultyLevel
    source_section: str = Field(..., min_length=2)
    source_timestamp: str = Field(..., min_length=2)

    @model_validator(mode="after")
    def _validate_format_options(self) -> "QuizQuestion":
        if self.format == "mcq":
            if not self.options or len(self.options) != 4:
                raise ValueError("MCQ questions must have exactly 4 options.")
            if len({opt.strip().lower() for opt in self.options}) != 4:
                raise ValueError("MCQ options must be 4 distinct choices.")
            if self.correct_answer.strip() not in [o.strip() for o in self.options]:
                raise ValueError("MCQ correct_answer must exactly match one of the 4 options.")
        elif self.format == "true_false":
            self.options = ["True", "False"]
            norm = self.correct_answer.strip().lower()
            if norm not in {"true", "false"}:
                raise ValueError("true_false correct_answer must be 'True' or 'False'.")
            self.correct_answer = "True" if norm == "true" else "False"
        elif self.format == "short_answer":
            self.options = None
        return self


class QuizPayload(BaseModel):
    """Interactive quiz payload validated strictly before delivery."""

    title: str
    difficulty_filter: str
    topic_filter: str | None = None
    questions: list[QuizQuestion] = Field(..., min_length=1)


def generate_practice_questions(
    notes_markdown: str,
    llm: OpenRouterClient,
    *,
    checkpoint: CheckpointStore | None = None,
    num_questions: int = 5,
    difficulty: str = "mixed",
    topic: str | None = None,
) -> PracticeQuestionsPayload:
    """Generate recall, conceptual, and application practice questions from FINISHED NOTES."""
    if checkpoint:
        cached = checkpoint.load_json("practice_questions.json")
        if cached is not None:
            return PracticeQuestionsPayload.model_validate(cached)

    topic_clause = f"Focus specifically on the topic: {topic}." if topic else "Cover the breadth of the notes."
    excerpt = notes_markdown[:28000]

    payload = llm.complete_json(
        [
            {
                "role": "system",
                "content": (
                    "Generate high-quality practice questions strictly grounded in the FINISHED STUDY NOTES. "
                    "Include a balanced mix of question_type: 'recall', 'conceptual' (why/how), and 'application'. "
                    "Every question MUST cite the exact source_section heading and source_timestamp/location from the notes. "
                    "Return ONLY valid JSON matching PracticeQuestionsPayload."
                ),
            },
            {
                "role": "user",
                "content": (
                    f"Number of practice questions: {num_questions}\n"
                    f"Difficulty target: {difficulty}\n"
                    f"{topic_clause}\n\n"
                    f"Finished Study Notes:\n{excerpt}"
                ),
            },
        ],
        PracticeQuestionsPayload,
        temperature=0.2,
        max_tokens=3000,
    )
    if checkpoint:
        checkpoint.save_json("practice_questions.json", payload.model_dump())
    return payload


def generate_quiz(
    notes_markdown: str,
    llm: OpenRouterClient,
    *,
    checkpoint: CheckpointStore | None = None,
    num_questions: int = 6,
    difficulty: str = "mixed",
    topic: str | None = None,
) -> QuizPayload:
    """Generate a strict-JSON interactive quiz from FINISHED NOTES with automatic JSON repair."""
    if checkpoint:
        cached = checkpoint.load_json("quiz.json")
        if cached is not None:
            return QuizPayload.model_validate(cached)

    topic_clause = f"Focus specifically on the topic: {topic}." if topic else "Cover all major sections of the notes."
    excerpt = notes_markdown[:28000]

    payload = llm.complete_json(
        [
            {
                "role": "system",
                "content": (
                    "Generate an interactive gradable quiz strictly from the FINISHED STUDY NOTES. "
                    "Requirements:\n"
                    "1. Mix question_type across 'recall', 'conceptual' (why/how), and 'application'.\n"
                    "2. Mix format across 'mcq' (4 plausible options), 'true_false' (options=['True','False']), and 'short_answer' (options=null).\n"
                    "3. For 'mcq', correct_answer MUST match one of the 4 options verbatim.\n"
                    "4. Every question MUST include: correct_answer, explanation, difficulty ('easy'|'medium'|'hard'), "
                    "source_section (matching a heading in the notes), and source_timestamp (e.g. '00:02:15' or 'Section 1').\n"
                    "5. Return ONLY valid JSON matching QuizPayload."
                ),
            },
            {
                "role": "user",
                "content": (
                    f"Number of questions: {num_questions}\n"
                    f"Difficulty: {difficulty}\n"
                    f"{topic_clause}\n\n"
                    f"Finished Study Notes:\n{excerpt}"
                ),
            },
        ],
        QuizPayload,
        temperature=0.2,
        max_tokens=3500,
    )
    if checkpoint:
        checkpoint.save_json("quiz.json", payload.model_dump())
    return payload


def grade_quiz(quiz: QuizPayload, user_answers: dict[int, str]) -> dict:
    """Grade user answers against a validated QuizPayload and return missed-question review links."""
    results = []
    correct_count = 0

    for q in quiz.questions:
        given = (user_answers.get(q.id) or "").strip()
        expected = q.correct_answer.strip()
        if q.format in {"mcq", "true_false"}:
            is_correct = given.lower() == expected.lower()
        else:
            # Deterministic token-overlap check for short_answer responses
            exp_tokens = {w for w in expected.lower().split() if len(w) > 2}
            giv_tokens = {w for w in given.lower().split() if len(w) > 2}
            if not exp_tokens:
                is_correct = given.lower() == expected.lower()
            else:
                overlap = len(exp_tokens & giv_tokens) / len(exp_tokens)
                is_correct = (given.lower() == expected.lower()) or overlap >= 0.6

        if is_correct:
            correct_count += 1

        results.append(
            {
                "id": q.id,
                "prompt": q.prompt,
                "format": q.format,
                "user_answer": given,
                "correct_answer": q.correct_answer,
                "is_correct": is_correct,
                "explanation": q.explanation,
                "source_section": q.source_section,
                "source_timestamp": q.source_timestamp,
            }
        )

    total = len(quiz.questions)
    score_pct = round((correct_count / total) * 100.0, 1) if total else 0.0
    missed = [r for r in results if not r["is_correct"]]
    return {
        "total": total,
        "correct": correct_count,
        "score_percent": score_pct,
        "results": results,
        "missed": missed,
    }
