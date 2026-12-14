import {
  PracticeQuestionsPayloadSchema,
  QuizPayloadSchema,
  sanitizeEnglishStudyText,
  type DifficultyFilter,
  type PracticeQuestionsPayload,
  type QuizPayload,
  type ScriptPreference,
} from "@lecture-assistant/shared";
import type { CheckpointAdapter } from "./checkpoint.js";
import type { OpenRouterClient } from "./llmClient.js";
import {
  buildPracticeQuestionsSystemPrompt,
  buildQuizSystemPrompt,
} from "./prompts.js";

function sanitizeQuizField(
  text: string,
  outputLanguage: ScriptPreference,
  fallbackLocation?: string
): string {
  return outputLanguage === "english"
    ? sanitizeEnglishStudyText(text, fallbackLocation)
    : text.trim();
}

const MAX_QUESTIONS_PER_BATCH = 4;

const JSON_ESCAPING_INSTRUCTIONS =
  'Inside JSON strings, properly escape double quotes (\\"), backslashes (\\\\), brackets, and LaTeX commands (e.g., \\\\frac{a}{b}, \\\\alpha, \\\\(x^2\\\\)).';

const PRACTICE_JSON_ONLY_INSTRUCTIONS =
  'Return ONLY {"questions":[...]} — a single raw JSON object with ONLY the "questions" array, no extra top-level keys, no title, no markdown fences, and no commentary.';

const LECTURE_CONTENT_ONLY_INSTRUCTIONS =
  "Questions must come from lecture content only (concepts, theory, definitions, mechanisms, and worked examples taught in the lecture). Do NOT generate questions from lab activities, lab instructions, exercise lists, homework sets, or assignment tasks.";

function splitIntoBatches(total: number, maxBatchSize = MAX_QUESTIONS_PER_BATCH): number[] {
  const target = Math.max(1, Math.floor(total));
  const batches: number[] = [];
  let remaining = target;
  while (remaining > 0) {
    const size = Math.min(maxBatchSize, remaining);
    batches.push(size);
    remaining -= size;
  }
  return batches;
}

