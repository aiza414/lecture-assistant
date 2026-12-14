"use client";

import { useState } from "react";
import { gradeQuiz, type QuizGradeResult } from "@lecture-assistant/shared";
import { CheckCircle2, Eye, EyeOff, RotateCcw, Trophy, XCircle } from "lucide-react";
import type { QuizRow } from "@/lib/types";

const URDU_FONT_STACK =
  '"Jameel Noori Nastaleeq", "Alvi Nastaleeq", "Noto Nastaliq Urdu", "Urdu Typesetting", "Noto Naskh Arabic", "Geeza Pro", Tahoma, system-ui, -apple-system, sans-serif';

interface QuizScreenProps {
  quizzes: QuizRow[];
}

export function QuizScreen({ quizzes }: QuizScreenProps) {
  const [selectedQuizIdx, setSelectedQuizIdx] = useState(0);
  const [mode, setMode] = useState<"interactive" | "practice">("interactive");
  const [answers, setAnswers] = useState<Record<number, string>>({});
  const [gradeResult, setGradeResult] = useState<QuizGradeResult | null>(null);
  const [revealedPractice, setRevealedPractice] = useState<Record<number, boolean>>({});

  if (quizzes.length === 0) {
    return (
      <div className="rounded-2xl border border-slate-200 bg-white p-8 text-center text-sm text-slate-500">
        No quiz generated for this lecture yet.
      </div>
    );
  }

  const activeQuiz = quizzes[selectedQuizIdx] ?? quizzes[0];
  const payload = activeQuiz.quiz_payload;
  const questions = payload?.questions ?? [];
  const practice = activeQuiz.practice_questions ?? [];

  function handleGrade() {
    if (!payload) return;
    const res = gradeQuiz(payload, answers);
    setGradeResult(res);
  }

  function handleReset() {
    setAnswers({});
    setGradeResult(null);
  }

  const resultMap = new Map(gradeResult?.results.map((r) => [r.id, r]) ?? []);

  return (
    <div className="space-y-6" style={{ fontFamily: URDU_FONT_STACK }}>
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-4 shadow-sm">
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => setMode("interactive")}
            className={`rounded-lg px-3.5 py-1.5 text-sm font-medium transition ${
              mode === "interactive"
                ? "bg-blue-600 text-white"
                : "bg-slate-100 text-slate-700 hover:bg-slate-200"
            }`}
          >
            Interactive Quiz ({questions.length})
          </button>
          <button
            type="button"
            onClick={() => setMode("practice")}
            className={`rounded-lg px-3.5 py-1.5 text-sm font-medium transition ${
              mode === "practice"
                ? "bg-blue-600 text-white"
                : "bg-slate-100 text-slate-700 hover:bg-slate-200"
            }`}
          >
            Practice Flashcards ({practice.length})
          </button>
        </div>

        {quizzes.length > 1 && (
          <select
            value={selectedQuizIdx}
            onChange={(e) => {
              setSelectedQuizIdx(Number(e.target.value));
              handleReset();
            }}
            className="rounded-lg border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700"
          >
            {quizzes.map((qz, idx) => (
              <option key={qz.id} value={idx}>
                {qz.title} ({qz.difficulty_filter})
              </option>
            ))}
          </select>
        )}
      </div>

      {mode === "interactive" ? (
        <div className="space-y-4">
          {gradeResult && (
            <div className="rounded-2xl border border-blue-200 bg-blue-50 p-5">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="flex items-center gap-3">
                  <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-blue-600 text-white">
                    <Trophy className="h-6 w-6" />
                  </div>
                  <div>
                    <div className="text-lg font-bold text-slate-900">
                      Score: {gradeResult.correct} / {gradeResult.total} ({gradeResult.score_percent}%)
                    </div>
                    <div className="text-xs text-slate-600">
                      {gradeResult.missed.length === 0
                        ? "Perfect score! Every answer matched the lecture grounding."
                        : `${gradeResult.missed.length} question(s) to review below.`}
                    </div>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={handleReset}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-blue-300 bg-white px-3.5 py-2 text-xs font-semibold text-blue-700 hover:bg-blue-50"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  <span>Retake Quiz</span>
                </button>
              </div>
            </div>
          )}

          {questions.map((q, idx) => {
            const graded = resultMap.get(q.id);
            const selected = answers[q.id] ?? "";

            return (
              <div
                key={q.id}
                className={`rounded-2xl border bg-white p-5 shadow-sm ${
                  graded
                    ? graded.is_correct
                      ? "border-emerald-300"
                      : "border-red-300"
                    : "border-slate-200"
                }`}
              >
                <div className="mb-2 flex flex-wrap items-center gap-2 text-xs">
                  <span className="rounded bg-slate-100 px-2 py-0.5 font-semibold text-slate-700">
                    Q{idx + 1}
                  </span>
                  <span className="rounded bg-blue-50 px-2 py-0.5 font-medium uppercase text-blue-700">
                    {q.format.replace("_", "/")}
                  </span>
                  <span className="rounded bg-slate-100 px-2 py-0.5 capitalize text-slate-600">
                    {q.difficulty} · {q.question_type}
                  </span>
                  <span dir="auto" className="ml-auto font-mono text-slate-400">
                    {q.source_section} ({q.source_timestamp})
                  </span>
                </div>

                <p dir="auto" className="mb-4 text-sm font-medium text-slate-900">
                  {q.prompt}
                </p>

                {q.format === "mcq" || q.format === "true_false" ? (
                  <div className="space-y-2">
                    {(q.options ?? (q.format === "true_false" ? ["True", "False"] : [])).map(
                      (option) => {
                        const isChecked = selected === option;
                        const isExpected = graded && option.trim().toLowerCase() === q.correct_answer.trim().toLowerCase();

                        return (
                          <label
                            key={option}
                            dir="auto"
                            className={`flex cursor-pointer items-center gap-3 rounded-xl border px-3.5 py-2.5 text-sm transition ${
                              graded
                                ? isExpected
                                  ? "border-emerald-400 bg-emerald-50 text-emerald-950"
                                  : isChecked && !graded.is_correct
                                  ? "border-red-300 bg-red-50 text-red-900"
                                  : "border-slate-200 bg-white text-slate-700"
                                : isChecked
                                ? "border-blue-500 bg-blue-50 text-blue-950"
                                : "border-slate-200 hover:bg-slate-50"
                            }`}
                          >
                            <input
                              type="radio"
                              name={`question-${q.id}`}
                              value={option}
                              checked={isChecked}
                              disabled={Boolean(gradeResult)}
                              onChange={() => setAnswers((prev) => ({ ...prev, [q.id]: option }))}
                              className="text-blue-600 focus:ring-blue-500"
                            />
                            <span dir="auto">{option}</span>
                          </label>
                        );
                      }
                    )}
                  </div>
                ) : (
                  <textarea
                    rows={2}
                    dir="auto"
                    disabled={Boolean(gradeResult)}
                    placeholder="Write your short answer..."
                    value={selected}
                    onChange={(e) => setAnswers((prev) => ({ ...prev, [q.id]: e.target.value }))}
                    className="w-full rounded-xl border border-slate-300 px-3.5 py-2.5 text-sm focus:border-blue-500 focus:outline-none disabled:bg-slate-50"
                  />
                )}

                {graded && (
                  <div
                    className={`mt-4 flex items-start gap-2.5 rounded-xl p-3.5 text-xs ${
                      graded.is_correct
                        ? "bg-emerald-50 text-emerald-900"
                        : "bg-red-50 text-red-900"
                    }`}
                  >
                    {graded.is_correct ? (
                      <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-600" />
                    ) : (
                      <XCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-600" />
                    )}
                    <div className="space-y-1">
                      {!graded.is_correct && (
                        <div dir="auto">
                          <strong>Expected Answer:</strong>{" "}
                          <span dir="auto">{graded.correct_answer}</span>
                        </div>
                      )}
                      <div dir="auto">
                        <strong>Explanation:</strong>{" "}
                        <span dir="auto">{graded.explanation}</span>
                      </div>
                    </div>
                  </div>
                )}
              </div>
            );
          })}

          {!gradeResult && questions.length > 0 && (
            <div className="flex justify-end">
              <button
                type="button"
                onClick={handleGrade}
                className="rounded-xl bg-blue-600 px-6 py-2.5 text-sm font-semibold text-white shadow-sm hover:bg-blue-700"
              >
                Submit & Grade Quiz
              </button>
            </div>
          )}
        </div>
      ) : (
        <div className="space-y-4">
          {practice.map((pq, idx) => {
            const revealed = Boolean(revealedPractice[pq.id]);
            return (
              <div
                key={pq.id}
                className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm"
              >
                <div className="mb-2 flex flex-wrap items-center gap-2 text-xs">
                  <span className="rounded bg-slate-100 px-2 py-0.5 font-semibold text-slate-700">
                    Practice #{idx + 1}
                  </span>
                  <span className="rounded bg-slate-100 px-2 py-0.5 capitalize text-slate-600">
                    {pq.difficulty} · {pq.question_type}
                  </span>
                  <span dir="auto" className="ml-auto font-mono text-slate-400">
                    {pq.source_section} ({pq.source_timestamp})
                  </span>
                </div>
                <p dir="auto" className="text-sm font-medium text-slate-900">
                  {pq.prompt}
                </p>
                <div className="mt-3">
                  <button
                    type="button"
                    onClick={() =>
                      setRevealedPractice((prev) => ({ ...prev, [pq.id]: !revealed }))
                    }
                    className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                  >
                    {revealed ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                    <span>{revealed ? "Hide Answer" : "Reveal Answer"}</span>
                  </button>
                </div>
                {revealed && (
                  <div className="mt-3 space-y-1.5 rounded-xl bg-slate-50 p-3.5 text-xs text-slate-800">
                    <div dir="auto">
                      <strong>Answer:</strong> <span dir="auto">{pq.answer}</span>
                    </div>
                    <div dir="auto">
                      <strong>Explanation:</strong>{" "}
                      <span dir="auto">{pq.explanation}</span>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
