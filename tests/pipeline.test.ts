import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ffmpeg from "fluent-ffmpeg";
import ffmpegStatic from "ffmpeg-static";
import { describe, expect, it, vi } from "vitest";
import {
  buildTableOfContents,
  gradeQuiz,
  normalizeLanguageHint,
  normalizeScriptPreference,
  QuizPayloadSchema,
  type QuizPayload,
} from "@lecture-assistant/shared";
import {
  computeSpeechRegionsAndGaps,
  parseSilenceDetectLog,
  prepareSpeechAudio,
  splitSpeechRegionsIntoPieces,
} from "../worker/src/audio.js";
import { FileCheckpointStore } from "../worker/src/checkpoint.js";
import { chunkPlainText } from "../worker/src/chunker.js";
import type { WorkerSettings } from "../worker/src/config.js";
import { generateNotesMapReduce } from "../worker/src/notes.js";
import {
  buildWhisperPrompt,
  filterAndCleanGroqSegments,
  inspectScript,
  isStandaloneHallucination,
  removeRepeatedLoops,
  resolveWhisperLanguageHint,
  shouldDropWhisperSegment,
  transcribePieces,
} from "../worker/src/transcribe.js";
import type { OpenRouterClient } from "../worker/src/llmClient.js";

function createTestSettings(workDir: string): WorkerSettings {
  return {
    openrouterApiKey: "test-key",
    openrouterModel: "test-model",
    openrouterFallbackModel: "",
    groqApiKey: "",
    supabaseUrl: "",
    supabaseServiceRoleKey: "",
    supabaseBucket: "lectures",
    llmMinIntervalMs: 0,
    llmMaxRetries: 1,
    maxSpeechPieceSec: 30,
    silenceNoiseDb: "-35dB",
    silenceMinDurationSec: 0.7,
    longGapThresholdSec: 20,
    workDir,
    mediaRetention: "delete",
    groqHourlyAudioSec: 7200,
  };
}

describe("Audio silence handling", () => {
  it("60 s of pure silence produces 0 speech pieces and no transcribed text", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "la-silence-"));
    try {
      const silentWav = path.join(tmpDir, "silence_60s.wav");
      const ffmpegPath = typeof ffmpegStatic === "string" ? ffmpegStatic : "";
      expect(ffmpegPath).toBeTruthy();
      ffmpeg.setFfmpegPath(ffmpegPath);

      await new Promise<void>((resolve, reject) => {
        ffmpeg()
          .input("anullsrc=r=16000:cl=mono")
          .inputFormat("lavfi")
          .duration(60)
          .audioCodec("pcm_s16le")
          .on("error", reject)
          .on("end", () => resolve())
          .save(silentWav);
      });

      const prepared = await prepareSpeechAudio(silentWav, path.join(tmpDir, "work"));
      expect(prepared.pieces).toHaveLength(0);
      expect(prepared.speechRegions).toHaveLength(0);
      expect(prepared.silenceGaps).toHaveLength(1);
      expect(prepared.silenceGaps[0].startSec).toBe(0);
      expect(prepared.silenceGaps[0].endSec).toBeGreaterThanOrEqual(59.5);

      const transcript = await transcribePieces(
        prepared.pieces,
        prepared.silenceGaps,
        createTestSettings(tmpDir)
      );
      expect(transcript.modelsUsed).toHaveLength(0);
      const speechSegments = transcript.segments.filter((s) => !s.is_silence_gap);
      expect(speechSegments).toHaveLength(0);
      expect(transcript.fullText).toContain("[No speech 00:00:00-00:01:00]");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("splits speech regions into <= 30s pieces and preserves gaps > 20s", () => {
    const silences = parseSilenceDetectLog(
      [
        "[silencedetect @ 0x1] silence_start: 45.0",
        "[silencedetect @ 0x1] silence_end: 70.0 | silence_duration: 25.0",
      ],
      100
    );
    const { speechRegions, longGaps } = computeSpeechRegionsAndGaps(silences, 100);
    expect(longGaps).toEqual([{ startSec: 45, endSec: 70 }]);
    const pieces = splitSpeechRegionsIntoPieces(speechRegions, 30);
    expect(pieces.length).toBeGreaterThanOrEqual(3);
    for (const p of pieces) {
      expect(p.endSec - p.startSec).toBeLessThanOrEqual(30.001);
    }
  });
});

