import os from "node:os";
import { describe, expect, it } from "vitest";
import type { TranscriptSegment } from "@lecture-assistant/shared";
import type { CheckpointAdapter } from "../worker/src/checkpoint.js";
import type { OpenRouterClient } from "../worker/src/llmClient.js";
import { runAudioPipeline, runTextPipeline } from "../worker/src/pipeline.js";
import {
  detectDocumentLanguage,
  resolveOutputLanguage,
} from "../worker/src/prompts.js";

function createMemoryCheckpoint(runDir = os.tmpdir()): CheckpointAdapter {
  const texts = new Map<string, string>();
  const jsons = new Map<string, unknown>();
  return {
    runDir,
    async loadText(key: string) {
      return texts.get(key) ?? null;
    },
    async saveText(key: string, value: string) {
      texts.set(key, value);
    },
    async loadJson<T>(key: string) {
      return (jsons.get(key) as T) ?? null;
    },
    async saveJson(key: string, value: unknown) {
      jsons.set(key, value);
    },
  };
}

interface RecordedCall {
  kind: "complete" | "completeJson";
  schemaName?: string;
  system: string;
  user: string;
}

function createMockLlm(mode: "english" | "urdu" | "mixed") {
  const calls: RecordedCall[] = [];

  const mockNotesByMode: Record<"english" | "urdu" | "mixed", string> = {
    english: [
      "## Photosynthesis Basics (Page 1)",
      "",
      "- Photosynthesis converts light energy into chemical energy using chlorophyll ($6CO_2 + 6H_2O \\rightarrow C_6H_{12}O_6 + 6O_2$).",
    ].join("\n"),
    urdu: [
      "## فوٹو سنتھیسز کی بنیادیں (Page 1)",
      "",
      "- Photosynthesis روشنی کی توانائی کو کیمیائی توانائی میں تبدیل کرتا ہے ($6CO_2 + 6H_2O \\rightarrow C_6H_{12}O_6 + 6O_2$)۔",
    ].join("\n"),
    mixed: [
      "## Photosynthesis اور Light Reaction (00:00:10)",
      "",
      "- Photosynthesis میں chlorophyll روشنی جذب کرتا ہے اور ATP بناتا ہے۔",
    ].join("\n"),
  };

  const mockLlm = {
    async complete(messages: Array<{ role: string; content: string }>) {
      const system = messages.find((m) => m.role === "system")?.content ?? "";
      const user = messages.find((m) => m.role === "user")?.content ?? "";
      calls.push({ kind: "complete", system, user });
      return mockNotesByMode[mode];
    },

    async completeJson<T>(
      messages: Array<{ role: string; content: string }>,
      schema: { parse: (v: unknown) => T },
      opts?: { schemaName?: string }
    ): Promise<T> {
      const system = messages.find((m) => m.role === "system")?.content ?? "";
      const user = messages.find((m) => m.role === "user")?.content ?? "";
      const schemaName = opts?.schemaName;
      calls.push({ kind: "completeJson", schemaName, system, user });

      if (schemaName === "GlossaryOutput") {
        const def =
          mode === "urdu"
            ? "روشنی سے توانائی بنانے کا حیاتیاتی عمل۔"
            : mode === "mixed"
              ? "Light energy کو chemical energy میں بدلنے کا عمل۔"
              : "Biological process converting light energy into chemical energy.";
        return schema.parse({
          terms: [{ term: "Photosynthesis", definition: def, location: "Page 1" }],
        });
      }

      if (schemaName === "PracticeQuestionsPayload") {
        const isUrduLike = mode === "urdu" || mode === "mixed";
        return schema.parse({
          questions: [
            {
              id: 1,
              question_type: "conceptual",
              prompt: isUrduLike
                ? "Photosynthesis میں کون سا pigment روشنی جذب کرتا ہے؟"
                : "Which pigment absorbs light in photosynthesis?",
              answer: isUrduLike ? "chlorophyll روشنی جذب کرتا ہے۔" : "Chlorophyll absorbs light.",
              explanation: isUrduLike
                ? "نباتات میں chlorophyll شمسی توانائی جذب کرنے کا ذمہ دار ہے۔"
                : "Chlorophyll captures solar energy in plants.",
              difficulty: "easy",
              source_section: isUrduLike
                ? "## فوٹو سنتھیسز کی بنیادیں (Page 1)"
                : "## Photosynthesis Basics (Page 1)",
              source_timestamp: "Page 1",
            },
          ],
        });
      }

      if (schemaName === "QuizPayload") {
        const isUrduLike = mode === "urdu" || mode === "mixed";
        return schema.parse({
          title: isUrduLike ? "Photosynthesis کوئز" : "Photosynthesis Quiz",
          difficulty_filter: "mixed",
          topic_filter: null,
          questions: [
            {
              id: 1,
              question_type: "recall",
              format: "mcq",
              prompt: isUrduLike
                ? "Photosynthesis میں کون سا molecule توانائی ذخیرہ کرتا ہے؟"
                : "Which molecule stores energy during photosynthesis?",
              options: isUrduLike
                ? ["ATP اور NADPH", "نائیٹروجن", "پانی صرف", "کاربن ڈائی آکسائیڈ"]
                : ["ATP and NADPH", "Nitrogen", "Water only", "Carbon dioxide"],
              correct_answer: isUrduLike ? "ATP اور NADPH" : "ATP and NADPH",
              explanation: isUrduLike
                ? "روشنی کے ردعمل میں ATP بنتا ہے۔"
                : "Light reactions produce ATP.",
              difficulty: "easy",
              source_section: isUrduLike
                ? "## فوٹو سنتھیسز کی بنیادیں (Page 1)"
                : "## Photosynthesis Basics (Page 1)",
              source_timestamp: "Page 1",
            },
          ],
        });
      }

      if (schemaName?.startsWith("VerificationBatch(")) {
        const target = schemaName.slice("VerificationBatch(".length, -1);
        return schema.parse({
          grounded: true,
          grounding_score: 1,
          checked_claims_count: 1,
          flagged_items: [],
          summary: `Verified ${target}`,
        });
      }

      throw new Error(`Unexpected schemaName in mock: ${schemaName}`);
    },
  } as unknown as OpenRouterClient;

  return { llm: mockLlm, calls };
}