export async function generatePracticeQuestions(
  notesMarkdown: string,
  llm: OpenRouterClient,
  options?: {
    checkpoint?: CheckpointAdapter;
    numQuestions?: number;
    difficulty?: DifficultyFilter;
    topic?: string;
    outputLanguage?: ScriptPreference;
  }
): Promise<PracticeQuestionsPayload> {
  const ckpt = options?.checkpoint;
  if (ckpt) {
    const cached = await ckpt.loadJson<PracticeQuestionsPayload>("practice_questions.json");
    if (cached) return PracticeQuestionsPayloadSchema.parse(cached);
  }

  const numQuestions = Math.max(1, Math.floor(options?.numQuestions ?? 5));
  const difficulty = options?.difficulty ?? "mixed";
  const outputLanguage: ScriptPreference = options?.outputLanguage ?? "english";
  const topicClause = options?.topic
    ? `Focus specifically on the topic: ${options.topic}.`
    : "Cover the breadth of the notes.";
  const excerpt = notesMarkdown.slice(0, 28_000);
  const batches = splitIntoBatches(numQuestions, MAX_QUESTIONS_PER_BATCH);

  const systemPrompt = [
    buildPracticeQuestionsSystemPrompt(outputLanguage),
    LECTURE_CONTENT_ONLY_INSTRUCTIONS,
    PRACTICE_JSON_ONLY_INSTRUCTIONS,
    JSON_ESCAPING_INSTRUCTIONS,
  ].join("\n\n");

  const collected: PracticeQuestionsPayload["questions"] = [];
  let lastError: unknown;

  for (let i = 0; i < batches.length; i++) {
    const batchSize = batches[i];
    const priorPrompts =
      collected.length > 0
        ? [
            "",
            "Do NOT repeat these already-generated questions:",
            ...collected.map((q, idx) => `${idx + 1}. ${q.prompt}`),
          ]
        : [];

    try {
      const payload = await llm.completeJson(
        [
          { role: "system", content: systemPrompt },
          {
            role: "user",
            content: [
              `Return ONLY {"questions":[...]} with exactly ${batchSize} practice question(s).`,
              batches.length > 1 ? `Batch ${i + 1} of ${batches.length}.` : "",
              `Output Language: ${outputLanguage}`,
              `Difficulty target: ${difficulty}`,
              topicClause,
              LECTURE_CONTENT_ONLY_INSTRUCTIONS,
              JSON_ESCAPING_INSTRUCTIONS,
              ...priorPrompts,
              "",
              `Finished Study Notes:\n${excerpt}`,
            ]
              .filter((line) => line !== "")
              .join("\n"),
          },
        ],
        PracticeQuestionsPayloadSchema,
        {
          schemaName: "PracticeQuestionsPayload",
          schemaHint:
            '{ "questions": [{ "id": 1, "question_type": "recall", "prompt": "...", "answer": "...", "explanation": "...", "difficulty": "easy", "source_section": "...", "source_timestamp": "00:01:00" }] }',
          temperature: 0.2,
          maxTokens: 4096,
          repairAttempts: 1,
        }
      );

      for (const q of payload.questions) {
        collected.push({
          ...q,
          prompt: sanitizeQuizField(q.prompt, outputLanguage, q.source_timestamp),
          answer: sanitizeQuizField(q.answer, outputLanguage, q.source_timestamp),
          explanation: sanitizeQuizField(q.explanation, outputLanguage, q.source_timestamp),
          source_section: sanitizeQuizField(q.source_section, outputLanguage, q.source_timestamp),
        });
      }
    } catch (err: unknown) {
      lastError = err;
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(
        `Practice questions batch ${i + 1}/${batches.length} failed (${msg}); keeping good batches.`
      );
    }
  }

  if (collected.length === 0) {
    throw lastError instanceof Error
      ? lastError
      : new Error(String(lastError ?? "All practice question batches failed."));
  }

  const sanitized: PracticeQuestionsPayload = {
    questions: collected.slice(0, numQuestions).map((q, idx) => ({
      ...q,
      id: idx + 1,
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
    outputLanguage?: ScriptPreference;
  }
): Promise<QuizPayload> {
  const ckpt = options?.checkpoint;
  if (ckpt) {
    const cached = await ckpt.loadJson<QuizPayload>("quiz.json");
    if (cached) return QuizPayloadSchema.parse(cached);
  }

  const numQuestions = Math.max(1, Math.floor(options?.numQuestions ?? 6));
  const difficulty = options?.difficulty ?? "mixed";
  const outputLanguage: ScriptPreference = options?.outputLanguage ?? "english";
  const topicClause = options?.topic
    ? `Focus specifically on the topic: ${options.topic}.`
    : "Cover all major sections of the notes.";
  const excerpt = notesMarkdown.slice(0, 28_000);
  const batches = splitIntoBatches(numQuestions, MAX_QUESTIONS_PER_BATCH);

  const systemPrompt = [
    buildQuizSystemPrompt(outputLanguage),
    LECTURE_CONTENT_ONLY_INSTRUCTIONS,
    JSON_ESCAPING_INSTRUCTIONS,
  ].join("\n\n");

  let firstGoodPayload: QuizPayload | null = null;
  const collected: QuizPayload["questions"] = [];
  let lastError: unknown;

  for (let i = 0; i < batches.length; i++) {
    const batchSize = batches[i];
    const priorPrompts =
      collected.length > 0
        ? [
            "",
            "Do NOT repeat these already-generated questions:",
            ...collected.map((q, idx) => `${idx + 1}. ${q.prompt}`),
          ]
        : [];

    try {
      const payload = await llm.completeJson(
        [
          { role: "system", content: systemPrompt },
          {
            role: "user",
            content: [
              `Number of questions: ${batchSize}`,
              batches.length > 1 ? `Batch ${i + 1} of ${batches.length}.` : "",
              `Output Language: ${outputLanguage}`,
              `Difficulty: ${difficulty}`,
              topicClause,
              LECTURE_CONTENT_ONLY_INSTRUCTIONS,
              JSON_ESCAPING_INSTRUCTIONS,
              ...priorPrompts,
              "",
              `Finished Study Notes:\n${excerpt}`,
            ]
              .filter((line) => line !== "")
              .join("\n"),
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

      if (!firstGoodPayload && payload.questions.length > 0) {
        firstGoodPayload = payload;
      }

      for (const q of payload.questions) {
        collected.push({
          ...q,
          prompt: sanitizeQuizField(q.prompt, outputLanguage, q.source_timestamp),
          options: q.options
            ? q.options.map((opt) => sanitizeQuizField(opt, outputLanguage, q.source_timestamp))
            : null,
          correct_answer: sanitizeQuizField(q.correct_answer, outputLanguage, q.source_timestamp),
          explanation: sanitizeQuizField(q.explanation, outputLanguage, q.source_timestamp),
          source_section: sanitizeQuizField(q.source_section, outputLanguage, q.source_timestamp),
        });
      }
    } catch (err: unknown) {
      lastError = err;
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`Quiz batch ${i + 1}/${batches.length} failed (${msg}); keeping good batches.`);
    }
  }

  if (!firstGoodPayload || collected.length === 0) {
    throw lastError instanceof Error
      ? lastError
      : new Error(String(lastError ?? "All quiz batches failed."));
  }

  const sanitized: QuizPayload = {
    ...firstGoodPayload,
    title: sanitizeQuizField(firstGoodPayload.title, outputLanguage),
    questions: collected.slice(0, numQuestions).map((q, idx) => ({
      ...q,
      id: idx + 1,
    })),
  };

  if (ckpt) await ckpt.saveJson("quiz.json", sanitized);
  return sanitized;
}