describe("Whisper hallucination & quality filters", () => {
  it("drops segments failing no_speech_prob, avg_logprob, or compression_ratio thresholds", () => {
    expect(shouldDropWhisperSegment({ start: 0, end: 2, text: "hi", no_speech_prob: 0.65 })).toBe(true);
    expect(shouldDropWhisperSegment({ start: 0, end: 2, text: "hi", avg_logprob: -1.1 })).toBe(true);
    expect(shouldDropWhisperSegment({ start: 0, end: 2, text: "hi", compression_ratio: 2.5 })).toBe(true);
    expect(
      shouldDropWhisperSegment({
        start: 0,
        end: 2,
        text: "Solid has fixed shape.",
        no_speech_prob: 0.1,
        avg_logprob: -0.2,
        compression_ratio: 1.3,
      })
    ).toBe(false);
  });

  it("drops standalone edge/isolated hallucinations and removes repeated loops", () => {
    expect(
      isStandaloneHallucination("Thanks for watching!", {
        isEdge: true,
        durationSec: 1.5,
        isIsolated: false,
      })
    ).toBe(true);
    expect(
      isStandaloneHallucination("Subtitles by Amara.org", {
        isEdge: false,
        durationSec: 2.0,
        isIsolated: true,
      })
    ).toBe(true);
    expect(
      isStandaloneHallucination("Thank you for asking about states of matter and phase transitions.", {
        isEdge: false,
        durationSec: 5.0,
        isIsolated: false,
      })
    ).toBe(false);

    expect(removeRepeatedLoops("haan haan haan haan haan matter has mass")).toBe(
      "haan matter has mass"
    );
    expect(
      removeRepeatedLoops("Atoms combine. Atoms combine. Molecules form.")
    ).toBe("Atoms combine. Molecules form.");
  });

  it("adds piece offset back and flags low-confidence negations", () => {
    const cleaned = filterAndCleanGroqSegments(
      [
        { start: 0, end: 1.2, text: "Thank you." },
        { start: 1.5, end: 4.5, text: "Gas does not have fixed volume.", avg_logprob: -0.75 },
      ],
      120,
      "whisper-large-v3"
    );
    expect(cleaned).toHaveLength(1);
    expect(cleaned[0].start_sec).toBe(121.5);
    expect(cleaned[0].end_sec).toBe(124.5);
    expect(cleaned[0].flags).toContain("low_confidence_negation");
  });

  it("inspects Urdu/English script and normalizes legacy language/script hints", () => {
    expect(normalizeLanguageHint("hi")).toBe("mixed");
    expect(normalizeLanguageHint("ur")).toBe("ur");
    expect(normalizeLanguageHint("en")).toBe("en");
    expect(normalizeScriptPreference("auto")).toBe("mixed");
    expect(normalizeScriptPreference("roman")).toBe("english");
    expect(normalizeScriptPreference("devanagari")).toBe("urdu");
    expect(resolveWhisperLanguageHint("en")).toBe("en");
    expect(resolveWhisperLanguageHint("ur")).toBe("ur");
    expect(resolveWhisperLanguageHint("mixed")).toBe("ur");

    const stats = inspectScript("مادہ اور mass");
    expect(stats.urduChars).toBeGreaterThan(0);
    expect(stats.latinChars).toBe(4);
    expect(stats.mode).toBe("mixed");

    const prompt = buildWhisperPrompt(["thermodynamics"], "mixed", "mixed");
    expect(prompt).toContain("Urdu");
    expect(prompt).toContain("thermodynamics");
  });
});