describe("Output language deterministic rules and pipeline wiring (mocked)", () => {
  it("detectDocumentLanguage uses >30% Arabic-script letter threshold and ignores script_preference for documents", () => {
    const englishText =
      "Photosynthesis converts light energy into chemical energy using chlorophyll and water.";
    const urduText =
      "فوٹو سنتھیسز ایک اہم حیاتیاتی عمل ہے جس میں پودے سورج کی روشنی سے خوراک تیار کرتے ہیں۔";

    expect(detectDocumentLanguage(englishText)).toBe("english");
    expect(detectDocumentLanguage(urduText)).toBe("urdu");

    // Documents ignore script_preference
    expect(resolveOutputLanguage("pdf", englishText, "urdu")).toBe("english");
    expect(resolveOutputLanguage("docx", englishText, "mixed")).toBe("english");
    expect(resolveOutputLanguage("pptx", urduText, "english")).toBe("urdu");
    expect(resolveOutputLanguage("article", urduText, "mixed")).toBe("urdu");

    // Audio/video follow script_preference
    expect(resolveOutputLanguage("audio", urduText, "english")).toBe("english");
    expect(resolveOutputLanguage("video", englishText, "urdu")).toBe("urdu");
    expect(resolveOutputLanguage("audio", englishText, "mixed")).toBe("mixed");
  });

  it("English PDF stays English across notes, glossary, practice, quiz, and verify even when scriptPreference is urdu", async () => {
    const ckpt = createMemoryCheckpoint();
    await ckpt.saveJson("term_hints.json", ["Photosynthesis", "chlorophyll"]);
    const { llm, calls } = createMockLlm("english");

    const englishPdfText =
      "Page 1: Photosynthesis is the process by which green plants use sunlight to synthesize nutrients from carbon dioxide and water using chlorophyll.";

    const result = await runTextPipeline(englishPdfText, {
      sourceKind: "pdf",
      settings: { workDir: os.tmpdir(), verifyLong: false } as never,
      options: {
        title: "Plant Biology",
        scriptPreference: "urdu",
        numQuestions: 3,
      },
      checkpoint: ckpt,
      llm,
    });

    const notesCall = calls.find((c) => c.kind === "complete");
    const glossaryCall = calls.find((c) => c.schemaName === "GlossaryOutput");
    const practiceCall = calls.find((c) => c.schemaName === "PracticeQuestionsPayload");
    const quizCall = calls.find((c) => c.schemaName === "QuizPayload");
    const verifyCalls = calls.filter((c) => c.schemaName?.startsWith("VerificationBatch("));

    expect(notesCall?.system).toContain("OUTPUT LANGUAGE — ENGLISH ONLY");
    expect(glossaryCall?.system).toContain("OUTPUT LANGUAGE — ENGLISH ONLY");
    expect(practiceCall?.system).toContain("OUTPUT LANGUAGE — ENGLISH ONLY");
    expect(quizCall?.system).toContain("OUTPUT LANGUAGE — ENGLISH ONLY");
    expect(verifyCalls.length).toBe(3);
    for (const vc of verifyCalls) {
      expect(vc.system).toContain("Expected target output language mode: english.");
    }

    expect(result.notes?.notesMarkdown).toContain("Photosynthesis converts light energy");
    expect(result.quiz?.questions[0]?.prompt).toContain("Which molecule stores energy");
  });

  it("Urdu PDF produces Urdu script prompts and preserves Urdu output even when scriptPreference is english", async () => {
    const ckpt = createMemoryCheckpoint();
    await ckpt.saveJson("term_hints.json", ["Photosynthesis", "ATP"]);
    const { llm, calls } = createMockLlm("urdu");

    const urduPdfText =
      "صفحہ 1: فوٹو سنتھیسز ایک اہم حیاتیاتی عمل ہے جس میں پودے سورج کی روشنی اور پانی کی مدد سے گلوکوز بناتے ہیں۔";

    const result = await runTextPipeline(urduPdfText, {
      sourceKind: "pdf",
      settings: { workDir: os.tmpdir(), verifyLong: false } as never,
      options: {
        title: "نباتیات",
        scriptPreference: "english",
        numQuestions: 3,
      },
      checkpoint: ckpt,
      llm,
    });

    const notesCall = calls.find((c) => c.kind === "complete");
    const glossaryCall = calls.find((c) => c.schemaName === "GlossaryOutput");
    const practiceCall = calls.find((c) => c.schemaName === "PracticeQuestionsPayload");
    const quizCall = calls.find((c) => c.schemaName === "QuizPayload");
    const verifyCalls = calls.filter((c) => c.schemaName?.startsWith("VerificationBatch("));

    expect(notesCall?.system).toContain("OUTPUT LANGUAGE — URDU SCRIPT");
    expect(glossaryCall?.system).toContain("OUTPUT LANGUAGE — URDU SCRIPT");
    expect(practiceCall?.system).toContain("OUTPUT LANGUAGE — URDU SCRIPT");
    expect(quizCall?.system).toContain("OUTPUT LANGUAGE — URDU SCRIPT");
    expect(verifyCalls.length).toBe(3);
    for (const vc of verifyCalls) {
      expect(vc.system).toContain("Expected target output language mode: urdu.");
    }

    // Urdu script must NOT be stripped by English sanitizer, and English technical terms stay intact
    expect(result.notes?.notesMarkdown).toContain("روشنی کی توانائی کو کیمیائی توانائی میں تبدیل کرتا ہے");
    expect(result.notes?.notesMarkdown).toContain("Photosynthesis");
    expect(result.notes?.glossary[0]?.definition).toContain("روشنی سے توانائی");
    expect(result.practiceQuestions?.questions[0]?.prompt).toContain("کون سا pigment");
    expect(result.quiz?.questions[0]?.options?.[0]).toBe("ATP اور NADPH");
    expect(result.quiz?.questions[0]?.explanation).toContain("روشنی کے ردعمل");
  });

  it.each([
    ["english", "OUTPUT LANGUAGE — ENGLISH ONLY", "Expected target output language mode: english."],
    ["urdu", "OUTPUT LANGUAGE — URDU SCRIPT", "Expected target output language mode: urdu."],
    ["mixed", "OUTPUT LANGUAGE — MIXED (URDU + ENGLISH)", "Expected target output language mode: mixed."],
  ] as const)(
    "Audio pipeline follows scriptPreference=%s across notes, glossary, practice, quiz, and verify",
    async (mode, expectedDirective, expectedVerifyMode) => {
      const ckpt = createMemoryCheckpoint();
      await ckpt.saveJson("term_hints.json", ["Photosynthesis", "chlorophyll", "ATP"]);

      const segments: TranscriptSegment[] = [
        {
          index: 0,
          start_sec: 0,
          end_sec: 15,
          text: "آج ہم photosynthesis اور chlorophyll کے بارے میں پڑھیں گے۔",
          classification: "lecture_content",
          is_important_callout: false,
          possible_misstatement: false,
          is_silence_gap: false,
        },
      ];

      const { llm, calls } = createMockLlm(mode);

      const result = await runAudioPipeline("", {
        settings: { workDir: os.tmpdir(), verifyLong: false } as never,
        options: {
          title: "Biology Lecture",
          scriptPreference: mode,
          resumeFromStep: "notes",
          numQuestions: 3,
        },
        checkpoint: ckpt,
        existingSegments: segments,
        llm,
      });

      const notesCall = calls.find((c) => c.kind === "complete");
      const glossaryCall = calls.find((c) => c.schemaName === "GlossaryOutput");
      const practiceCall = calls.find((c) => c.schemaName === "PracticeQuestionsPayload");
      const quizCall = calls.find((c) => c.schemaName === "QuizPayload");
      const verifyCalls = calls.filter((c) => c.schemaName?.startsWith("VerificationBatch("));

      expect(notesCall?.system).toContain(expectedDirective);
      expect(glossaryCall?.system).toContain(expectedDirective);
      expect(practiceCall?.system).toContain(expectedDirective);
      expect(quizCall?.system).toContain(expectedDirective);
      expect(verifyCalls.length).toBe(3);
      for (const vc of verifyCalls) {
        expect(vc.system).toContain(expectedVerifyMode);
      }

      if (mode === "english") {
        expect(result.notes?.notesMarkdown).not.toMatch(/[\u0600-\u06FF]/);
      } else {
        expect(result.notes?.notesMarkdown).toMatch(/[\u0600-\u06FF]/);
        expect(result.notes?.notesMarkdown).toContain("Photosynthesis");
      }
    }
  );
});
