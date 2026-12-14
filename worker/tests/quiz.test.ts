import { describe, expect, it, vi } from "vitest";
import {
  PracticeQuestionsPayloadSchema,
  type PracticeQuestionsPayload,
  type QuizPayload,
} from "@lecture-assistant/shared";
import { OpenRouterClient } from "../src/llmClient.js";
import { generatePracticeQuestions, generateQuiz } from "../src/quiz.js";

function makePracticeQuestion(
  id: number,
  overrides: Partial<PracticeQuestionsPayload["questions"][number]> = {}
) {
  return {
    id,
    question_type: "recall" as const,
    prompt: `Lecture concept question ${id}?`,
    answer: `Answer ${id}`,
    explanation: `Explanation ${id}`,
    difficulty: "easy" as const,
    source_section: "Section 1",
    source_timestamp: "00:01:00",
    ...overrides,
  };
}

function makeQuizQuestion(
  id: number,
  overrides: Partial<QuizPayload["questions"][number]> = {}
) {
  return {
    id,
    question_type: "recall" as const,
    format: "mcq" as const,
    prompt: `Quiz concept question ${id}?`,
    options: ["A", "B", "C", "D"],
    correct_answer: "A",
    explanation: `Quiz explanation ${id}`,
    difficulty: "medium" as const,
    source_section: "Section 1",
    source_timestamp: "00:02:00",
    ...overrides,
  };
}

function makeMockGroqSdk(
  createImpl: ReturnType<typeof vi.fn>
): NonNullable<ConstructorParameters<typeof OpenRouterClient>[0]["groqClient"]> {
  return {
    chat: {
      completions: {
        create: createImpl,
      },
    },
  } as unknown as NonNullable<ConstructorParameters<typeof OpenRouterClient>[0]["groqClient"]>;
}

