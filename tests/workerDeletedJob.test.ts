import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { WorkerSettings } from "../worker/src/config.js";
import type { GroqQuotaTracker } from "../worker/src/quota.js";

const mockRunRoutedPipeline = vi.fn();

vi.mock("../worker/src/pipeline.js", () => ({
  runRoutedPipeline: (...args: unknown[]) => mockRunRoutedPipeline(...args),
}));

vi.mock("../worker/src/supabaseCheckpoint.js", () => ({
  SupabaseCheckpointStore: class {
    async exists() {
      return false;
    }
  },
}));

import { processJob, type JobRow } from "../worker/src/worker.js";

describe("Worker deleted running job handling", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    mockRunRoutedPipeline.mockReset();
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stops cleanly with a NOTICE and deletes tmp/ files when the running job row disappears", async () => {
    const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "worker-deleted-job-"));
    tempDirs.push(workDir);

    const jobId = "job-deleted-1";
    const lectureId = "lecture-deleted-1";
    const runDir = path.join(workDir, lectureId);
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(path.join(runDir, "tmp-audio.wav"), "dummy");

    let jobExists = true;
    const jobUpdates: Array<Record<string, unknown>> = [];
    const jobEvents: Array<Record<string, unknown>> = [];

    const mockSupabase = {
      from(table: string) {
        if (table === "lectures") {
          return {
            select: () => ({
              eq: () => ({
                single: async () => ({
                  data: {
                    id: lectureId,
                    title: "Deleted Job Lecture",
                    subject: "CS",
                    language: "en",
                    script_preference: "english",
                    input_type: "text",
                    source_url: null,
                    storage_path: null,
                    local_path: null,
                    raw_text: "Sample lecture text.",
                    technical_terms: [],
                    reference_url: null,
                    reference_text: null,
                  },
                  error: null,
                }),
              }),
            }),
          };
        }
        if (table === "jobs") {
          return {
            select: () => ({
              eq: () => ({
                maybeSingle: async () => ({
                  data: jobExists ? { id: jobId } : null,
                  error: null,
                }),
              }),
            }),
            update: (patch: Record<string, unknown>) => ({
              eq: async () => {
                jobUpdates.push(patch);
                return { data: null, error: null };
              },
            }),
          };
        }
        if (table === "job_events") {
          return {
            insert: async (row: Record<string, unknown>) => {
              jobEvents.push(row);
              return { data: null, error: null };
            },
          };
        }
        if (table === "transcript_segments") {
          return {
            select: () => ({
              eq: () => ({
                order: async () => ({ data: [], error: null }),
              }),
            }),
          };
        }
        throw new Error(`Unexpected table: ${table}`);
      },
    } as unknown as SupabaseClient;

    let continuedAfterDeletion = false;
    mockRunRoutedPipeline.mockImplementation(async (_input: unknown, opts: { onStepTiming?: (t: unknown) => Promise<void> }) => {
      jobExists = false;
      await opts.onStepTiming?.({
        step: "transcribe",
        status: "completed",
        durationMs: 25,
      });
      continuedAfterDeletion = true;
      return {};
    });

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const job: JobRow = {
      id: jobId,
      lecture_id: lectureId,
      status: "queued",
      current_step: "queued",
      progress_pct: 0,
      options: {},
      attempts: 0,
    };

    const settings = {
      workDir,
      supabaseBucket: "lectures",
      groqHourlyAudioSec: 3600,
      mediaRetention: "keep",
    } as unknown as WorkerSettings;

    const result = await processJob(mockSupabase, job, settings, {} as GroqQuotaTracker);

    expect(result).toBeNull();
    expect(continuedAfterDeletion).toBe(false);
    expect(fs.existsSync(runDir)).toBe(false);
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("[NOTICE]"));
    expect(jobEvents.some((e) => e.level === "notice" && String(e.message).includes("[NOTICE]"))).toBe(true);
    expect(jobUpdates.some((u) => u.status === "failed" || u.status === "completed")).toBe(false);
  });
});
