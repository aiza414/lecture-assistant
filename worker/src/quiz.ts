import {
  PracticeQuestionsPayloadSchema,
  QuizPayloadSchema,
  sanitizeEnglishStudyText,
  type DifficultyFilter,
  type PracticeQuestionsPayload,
  type QuizPayload,
} from "@lecture-assistant/shared";
import type { CheckpointAdapter } from "./checkpoint.js";
import type { OpenRouterClient } from "./llmClient.js";
import { PRACTICE_QUESTIONS_SYSTEM_PROMPT, QUIZ_SYSTEM_PROMPT } from "./prompts.js";

export async function generatePracticeQuestions(
  notesMarkdown: string,
  llm: OpenRouterClient,
  options?: {
    checkpoint?: CheckpointAdapter;
    numQuestions?: number;
    difficulty?: DifficultyFilter;
    topic?: string;
  }
): Promise<PracticeQuestionsPayload> {
  const ckpt = options?.checkpoint;
  if (ckpt) {
    const cached = await ckpt.loadJson<PracticeQuestionsPayload>("practice_questions.json");
    if (cached) return PracticeQuestionsPayloadSchema.parse(cached);
  }

  const numQuestions = options?.numQuestions ?? 5;
  const difficulty = options?.difficulty ?? "mixed";
  const topicClause = options?.topic
    ? `Focus specifically on the topic: ${options.topic}.`
    : "Cover the breadth of the notes.";
  const excerpt = notesMarkdown.slice(0, 28_000);

  const payload = await llm.completeJson(
    [
      { role: "system", content: PRACTICE_QUESTIONS_SYSTEM_PROMPT },
      {
        role: "user",
        content: [
          `Number of practice questions: ${numQuestions}`,
          `Difficulty target: ${difficulty}`,
          topicClause,
          "",
          `Finished Study Notes:\n${excerpt}`,
        ].join("\n"),
      },
    ],
    PracticeQuestionsPayloadSchema,
    {
      schemaName: "PracticeQuestionsPayload",
      schemaHint:
        '{ "questions": [{ "id": 1, "question_type": "recall", "prompt": "...", "answer": "...", "explanation": "...", "difficulty": "easy", "source_section": "...", "source_timestamp": "00:01:00" }] }',
      temperature: 0.2,
      maxTokens: 4096,
    }
  );

  const sanitized: PracticeQuestionsPayload = {
    questions: payload.questions.map((q) => ({
      ...q,
      prompt: sanitizeEnglishStudyText(q.prompt, q.source_timestamp),
      answer: sanitizeEnglishStudyText(q.answer, q.source_timestamp),
      explanation: sanitizeEnglishStudyText(q.explanation, q.source_timestamp),
      source_section: sanitizeEnglishStudyText(q.source_section, q.source_timestamp),
    })),
  };

  if (ckpt) await ckpt.saveJson("practice_questions.json", sanitized);
  return sanitized;
}

export async function generateQuiz(
  notesMarkdown: string,
  llm: OpenRouterClient,
  options?: {
    checkpoint?: CheckpointAdapter;
    numQuestions?: number;
    difficulty?: DifficultyFilter;
    topic?: string;
  }
): Promise<QuizPayload> {
  const ckpt = options?.checkpoint;
  if (ckpt) {
    const cached = await ckpt.loadJson<QuizPayload>("quiz.json");
    if (cached) return QuizPayloadSchema.parse(cached);
  }

  const numQuestions = options?.numQuestions ?? 6;
  const difficulty = options?.difficulty ?? "mixed";
  const topicClause = options?.topic
    ? `Focus specifically on the topic: ${options.topic}.`
    : "Cover all major sections of the notes.";
  const excerpt = notesMarkdown.slice(0, 28_000);

  const payload = await llm.completeJson(
    [
      { role: "system", content: QUIZ_SYSTEM_PROMPT },
      {
        role: "user",
        content: [
          `Number of questions: ${numQuestions}`,
          `Difficulty: ${difficulty}`,
          topicClause,
          "",
          `Finished Study Notes:\n${excerpt}`,
        ].join("\n"),
      },
    ],
    QuizPayloadSchema,
    {
      schemaName: "QuizPayload",
      schemaHint:
        '{ "title": "...", "difficulty_filter": "mixed", "topic_filter": null, "questions": [{ "id": 1, "question_type": "recall", "format": "mcq", "prompt": "...", "options": ["A","B","C","D"], "correct_answer": "A", "explanation": "...", "difficulty": "medium", "source_section": "...", "source_timestamp": "00:01:00" }] }',
      temperature: 0.2,
      maxTokens: 5000,
      repairAttempts: 1,
    }
  );

  const sanitized: QuizPayload = {
    ...payload,
    title: sanitizeEnglishStudyText(payload.title),
    questions: payload.questions.map((q) => ({
      ...q,
      prompt: sanitizeEnglishStudyText(q.prompt, q.source_timestamp),
      options: q.options ? q.options.map((opt) => sanitizeEnglishStudyText(opt, q.source_timestamp)) : null,
      correct_answer: sanitizeEnglishStudyText(q.correct_answer, q.source_timestamp),
      explanation: sanitizeEnglishStudyText(q.explanation, q.source_timestamp),
      source_section: sanitizeEnglishStudyText(q.source_section, q.source_timestamp),
    })),
  };

  if (ckpt) await ckpt.saveJson("quiz.json", sanitized);
  return sanitized;
}