describe("Quiz schema & grading", () => {
  it("validates strict MCQ, true_false, and short_answer questions", () => {
    const valid: QuizPayload = QuizPayloadSchema.parse({
      title: "Matter Quiz",
      difficulty_filter: "mixed",
      questions: [
        {
          id: 1,
          question_type: "recall",
          format: "mcq",
          prompt: "Which state of matter has both definite shape and definite volume?",
          options: ["Solid", "Liquid", "Gas", "Plasma"],
          correct_answer: "Solid",
          explanation: "Solids have tightly packed particles.",
          difficulty: "easy",
          source_section: "## States of Matter (00:00:30)",
          source_timestamp: "00:00:30",
        },
        {
          id: 2,
          question_type: "conceptual",
          format: "true_false",
          prompt: "Gases are easily compressible.",
          correct_answer: "true",
          explanation: "Large intermolecular space allows compression.",
          difficulty: "easy",
          source_section: "## States of Matter (00:01:10)",
          source_timestamp: "00:01:10",
        },
      ],
    });
    expect(valid.questions[1].options).toEqual(["True", "False"]);
    expect(valid.questions[1].correct_answer).toBe("True");

    const graded = gradeQuiz(valid, { 1: "Solid", 2: "False" });
    expect(graded.correct).toBe(1);
    expect(graded.missed).toHaveLength(1);
    expect(graded.missed[0].id).toBe(2);
  });

  it("rejects invalid MCQ where correct_answer is not in options", () => {
    expect(() =>
      QuizPayloadSchema.parse({
        title: "Bad Quiz",
        questions: [
          {
            id: 1,
            question_type: "recall",
            format: "mcq",
            prompt: "Test prompt here?",
            options: ["A", "B", "C", "D"],
            correct_answer: "E",
            explanation: "Because E.",
            difficulty: "easy",
            source_section: "## Sec",
            source_timestamp: "00:00:10",
          },
        ],
      })
    ).toThrow();
  });
});

describe("Checkpointed resume & TOC", () => {
  it("resumes chunk notes generation without re-calling LLM for saved chunks", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "la-resume-"));
    try {
      const ckpt = new FileCheckpointStore(tmpDir);
      await ckpt.saveJson("chunk_notes/0000.json", {
        chunkIndex: 0,
        startLabel: "Section 1",
        endLabel: "Section 1",
        topicsCovered: ["Cached Topic"],
        markdownNotes: "## Cached Topic (Section 1)\n\n- Cached definition from previous run.",
      });

      const chunks = [
        ...chunkPlainText("First chunk text for testing.", { minWords: 1, targetWords: 5, maxWords: 10 }),
        ...chunkPlainText("Second chunk text for testing.", { minWords: 1, targetWords: 5, maxWords: 10 }),
      ].map((c, idx) => ({ ...c, index: idx }));

      const completeMock = vi
        .fn()
        .mockResolvedValueOnce("## Second Topic (Section 2)\n\n- Newly generated bullet point.");
      const completeJsonMock = vi.fn().mockResolvedValueOnce({
        terms: [{ term: "Cached", definition: "Saved state", location: "Section 1" }],
      });

      const fakeLlm = {
        complete: completeMock,
        completeJson: completeJsonMock,
      } as unknown as OpenRouterClient;

      const bundle = await generateNotesMapReduce(chunks, fakeLlm, {
        checkpoint: ckpt,
        lectureTitle: "Resume Test",
        sourceKind: "text",
      });

      // Only 1 chunk call (complete) + 1 glossary call (completeJson)
      expect(completeMock).toHaveBeenCalledTimes(1);
      expect(completeJsonMock).toHaveBeenCalledTimes(1);
      expect(bundle.notesMarkdown).toContain("# Resume Test");
      expect(bundle.notesMarkdown).toContain("## Table of Contents");
      expect(bundle.notesMarkdown).toContain("Cached definition from previous run.");
      expect(bundle.notesMarkdown).toContain("Newly generated bullet point.");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("builds deterministic TOC from H2 and H3 headings", () => {
    const toc = buildTableOfContents("## Intro (00:00:05)\n### Definition (00:00:30)");
    expect(toc).toContain("- [Intro (00:00:05)](#intro-000005)");
    expect(toc).toContain("  - [Definition (00:00:30)](#definition-000030)");
  });
});
