import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  CreateLectureJobInputSchema,
  normalizeLanguageHint,
  normalizeScriptPreference,
} from "@lecture-assistant/shared";
import { cleanupCompletedMediaAndTmp, deleteOldTmpFiles } from "../worker/src/cleanup.js";
import type { WorkerSettings } from "../worker/src/config.js";
import {
  GroqQuotaTracker,
  isRateLimitError,
  parseRetryAfterMs,
} from "../worker/src/quota.js";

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
  it("defaults CreateLectureJobInputSchema to mixed language and mixed script", () => {
    const parsed = CreateLectureJobInputSchema.parse({ input_type: "text", title: "Bio" });
    expect(parsed.language).toBe("mixed");
    expect(parsed.script_preference).toBe("mixed");
    expect(normalizeLanguageHint("hi")).toBe("mixed");
    expect(normalizeScriptPreference("auto")).toBe("mixed");
    expect(normalizeScriptPreference("roman")).toBe("english");
    expect(normalizeScriptPreference("devanagari")).toBe("urdu");
  });
});
