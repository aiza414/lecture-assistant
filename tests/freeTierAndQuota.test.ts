import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  ARABIC_SCRIPT_RE,
  CreateLectureJobInputSchema,
  normalizeLanguageHint,
  normalizeScriptPreference,
} from "@lecture-assistant/shared";
import { cleanupCompletedMediaAndTmp, deleteOldTmpFiles } from "../worker/src/cleanup.js";
import type { WorkerSettings } from "../worker/src/config.js";
import { classifyAndCorrectTranscriptWindows } from "../worker/src/contextAdapt.js";
import type { OpenRouterClient } from "../worker/src/llmClient.js";
import { generateNotesMapReduce } from "../worker/src/notes.js";
import {
  GroqQuotaTracker,
  isRateLimitError,
  parseRetryAfterMs,
} from "../worker/src/quota.js";
import { buildMarkdownExport } from "../web/src/lib/exportMarkdown.js";
import {
  DEFAULT_SCRIPT_PREFERENCE,
  SCRIPT_PREFERENCE_OPTIONS,
} from "../web/src/lib/types.js";

function makeSettings(workDir: string): WorkerSettings {
  return {
    openrouterApiKey: "test",
    openrouterModel: "test",
    openrouterFallbackModel: "",
    groqApiKey: "test",
    supabaseUrl: "https://example.supabase.co",
    supabaseServiceRoleKey: "service-role",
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

describe("Groq quota pacing helpers", () => {
  it("pauses at 95% of hourly audio cap and releases once oldest entries expire", () => {
    const tracker = new GroqQuotaTracker({ hourlyLimitSec: 1000, thresholdRatio: 0.95 });
    const t0 = 1_700_000_000_000;
    tracker.recordUsage(900, t0);

    expect(tracker.getPauseUntilMs(30, t0 + 10_000)).toBeNull();
    const pauseUntil = tracker.getPauseUntilMs(60, t0 + 10_000);
    expect(pauseUntil).not.toBeNull();
    expect(pauseUntil!).toBeGreaterThan(t0 + 60 * 60 * 1000);

    // After 1 hour + 2s, usage has rolled out of window
    expect(tracker.getPauseUntilMs(60, t0 + 60 * 60 * 1000 + 2000)).toBeNull();
  });

  it("detects 429 rate-limit errors and parses Retry-After headers", () => {
    expect(isRateLimitError({ status: 429, message: "Too Many Requests" })).toBe(true);
    expect(isRateLimitError(new Error("HTTP 429 rate_limit_exceeded"))).toBe(true);
    expect(isRateLimitError(new Error("network timeout"))).toBe(false);

    expect(parseRetryAfterMs({ headers: { "Retry-After": "12" } })).toBe(12_000);
    const now = 1_700_000_000_000;
    const futureIso = new Date(now + 45_000).toUTCString();
    const parsed = parseRetryAfterMs({ headers: { get: () => futureIso } }, now);
    expect(parsed).toBeGreaterThanOrEqual(44_000);
    expect(parsed).toBeLessThanOrEqual(46_000);
  });
});

describe("Free-tier storage cleanup", () => {
  it("deletes tmp files older than maxAgeDays and preserves recent files", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "la-cleanup-"));
    try {
      const oldFile = path.join(tmpDir, "old", "piece.wav");
      const newFile = path.join(tmpDir, "recent", "piece.wav");
      fs.mkdirSync(path.dirname(oldFile), { recursive: true });
      fs.mkdirSync(path.dirname(newFile), { recursive: true });
      fs.writeFileSync(oldFile, "old");
      fs.writeFileSync(newFile, "new");

      const now = Date.now();
      const tenDaysAgo = new Date(now - 10 * 24 * 60 * 60 * 1000);
      fs.utimesSync(oldFile, tenDaysAgo, tenDaysAgo);

      const deleted = deleteOldTmpFiles([tmpDir], 7, now);
      expect(deleted).toContain(oldFile);
      expect(fs.existsSync(oldFile)).toBe(false);
      expect(fs.existsSync(newFile)).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("removes storage bucket objects only for lectures with all jobs completed", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "la-bucket-cleanup-"));
    const removedPaths: string[] = [];
    const updatedLectures: string[] = [];

    const fakeSupabase = {
      from(table: string) {
        if (table === "jobs") {
          return {
            select: async () => ({
              data: [
                { id: "j1", lecture_id: "lec-done", status: "completed" },
                { id: "j2", lecture_id: "lec-wait", status: "waiting_quota" },
                { id: "j3", lecture_id: "lec-fail", status: "failed" },
              ],
              error: null,
            }),
          };
        }
        return {
          select: () => ({
            in: async () => ({
              data: [
                {
                  id: "lec-done",
                  storage_path: "uploads/lec-done/audio.wav",
                  media_path: null,
                  media_deleted_at: null,
                },
              ],
              error: null,
            }),
          }),
          update: () => ({
            eq: async (_col: string, id: string) => {
              updatedLectures.push(id);
              return { error: null };
            },
          }),
        };
      },
      storage: {
        from: () => ({
          remove: async (paths: string[]) => {
            removedPaths.push(...paths);
            return { error: null };
          },
        }),
      },
    };

    try {
      const summary = await cleanupCompletedMediaAndTmp(
        fakeSupabase as never,
        makeSettings(tmpDir)
      );
      expect(summary.deletedBucketFiles).toEqual(["uploads/lec-done/audio.wav"]);
      expect(removedPaths).toEqual(["uploads/lec-done/audio.wav"]);
      expect(updatedLectures).toEqual(["lec-done"]);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Urdu/English schema defaults & legacy normalization", () => {
  it("defaults CreateLectureJobInputSchema to mixed language and mixed script, and exposes Mixed/English/Urdu selector labels", () => {
    const parsed = CreateLectureJobInputSchema.parse({ input_type: "text", title: "Bio" });
    expect(parsed.language).toBe("mixed");
    expect(parsed.script_preference).toBe("mixed");
    expect(DEFAULT_SCRIPT_PREFERENCE).toBe("mixed");
    expect(SCRIPT_PREFERENCE_OPTIONS).toEqual([
      { value: "mixed", label: "Mixed (Urdu + English)" },
      { value: "english", label: "English" },
      { value: "urdu", label: "Urdu script" },
    ]);
    expect(normalizeLanguageHint("hi")).toBe("mixed");
    expect(normalizeScriptPreference("auto")).toBe("mixed");
    expect(normalizeScriptPreference("roman")).toBe("english");
    expect(normalizeScriptPreference("devanagari")).toBe("urdu");
  });

  it("ensures notes output contains no Arabic-script characters in English mode, preserves [unclear at hh:mm:ss] in english cleanup, and isolates Urdu lines in Markdown export", async () => {
    // 1. Cleanup in "english" mode translates Urdu to English and preserves [unclear at hh:mm:ss]
    const cleanupLlm = {
      completeJson: vi.fn().mockResolvedValue({
        items: [
          {
            index: 0,
            classification: "lecture_content",
            is_important_callout: false,
            possible_misstatement: false,
            reason: "lecture",
          },
          {
            index: 1,
            classification: "unclear",
            is_important_callout: false,
            possible_misstatement: false,
            reason: "garbled",
          },
        ],
        corrections: [
          {
            index: 0,
            corrected_text: "Today we study Thermodynamics.",
            confidence: 0.95,
            reason: "translated Urdu to English",
          },
          {
            index: 1,
            corrected_text: "Should not replace unclear marker.",
            confidence: 0.99,
            reason: "should be ignored",
          },
        ],
      }),
    } as unknown as OpenRouterClient;

    const cleaned = await classifyAndCorrectTranscriptWindows(
      [
        {
          index: 0,
          start_sec: 0,
          end_sec: 5,
          text: "آج ہم thermodynamics پڑھیں گے۔",
          original_text: "آج ہم thermodynamics پڑھیں گے۔",
          classification: "lecture_content",
          is_important_callout: false,
          flags: [],
          is_silence_gap: false,
          whisper_avg_logprob: -0.1,
        },
        {
          index: 1,
          start_sec: 6,
          end_sec: 10,
          text: "[unclear at 00:00:06]",
          original_text: "[unclear at 00:00:06]",
          classification: "unclear",
          is_important_callout: false,
          flags: [],
          is_silence_gap: false,
        },
      ],
      ["thermodynamics"],
      cleanupLlm,
      { scriptPreference: "english" }
    );
    expect(cleaned.allSegments[0].text).toBe("Today we study Thermodynamics.");
    expect(cleaned.allSegments[1].text).toBe("[unclear at 00:00:06]");

    // 2. Generated notes & glossary contain NO Arabic-script characters even if LLM leaks Urdu or excluded segments have Urdu
    const notesLlm = {
      completeJson: vi
        .fn()
        .mockResolvedValueOnce({
          topics_covered: ["Thermodynamics (حرارت)"],
          markdown_notes:
            "## Thermodynamics (00:00:00)\n\n- Energy is conserved (توانائی محفوظ رہتی ہے).",
        })
        .mockResolvedValueOnce({
          terms: [
            {
              term: "Entropy",
              definition: "Measure of disorder (بے ترتیبی).",
              location: "00:00:00",
            },
          ],
        }),
    } as unknown as OpenRouterClient;

    const bundle = await generateNotesMapReduce(
      [
        {
          index: 0,
          startSec: 0,
          endSec: 15,
          startLabel: "00:00:00",
          endLabel: "00:00:15",
          wordCount: 8,
          text: "[00:00:00] Today we study Thermodynamics.",
        },
      ],
      notesLlm,
      {
        lectureTitle: "Thermo Lecture",
        subject: "Physics",
        language: "mixed",
        excludedSegments: [
          {
            index: 1,
            start_sec: 20,
            end_sec: 25,
            text: "سب لوگ حاضری لگا دیں",
            original_text: "سب لوگ حاضری لگا دیں",
            classification: "administrative",
            is_important_callout: false,
            flags: [],
            is_silence_gap: false,
          },
        ],
      }
    );

    expect(ARABIC_SCRIPT_RE.test(bundle.notesMarkdown)).toBe(false);
    expect(ARABIC_SCRIPT_RE.test(JSON.stringify(bundle.glossary))).toBe(false);
    expect(bundle.excludedMarkdown).toContain("سب لوگ حاضری لگا دیں");

    // 3. Markdown export wraps any Urdu line in Unicode isolates (U+2067 ... U+2069)
    const exported = buildMarkdownExport(
      {
        id: "lec-1",
        title: "Thermo Lecture",
        subject: "Physics",
        language: "mixed",
        script_preference: "english",
        input_type: "audio",
        source_url: null,
        storage_path: null,
        local_path: null,
        raw_text: null,
        technical_terms: [],
        term_hints: [],
        reference_url: null,
        reference_text: null,
        source_kind: "audio",
        whisper_models: ["whisper-large-v3"],
        has_missing_visual_cue: false,
        notices: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      {
        id: "notes-1",
        lecture_id: "lec-1",
        notes_markdown: bundle.notesMarkdown,
        toc_markdown: "",
        excluded_markdown: bundle.excludedMarkdown,
        glossary: bundle.glossary,
        chunk_records: bundle.chunkRecords,
        verification_report: {
          grounded: true,
          grounding_score: 1,
          checked_claims_count: 1,
          flagged_items: [],
          summary: "OK",
        },
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      }
    );

    const urduLine = exported
      .split("\n")
      .find((line) => line.includes("سب لوگ حاضری لگا دیں"));
    expect(urduLine).toBeDefined();
    expect(urduLine?.startsWith("\u2067")).toBe(true);
    expect(urduLine?.endsWith("\u2069")).toBe(true);
  });
});