describe("generatePracticeQuestions", () => {
  it("generates in batches of at most 4 questions, merges them, and includes required prompt rules", async () => {
    const completeJson = vi
      .fn()
      .mockResolvedValueOnce({
        questions: [
          makePracticeQuestion(1),
          makePracticeQuestion(2),
          makePracticeQuestion(3),
          makePracticeQuestion(4),
        ],
      })
      .mockResolvedValueOnce({
        questions: [makePracticeQuestion(1), makePracticeQuestion(2)],
      });

    const mockLlm = { completeJson } as unknown as OpenRouterClient;

    const result = await generatePracticeQuestions(
      "## Lecture Content\nATP synthase produces ATP.\n## Lab Activities\n1. Pipette 5ml.",
      mockLlm,
      { numQuestions: 6, difficulty: "mixed" }
    );

    expect(completeJson).toHaveBeenCalledTimes(2);
    expect(result.questions).toHaveLength(6);
    expect(result.questions.map((q) => q.id)).toEqual([1, 2, 3, 4, 5, 6]);

    const firstCallMessages = completeJson.mock.calls[0][0] as Array<{ role: string; content: string }>;
    const secondCallMessages = completeJson.mock.calls[1][0] as Array<{ role: string; content: string }>;

    expect(firstCallMessages[0].content).toContain('{"questions":[...]}');
    expect(firstCallMessages[0].content).toMatch(/escape.*quotes/i);
    expect(firstCallMessages[0].content).toMatch(/backslashes/i);
    expect(firstCallMessages[0].content).toMatch(/brackets/i);
    expect(firstCallMessages[0].content).toMatch(/LaTeX/i);
    expect(firstCallMessages[0].content).toMatch(/lecture content only/i);
    expect(firstCallMessages[0].content).toMatch(/lab activities/i);
    expect(firstCallMessages[0].content).toMatch(/exercise lists/i);

    expect(firstCallMessages[1].content).toContain("4 practice question(s)");
    expect(secondCallMessages[1].content).toContain("2 practice question(s)");
    expect(secondCallMessages[1].content).toContain("Lecture concept question 1?");
  });

  it("keeps good batches when another batch fails", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const completeJson = vi
        .fn()
        .mockResolvedValueOnce({
          questions: [
            makePracticeQuestion(1),
            makePracticeQuestion(2),
            makePracticeQuestion(3),
            makePracticeQuestion(4),
          ],
        })
        .mockRejectedValueOnce(
          new Error("Failed to obtain valid PracticeQuestionsPayload JSON after repair")
        );

      const mockLlm = { completeJson } as unknown as OpenRouterClient;

      const result = await generatePracticeQuestions("Lecture notes content", mockLlm, {
        numQuestions: 5,
      });

      expect(completeJson).toHaveBeenCalledTimes(2);
      expect(result.questions).toHaveLength(4);
      expect(result.questions.map((q) => q.id)).toEqual([1, 2, 3, 4]);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("throws only when ALL practice question batches fail", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const completeJson = vi
        .fn()
        .mockRejectedValue(
          new Error("Failed to obtain valid PracticeQuestionsPayload JSON after repair")
        );

      const mockLlm = { completeJson } as unknown as OpenRouterClient;

      await expect(
        generatePracticeQuestions("Lecture notes content", mockLlm, { numQuestions: 5 })
      ).rejects.toThrow("Failed to obtain valid PracticeQuestionsPayload JSON after repair");
      expect(completeJson).toHaveBeenCalledTimes(2);
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe("generateQuiz", () => {
  it("batches at most 4 questions per call and keeps good batches on partial failure", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const completeJson = vi
        .fn()
        .mockRejectedValueOnce(new Error("Batch 1 failed"))
        .mockResolvedValueOnce({
          title: "Cell Respiration Quiz",
          difficulty_filter: "mixed",
          topic_filter: null,
          questions: [makeQuizQuestion(1), makeQuizQuestion(2)],
        });

      const mockLlm = { completeJson } as unknown as OpenRouterClient;
      const result = await generateQuiz("Lecture notes on glycolysis", mockLlm, {
        numQuestions: 6,
      });

      expect(completeJson).toHaveBeenCalledTimes(2);
      expect(result.title).toBe("Cell Respiration Quiz");
      expect(result.questions).toHaveLength(2);
      expect(result.questions.map((q) => q.id)).toEqual([1, 2]);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("throws when ALL quiz batches fail", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const completeJson = vi.fn().mockRejectedValue(new Error("Quiz JSON invalid"));
      const mockLlm = { completeJson } as unknown as OpenRouterClient;

      await expect(
        generateQuiz("Lecture notes", mockLlm, { numQuestions: 6 })
      ).rejects.toThrow("Quiz JSON invalid");
      expect(completeJson).toHaveBeenCalledTimes(2);
    } finally {
      warnSpy.mockRestore();
    }
  });
});

describe("OpenRouterClient JSON mode and parsing", () => {
  it("passes response_format json_object on Groq for completeJson and retries once without it if rejected", async () => {
    const createMock = vi
      .fn()
      .mockRejectedValueOnce(
        Object.assign(new Error("response_format json_object is not supported"), { status: 400 })
      )
      .mockResolvedValueOnce({
        choices: [
          {
            finish_reason: "stop",
            message: {
              content: JSON.stringify({ questions: [makePracticeQuestion(1)] }),
            },
          },
        ],
      });

    const client = new OpenRouterClient({
      apiKey: "",
      primaryModel: "",
      groqApiKey: "mock-groq-key",
      groqModel: "openai/gpt-oss-120b",
      groqFallbackModel: "",
      groqClient: makeMockGroqSdk(createMock),
      minIntervalMs: 0,
      sleepFn: async () => {},
    });

    const result = await client.completeJson(
      [{ role: "user", content: "Generate 1 question" }],
      PracticeQuestionsPayloadSchema,
      { schemaName: "PracticeQuestionsPayload" }
    );

    expect(result.questions).toHaveLength(1);
    expect(createMock).toHaveBeenCalledTimes(2);
    expect(createMock.mock.calls[0][0].response_format).toEqual({ type: "json_object" });
    expect(createMock.mock.calls[1][0].response_format).toBeUndefined();

    const sentMessages = createMock.mock.calls[0][0].messages as Array<{ role: string; content: string }>;
    expect(sentMessages[0].content).toMatch(/escape.*quotes/i);
    expect(sentMessages[0].content).toMatch(/backslashes/i);
    expect(sentMessages[0].content).toMatch(/brackets/i);
    expect(sentMessages[0].content).toMatch(/LaTeX/i);
  });

  it("does not pass response_format json_object on Groq for plain complete calls", async () => {
    const createMock = vi.fn().mockResolvedValueOnce({
      choices: [
        {
          finish_reason: "stop",
          message: { content: "OK" },
        },
      ],
    });

    const client = new OpenRouterClient({
      apiKey: "",
      primaryModel: "",
      groqApiKey: "mock-groq-key",
      groqModel: "openai/gpt-oss-120b",
      groqFallbackModel: "",
      groqClient: makeMockGroqSdk(createMock),
      minIntervalMs: 0,
      sleepFn: async () => {},
    });

    const res = await client.complete([{ role: "user", content: "Reply with OK." }]);
    expect(res).toBe("OK");
    expect(createMock.mock.calls[0][0].response_format).toBeUndefined();
  });

  it("strips ```json fences, cuts text outside first balanced {...}, and handles escaped LaTeX/quotes", async () => {
    const payload = {
      questions: [
        makePracticeQuestion(1, {
          prompt: 'What is \\frac{1}{2} of "work" [J]?',
          answer: 'Use $W = \\frac{1}{2}mv^2$ with [kg] and "quotes".',
        }),
      ],
    };
    const messyOutput = [
      "Sure! Here is your JSON response:",
      "```json",
      JSON.stringify(payload),
      "```",
      "Extra trailing commentary {not valid json}",
    ].join("\n");

    const createMock = vi.fn().mockResolvedValueOnce({
      choices: [
        {
          finish_reason: "stop",
          message: { content: messyOutput },
        },
      ],
    });

    const client = new OpenRouterClient({
      apiKey: "",
      primaryModel: "",
      groqApiKey: "mock-groq-key",
      groqModel: "openai/gpt-oss-120b",
      groqFallbackModel: "",
      groqClient: makeMockGroqSdk(createMock),
      minIntervalMs: 0,
      sleepFn: async () => {},
    });

    const result = await client.completeJson(
      [{ role: "user", content: "Generate 1 question" }],
      PracticeQuestionsPayloadSchema,
      { schemaName: "PracticeQuestionsPayload" }
    );

    expect(result.questions).toHaveLength(1);
    expect(result.questions[0].prompt).toContain("\\frac{1}{2}");
  });

  it("cuts text outside first balanced [...] and wraps a bare array as {questions:[...]}", async () => {
    const bareArrayOutput = [
      "Here are the questions:",
      "```json",
      JSON.stringify([makePracticeQuestion(1), makePracticeQuestion(2)]),
      "```",
      "Let me know if you need more [questions]!",
    ].join("\n");

    const createMock = vi.fn().mockResolvedValueOnce({
      choices: [
        {
          finish_reason: "stop",
          message: { content: bareArrayOutput },
        },
      ],
    });

    const client = new OpenRouterClient({
      apiKey: "",
      primaryModel: "",
      groqApiKey: "mock-groq-key",
      groqModel: "openai/gpt-oss-120b",
      groqFallbackModel: "",
      groqClient: makeMockGroqSdk(createMock),
      minIntervalMs: 0,
      sleepFn: async () => {},
    });

    const result = await client.completeJson(
      [{ role: "user", content: "Generate 2 questions" }],
      PracticeQuestionsPayloadSchema,
      { schemaName: "PracticeQuestionsPayload" }
    );

    expect(result.questions).toHaveLength(2);
    expect(result.questions[0].id).toBe(1);
    expect(result.questions[1].id).toBe(2);
  });
});
