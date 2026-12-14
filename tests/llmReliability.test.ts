import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SupabaseClient } from "@supabase/supabase-js";
import type Groq from "groq-sdk";
import type OpenAI from "openai";
import { describe, expect, it, vi } from "vitest";
import {
  JobStatusSchema,
  type TranscriptSegment,
} from "@lecture-assistant/shared";
import { FileCheckpointStore } from "../worker/src/checkpoint.js";
import type { WorkerSettings } from "../worker/src/config.js";
import {
  classifyAndCorrectTranscriptWindows,
  extractLectureTermHints,
} from "../worker/src/contextAdapt.js";
import {
  CIRCUIT_BREAKER_COOLDOWN_MS,
  OpenRouterClient,
} from "../worker/src/llmClient.js";
import { runAudioPipeline } from "../worker/src/pipeline.js";
import {
  buildWhisperPrompt,
  GROQ_FALLBACK_WHISPER_MODEL,
  GROQ_PRIMARY_WHISPER_MODEL,
  transcribePieces,
  type TranscriptResult,
} from "../worker/src/transcribe.js";
import { processJob, type JobRow } from "../worker/src/worker.js";
import { getJobStatusDisplay } from "../web/src/components/JobProgressPanel.js";

function makeSettings(workDir: string, overrides?: Partial<WorkerSettings>): WorkerSettings {
  return {
    openrouterApiKey: "or-test-key",
    openrouterModel: "nvidia/nemotron-test:free",
    openrouterFallbackModel: "openrouter/fallback:free",
    groqApiKey: "groq-test-key",
    groqLlmModel: "llama-3.3-70b-versatile",
    verifyLong: false,
    supabaseUrl: "https://example.supabase.co",
    supabaseServiceRoleKey: "service-role",
    supabaseBucket: "lectures",
    llmMinIntervalMs: 0,
    llmMaxRetries: 3,
    maxSpeechPieceSec: 30,
    silenceNoiseDb: "-35dB",
    silenceMinDurationSec: 0.7,
    longGapThresholdSec: 20,
    workDir,
    mediaRetention: "keep",
    groqHourlyAudioSec: 7200,
    ...overrides,
  };
}

function createFakeSupabase() {
  const lectures = new Map<string, Record<string, unknown>>();
  const jobs = new Map<string, Record<string, unknown>>();
  const segments = new Map<string, Record<string, unknown>>();
  const notes = new Map<string, Record<string, unknown>>();
  const quizzes: Array<Record<string, unknown>> = [];
  const jobEvents: Array<Record<string, unknown>> = [];
  const checkpoints = new Map<string, unknown>();

  const client = {
    from(table: string) {
      if (table === "lectures") {
        return {
          select: () => ({
            eq: (_col: string, id: string) => ({
              single: async () => {
                const row = lectures.get(id);
                return row ? { data: row, error: null } : { data: null, error: { message: "Not found" } };
              },
            }),
          }),
          update: (patch: Record<string, unknown>) => ({
            eq: async (_col: string, id: string) => {
              const cur = lectures.get(id) ?? {};
              lectures.set(id, { ...cur, ...patch });
              return { error: null };
            },
          }),
        };
      }
      if (table === "jobs") {
        return {
          update: (patch: Record<string, unknown>) => ({
            eq: async (_col: string, id: string) => {
              const cur = jobs.get(id) ?? {};
              jobs.set(id, { ...cur, ...patch });
              return { error: null };
            },
          }),
        };
      }
      if (table === "transcript_segments") {
        return {
          select: () => ({
            eq: (_col: string, lectureId: string) => ({
              order: async () => {
                const rows = [...segments.values()]
                  .filter((r) => r.lecture_id === lectureId)
                  .sort((a, b) => Number(a.segment_index) - Number(b.segment_index));
                return { data: rows, error: null };
              },
            }),
          }),
          upsert: async (batch: Array<Record<string, unknown>>) => {
            for (const row of batch) {
              segments.set(`${row.lecture_id}:${row.segment_index}`, row);
            }
            return { error: null };
          },
          delete: () => ({
            eq: (_col: string, lectureId: string) => ({
              gte: async (_col2: string, minIdx: number) => {
                for (const [k, v] of segments.entries()) {
                  if (v.lecture_id === lectureId && Number(v.segment_index) >= minIdx) {
                    segments.delete(k);
                  }
                }
                return { error: null };
              },
            }),
          }),
        };
      }
      if (table === "notes") {
        return {
          select: () => ({
            eq: (_col: string, lectureId: string) => ({
              maybeSingle: async () => ({ data: notes.get(lectureId) ?? null, error: null }),
            }),
          }),
          upsert: async (row: Record<string, unknown>) => {
            notes.set(String(row.lecture_id), row);
            return { error: null };
          },
        };
      }
      if (table === "quizzes") {
        return {
          select: () => ({
            eq: (_col: string, lectureId: string) => ({
              order: () => ({
                limit: async () => ({
                  data: quizzes.filter((q) => q.lecture_id === lectureId),
                  error: null,
                }),
              }),
            }),
          }),
          insert: async (row: Record<string, unknown>) => {
            quizzes.push(row);
            return { error: null };
          },
        };
      }
      if (table === "job_events") {
        return {
          insert: async (row: Record<string, unknown>) => {
            jobEvents.push(row);
            return { error: null };
          },
        };
      }
      if (table === "lecture_checkpoints") {
        return {
          upsert: async (row: { lecture_id: string; ckpt_key: string; payload: unknown }) => {
            checkpoints.set(`${row.lecture_id}:${row.ckpt_key}`, row.payload);
            return { error: null };
          },
          select: () => {
            let lectureId = "";
            let ckptKey = "";
            const builder = {
              eq(col: string, val: string) {
                if (col === "lecture_id") lectureId = val;
                if (col === "ckpt_key") ckptKey = val;
                return builder;
              },
              maybeSingle: async () => {
                const key = `${lectureId}:${ckptKey}`;
                if (!checkpoints.has(key)) return { data: null, error: null };
                return { data: { ckpt_key: ckptKey, payload: checkpoints.get(key) }, error: null };
              },
            };
            return builder;
          },
        };
      }
      throw new Error(`Unexpected table: ${table}`);
    },
  };

  return {
    client: client as unknown as SupabaseClient,
    lectures,
    jobs,
    segments,
    notes,
    quizzes,
    jobEvents,
    checkpoints,
  };
}

describe("LLM reliability, fallback, retry cap, and circuit breaker", () => {
  it("(a) treats empty/whitespace content as failure, never uses reasoning, switches model on finish_reason='length' without retrying same model, and falls back from Groq to OpenRouter", async () => {
    const groqCreate = vi.fn().mockResolvedValue({
      choices: [
        {
          finish_reason: "stop",
          message: {
            content: "   \n  ",
            reasoning: "Internal chain-of-thought that must NOT be returned.",
          },
        },
      ],
    });
    const orCreate = vi.fn().mockResolvedValue({
      choices: [{ finish_reason: "stop", message: { content: "OpenRouter fallback answer" } }],
    });

    const client = new OpenRouterClient({
      apiKey: "or-key",
      primaryModel: "nvidia/nemotron-free",
      fallbackModel: "openrouter/backup",
      groqApiKey: "groq-key",
      groqModel: "openai/gpt-oss-120b",
      groqFallbackModel: "",
      minIntervalMs: 0,
      maxRetries: 3,
      sleepFn: async () => {},
      openrouterClient: { chat: { completions: { create: orCreate } } } as unknown as OpenAI,
      groqClient: { chat: { completions: { create: groqCreate } } } as unknown as Groq,
    });

    const answer = await client.complete([{ role: "user", content: "Explain matter" }]);
    expect(answer).toBe("OpenRouter fallback answer");
    expect(groqCreate).toHaveBeenCalledTimes(3);
    expect(orCreate).toHaveBeenCalledTimes(1);
    expect(client.events.at(-1)?.provider).toBe("openrouter");

    // Verify finish_reason="length" with empty content does NOT retry the same model; switches to next model immediately
    const lengthGroqCreate = vi.fn().mockResolvedValueOnce({
      choices: [
        {
          finish_reason: "length",
          message: { content: "", reasoning: "Spent all tokens thinking" },
        },
      ],
    });
    const nextOrCreate = vi.fn().mockResolvedValueOnce({
      choices: [{ finish_reason: "stop", message: { content: "Recovered on next model" } }],
    });

    const lengthClient = new OpenRouterClient({
      apiKey: "or-key",
      primaryModel: "nvidia/nemotron-free",
      groqApiKey: "groq-key",
      groqModel: "openai/gpt-oss-120b",
      groqFallbackModel: "",
      minIntervalMs: 0,
      maxRetries: 3,
      sleepFn: async () => {},
      groqClient: { chat: { completions: { create: lengthGroqCreate } } } as unknown as Groq,
      openrouterClient: { chat: { completions: { create: nextOrCreate } } } as unknown as OpenAI,
    });

    const switchedRes = await lengthClient.complete([{ role: "user", content: "Summarize" }]);
    expect(switchedRes).toBe("Recovered on next model");
    expect(lengthGroqCreate).toHaveBeenCalledTimes(1);
    expect(nextOrCreate).toHaveBeenCalledTimes(1);
  });

  it("(b) opens circuit breaker after 3 failures and recovers after 10 minutes", async () => {
    let now = 1_700_000_000_000;
    const groqCreate = vi
      .fn()
      .mockResolvedValueOnce({ choices: [{ finish_reason: "stop", message: { content: "" } }] })
      .mockResolvedValueOnce({ choices: [{ finish_reason: "stop", message: { content: "" } }] })
      .mockResolvedValueOnce({ choices: [{ finish_reason: "stop", message: { content: "" } }] })
      .mockResolvedValueOnce({
        choices: [{ finish_reason: "stop", message: { content: "Recovered primary" } }],
      });

    const orCreate = vi.fn().mockResolvedValue({
      choices: [{ finish_reason: "stop", message: { content: "OpenRouter healthy response" } }],
    });

    const client = new OpenRouterClient({
      apiKey: "or-key",
      primaryModel: "nvidia/nemotron-free",
      groqApiKey: "groq-key",
      groqModel: "openai/gpt-oss-120b",
      groqFallbackModel: "",
      minIntervalMs: 0,
      maxRetries: 3,
      nowFn: () => now,
      sleepFn: async () => {},
      openrouterClient: { chat: { completions: { create: orCreate } } } as unknown as OpenAI,
      groqClient: { chat: { completions: { create: groqCreate } } } as unknown as Groq,
    });

    // Call 1: Groq fails 3 times -> circuit opens, switches to OpenRouter
    const r1 = await client.complete([{ role: "user", content: "Q1" }]);
    expect(r1).toBe("OpenRouter healthy response");
    expect(groqCreate).toHaveBeenCalledTimes(3);
    expect(client.getHealthSummary().find((m) => m.provider === "groq")?.healthy).toBe(false);

    // Call 2 (within 10 minutes): Groq must NOT be called at all
    now += 5 * 60 * 1000;
    const r2 = await client.complete([{ role: "user", content: "Q2" }]);
    expect(r2).toBe("OpenRouter healthy response");
    expect(groqCreate).toHaveBeenCalledTimes(3);
    expect(orCreate).toHaveBeenCalledTimes(2);

    // Call 3 (after 10 minutes): circuit recovers and tries Groq again
    now += CIRCUIT_BREAKER_COOLDOWN_MS + 1;
    const r3 = await client.complete([{ role: "user", content: "Q3" }]);
    expect(r3).toBe("Recovered primary");
    expect(groqCreate).toHaveBeenCalledTimes(4);
    expect(client.getHealthSummary().find((m) => m.provider === "groq")?.healthy).toBe(true);
  });

  it("(c) caps retries at 3 per call with (1s, 3s, 8s) backoff and waits on Groq 429 without failing", async () => {
    const sleeps: number[] = [];
    const orCreate = vi.fn().mockResolvedValue({
      choices: [{ finish_reason: "stop", message: { content: "" } }],
    });

    const client = new OpenRouterClient({
      apiKey: "or-key",
      primaryModel: "nvidia/nemotron-free",
      minIntervalMs: 0,
      maxRetries: 10, // Attempt to exceed cap
      sleepFn: async (ms) => {
        sleeps.push(ms);
      },
      openrouterClient: { chat: { completions: { create: orCreate } } } as unknown as OpenAI,
    });

    await expect(client.complete([{ role: "user", content: "Fail" }])).rejects.toThrow();
    expect(orCreate).toHaveBeenCalledTimes(3);
    expect(sleeps).toEqual([1000, 3000]);

    // Groq 429 waits retry-after and succeeds without failing
    const groqSleeps: number[] = [];
    const groqCreate = vi
      .fn()
      .mockRejectedValueOnce({ status: 429, headers: { "retry-after": "2" }, message: "429" })
      .mockResolvedValueOnce({
        choices: [{ finish_reason: "stop", message: { content: "Groq after 429" } }],
      });

    const groqOnlyClient = new OpenRouterClient({
      apiKey: "",
      primaryModel: "",
      groqApiKey: "groq-key",
      groqModel: "openai/gpt-oss-120b",
      groqFallbackModel: "",
      minIntervalMs: 0,
      sleepFn: async (ms) => {
        groqSleeps.push(ms);
      },
      groqClient: { chat: { completions: { create: groqCreate } } } as unknown as Groq,
    });

    const res = await groqOnlyClient.complete([{ role: "user", content: "Hi" }]);
    expect(res).toBe("Groq after 429");
    expect(groqSleeps).toEqual([2000]);
    expect((groqCreate.mock.calls[0][0] as { reasoning_effort?: string }).reasoning_effort).toBe(
      "low"
    );
  });

  it("uses secondary openai/gpt-oss-20b on 120b 429 and skips Groq on 404 model_not_found", async () => {
    // 1. Secondary openai/gpt-oss-20b used when 120b hits 429
    const groqCreate = vi
      .fn()
      .mockRejectedValueOnce({ status: 429, headers: { "retry-after": "5" }, message: "429" })
      .mockResolvedValueOnce({
        choices: [{ finish_reason: "stop", message: { content: "Answer from 20b" } }],
      });

    const client = new OpenRouterClient({
      apiKey: "",
      primaryModel: "",
      groqApiKey: "groq-key",
      minIntervalMs: 0,
      sleepFn: async () => {},
      groqClient: { chat: { completions: { create: groqCreate } } } as unknown as Groq,
    });

    const res = await client.complete([{ role: "user", content: "Hello" }]);
    expect(res).toBe("Answer from 20b");
    expect((groqCreate.mock.calls[0][0] as { model: string }).model).toBe("openai/gpt-oss-120b");
    expect((groqCreate.mock.calls[1][0] as { model: string }).model).toBe("openai/gpt-oss-20b");

    // 2. 404 model_not_found during health check logs exact message once, lists model IDs, and skips Groq
    const notices: string[] = [];
    const orCreate = vi.fn().mockResolvedValue({
      choices: [{ finish_reason: "stop", message: { content: "OpenRouter OK" } }],
    });
    const groq404Create = vi.fn().mockRejectedValue({
      status: 404,
      code: "model_not_found",
      message: "404 model_not_found: openai/gpt-oss-120b does not exist",
    });
    const groqModelsList = vi.fn().mockResolvedValue({
      data: [{ id: "llama-3.3-70b-versatile" }, { id: "whisper-large-v3" }],
    });

    const client404 = new OpenRouterClient({
      apiKey: "or-key",
      primaryModel: "openrouter/model",
      groqApiKey: "groq-key",
      minIntervalMs: 0,
      sleepFn: async () => {},
      onNotice: (m) => notices.push(m),
      openrouterClient: { chat: { completions: { create: orCreate } } } as unknown as OpenAI,
      groqClient: {
        chat: { completions: { create: groq404Create } },
        models: { list: groqModelsList },
      } as unknown as Groq,
    });

    const picked = await client404.checkHealthAndSelectPrimary();
    expect(picked?.key).toBe("openrouter:openrouter/model");
    expect(groqModelsList).toHaveBeenCalledTimes(1);
    expect(groq404Create).toHaveBeenCalledTimes(1);
    expect(notices.some((n) => n.includes("404 model_not_found"))).toBe(true);
    expect(notices.some((n) => n.includes("llama-3.3-70b-versatile, whisper-large-v3"))).toBe(true);
    expect(notices.join("\n")).not.toContain("groq-key");
    expect(
      client404
        .getHealthSummary()
        .filter((m) => m.provider === "groq")
        .every((m) => !m.healthy)
    ).toBe(true);
  });

  it("health check picks first healthy model at job start", async () => {
    const groqCreate = vi.fn().mockResolvedValue({
      choices: [{ finish_reason: "stop", message: { content: "" } }],
    });
    const orCreate = vi.fn().mockResolvedValue({
      choices: [{ finish_reason: "stop", message: { content: "OK" } }],
    });

    const client = new OpenRouterClient({
      apiKey: "or-key",
      primaryModel: "nvidia/nemotron-free",
      groqApiKey: "groq-key",
      groqModel: "openai/gpt-oss-120b",
      groqFallbackModel: "",
      minIntervalMs: 0,
      sleepFn: async () => {},
      openrouterClient: { chat: { completions: { create: orCreate } } } as unknown as OpenAI,
      groqClient: { chat: { completions: { create: groqCreate } } } as unknown as Groq,
    });

    const selected = await client.checkHealthAndSelectPrimary();
    expect(selected?.key).toBe("openrouter:nvidia/nemotron-free");
    expect(client.getSelectedPrimaryKey()).toBe("openrouter:nvidia/nemotron-free");
  });
});

describe("Merged classify/correct, >60m verification skip, and partial job retry", () => {
  it("merges classification & correction into one call per ~2000-word window and skips correction on high Whisper confidence", async () => {
    const segments: TranscriptSegment[] = [
      {
        index: 0,
        start_sec: 0,
        end_sec: 4,
        text: "Today we study thermodynamics.",
        original_text: "Today we study thermodynamics.",
        classification: "lecture_content",
        is_important_callout: false,
        flags: [],
        is_silence_gap: false,
        whisper_avg_logprob: -0.1,
        whisper_no_speech_prob: 0.02,
      },
      {
        index: 1,
        start_sec: 5,
        end_sec: 9,
        text: "Water undergoes contraindication when cooled.",
        original_text: "Water undergoes contraindication when cooled.",
        classification: "lecture_content",
        is_important_callout: false,
        flags: [],
        is_silence_gap: false,
        whisper_avg_logprob: -0.75,
      },
      {
        index: 2,
        start_sec: 10,
        end_sec: 40,
        text: "[No speech 00:00:10-00:00:40]",
        original_text: "[No speech 00:00:10-00:00:40]",
        classification: "lecture_content",
        is_important_callout: false,
        flags: ["silence_gap"],
        is_silence_gap: true,
      },
    ];

    const completeJson = vi.fn().mockResolvedValue({
      items: [
        {
          index: 0,
          classification: "lecture_content",
          is_important_callout: false,
          possible_misstatement: false,
          reason: "core content",
        },
        {
          index: 1,
          classification: "lecture_content",
          is_important_callout: true,
          possible_misstatement: false,
          reason: "core content",
        },
      ],
      corrections: [
        // Even if LLM emits a correction for high-confidence segment 0, it must be skipped!
        {
          index: 0,
          corrected_text: "Should NOT overwrite high-confidence Whisper segment.",
          confidence: 0.99,
          reason: "test",
        },
        {
          index: 1,
          corrected_text: "Water undergoes condensation when cooled.",
          confidence: 0.94,
          reason: "matches lecture domain",
        },
      ],
    });

    const fakeLlm = { completeJson } as unknown as OpenRouterClient;
    const res = await classifyAndCorrectTranscriptWindows(segments, ["condensation"], fakeLlm);

    expect(completeJson).toHaveBeenCalledTimes(1);
    // High-confidence segment 0 was NOT corrected
    expect(res.allSegments[0].text).toBe("Today we study thermodynamics.");
    // Low-confidence segment 1 WAS corrected
    expect(res.allSegments[1].text).toBe("Water undergoes condensation when cooled.");
    expect(res.allSegments[1].flags).toContain("context_corrected");
    // Silence gap untouched
    expect(res.allSegments[2].text).toBe("[No speech 00:00:10-00:00:40]");
  });

  it("skips verification by default for lectures > 60 minutes unless VERIFY_LONG=true", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "la-long-verify-"));
    try {
      const ckpt = new FileCheckpointStore(tmpDir);
      const longTranscript: TranscriptResult = {
        segments: [
          {
            index: 0,
            start_sec: 0,
            end_sec: 3700,
            text: "Long lecture content about quantum mechanics and states of matter.",
            original_text: "Long lecture content about quantum mechanics and states of matter.",
            classification: "lecture_content",
            is_important_callout: false,
            flags: [],
            is_silence_gap: false,
          },
        ],
        fullText: "[00:00:00] Long lecture content about quantum mechanics and states of matter.",
        scriptStats: { urduChars: 0, latinChars: 55, detectedMode: "english", normalizedMode: "mixed" },
        modelsUsed: ["whisper-large-v3"],
        fallbackUsed: false,
        warnings: [],
        hasMissingVisualCue: false,
      };
      await ckpt.saveJson("term_hints.json", ["quantum mechanics"]);
      await ckpt.saveJson("transcript.json", longTranscript);
      await ckpt.saveJson("classified_segments.json", {
        includedSegments: longTranscript.segments,
        excludedSegments: [],
        allSegments: longTranscript.segments,
      });

      const complete = vi
        .fn()
        .mockResolvedValueOnce("## Quantum (00:00:00)\n\n- Detailed study note content.");
      const completeJson = vi
        .fn()
        .mockResolvedValueOnce({
          terms: [{ term: "Quantum", definition: "Discrete energy.", location: "00:00:00" }],
        })
        .mockResolvedValueOnce({
          questions: [
            {
              id: 1,
              question_type: "recall",
              prompt: "What is discussed?",
              answer: "Quantum mechanics",
              explanation: "Mentioned at 00:00:00.",
              difficulty: "easy",
              source_section: "## Quantum (00:00:00)",
              source_timestamp: "00:00:00",
            },
          ],
        })
        .mockResolvedValueOnce({
          title: "Quiz",
          difficulty_filter: "mixed",
          questions: [
            {
              id: 1,
              question_type: "recall",
              format: "true_false",
              prompt: "Quantum mechanics was discussed.",
              correct_answer: "True",
              explanation: "Explicitly stated.",
              difficulty: "easy",
              source_section: "## Quantum (00:00:00)",
              source_timestamp: "00:00:00",
            },
          ],
        });

      const fakeLlm = {
        complete,
        completeJson,
        getHealthSummary: () => [],
      } as unknown as OpenRouterClient;

      const out = await runAudioPipeline("", {
        settings: makeSettings(tmpDir, { verifyLong: false }),
        options: { runId: "long-test", title: "Long Lecture", numQuestions: 4 },
        checkpoint: ckpt,
        llm: fakeLlm,
      });

      expect(out.verification?.status).toBe("skipped");
      expect(out.verification?.summary).toContain("60 minutes");
      // 1 chunk complete + 3 completeJson (glossary + practice + quiz), 0 verification calls
      expect(complete).toHaveBeenCalledTimes(1);
      expect(completeJson).toHaveBeenCalledTimes(3);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("(d) partial job saves transcript, records failed step, and retries ONLY the failed step and later steps", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "la-partial-"));
    try {
      const db = createFakeSupabase();
      const lectureId = "lec-partial-1";
      const jobId = "job-partial-1";

      const wavPath = path.join(tmpDir, "audio.wav");
      fs.writeFileSync(wavPath, "RIFF\x00\x00\x00\x00WAVEfmt ");

      db.lectures.set(lectureId, {
        id: lectureId,
        title: "Partial Retry Lecture",
        subject: "Physics",
        language: "mixed",
        script_preference: "mixed",
        input_type: "local_path",
        source_url: null,
        storage_path: null,
        local_path: wavPath,
        raw_text: null,
        technical_terms: ["entropy"],
        reference_url: null,
        reference_text: null,
      });

      const jobRow: JobRow = {
        id: jobId,
        lecture_id: lectureId,
        status: "queued",
        current_step: "queued",
        progress_pct: 0,
        options: { num_questions: 3, difficulty: "mixed" },
        checkpoint_state: {},
        attempts: 0,
      };
      db.jobs.set(jobId, jobRow as unknown as Record<string, unknown>);

      // Pre-seed transcript.json in Supabase checkpoints (simulating Whisper already completed)
      const savedTranscript: TranscriptResult = {
        segments: [
          {
            index: 0,
            start_sec: 0,
            end_sec: 12,
            text: "Entropy measures disorder in a thermodynamic system.",
            original_text: "Entropy measures disorder in a thermodynamic system.",
            classification: "lecture_content",
            is_important_callout: false,
            flags: [],
            is_silence_gap: false,
            whisper_model: "whisper-large-v3",
          },
        ],
        fullText: "[00:00:00] Entropy measures disorder in a thermodynamic system.",
        scriptStats: { urduChars: 0, latinChars: 45, detectedMode: "english", normalizedMode: "mixed" },
        modelsUsed: ["whisper-large-v3"],
        fallbackUsed: false,
        warnings: [],
        hasMissingVisualCue: false,
      };
      db.checkpoints.set(`${lectureId}:term_hints.json`, ["entropy"]);
      db.checkpoints.set(`${lectureId}:transcript.json`, savedTranscript);
      db.checkpoints.set(`${lectureId}:classified_segments.json`, {
        includedSegments: savedTranscript.segments,
        excludedSegments: [],
        allSegments: savedTranscript.segments,
      });
      db.checkpoints.set(`${lectureId}:chunks.json`, [
        {
          index: 0,
          startSec: 0,
          endSec: 12,
          startLabel: "00:00:00",
          endLabel: "00:00:12",
          wordCount: 8,
          text: "[00:00:00] Entropy measures disorder in a thermodynamic system.",
        },
      ]);

      // Run 1: notes & glossary succeed, practice questions / quiz fails -> partial at "quiz"
      const run1Llm = {
        complete: vi
          .fn()
          .mockResolvedValueOnce("## Entropy (00:00:00)\n\n- Entropy measures disorder in a system."),
        completeJson: vi
          .fn()
          .mockResolvedValueOnce({
            terms: [{ term: "Entropy", definition: "Measure of disorder.", location: "00:00:00" }],
          })
          .mockRejectedValueOnce(new Error("Simulated LLM failure during quiz")),
        getHealthSummary: () => [
          {
            key: "openrouter:nvidia/nemotron-test:free",
            provider: "openrouter",
            model: "nvidia/nemotron-test:free",
            healthy: false,
            consecutiveFailures: 3,
            unhealthyUntil: new Date().toISOString(),
            totalSuccesses: 2,
            totalFailures: 3,
          },
        ],
      } as unknown as OpenRouterClient;

      const out1 = await processJob(db.client, jobRow, makeSettings(tmpDir), undefined, {
        llm: run1Llm,
      });

      expect(out1.partial).toBe(true);
      expect(out1.failedStep).toBe("quiz");
      expect(db.jobs.get(jobId)?.status).toBe("partial");
      expect((db.jobs.get(jobId)?.checkpoint_state as { failed_step?: string })?.failed_step).toBe(
        "quiz"
      );
      // Transcript & notes were preserved!
      expect(db.segments.size).toBe(1);
      expect(db.notes.get(lectureId)?.notes_markdown).toContain("Entropy measures disorder");
      // Timing & llm_health events logged
      expect(db.jobEvents.some((e) => e.step === "llm_health")).toBe(true);
      expect(db.jobEvents.some((e) => String(e.step).startsWith("timing:"))).toBe(true);

      // Run 2: "Retry notes" clicks -> status back to queued, checkpoint_state kept
      const retryJob: JobRow = {
        ...jobRow,
        status: "queued",
        current_step: "retry:quiz",
        checkpoint_state: { failed_step: "quiz" },
        attempts: 1,
      };
      const run2Llm = {
        completeJson: vi
          .fn()
          // 1st call MUST be practice questions (NOT notes!), 2nd call quiz, 3rd/4th/5th verify
          .mockResolvedValueOnce({
            questions: [
              {
                id: 1,
                question_type: "recall",
                prompt: "What does entropy measure?",
                answer: "Disorder in a thermodynamic system",
                explanation: "Defined at 00:00:00.",
                difficulty: "easy",
                source_section: "## Entropy (00:00:00)",
                source_timestamp: "00:00:00",
              },
            ],
          })
          .mockResolvedValueOnce({
            title: "Entropy Quiz",
            difficulty_filter: "mixed",
            questions: [
              {
                id: 1,
                question_type: "recall",
                format: "true_false",
                prompt: "Entropy measures disorder.",
                correct_answer: "True",
                explanation: "Stated in notes.",
                difficulty: "easy",
                source_section: "## Entropy (00:00:00)",
                source_timestamp: "00:00:00",
              },
            ],
          })
          .mockResolvedValue({
            grounded: true,
            grounding_score: 1.0,
            checked_claims_count: 1,
            flagged_items: [],
            summary: "Grounded.",
          }),
        getHealthSummary: () => [],
      } as unknown as OpenRouterClient;

      const out2 = await processJob(db.client, retryJob, makeSettings(tmpDir), undefined, {
        llm: run2Llm,
      });

      expect(out2.partial).toBe(false);
      expect(db.jobs.get(jobId)?.status).toBe("completed");
      expect(db.quizzes).toHaveLength(1);
      // Verify notes LLM was NOT re-called (only practice + quiz + 3 verify batches = 5 calls)
      expect((run2Llm.completeJson as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(5);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("supports partial status in shared Zod schema and renders partial + unknown status safely in UI helper", () => {
    expect(JobStatusSchema.parse("partial")).toBe("partial");

    const partialUi = getJobStatusDisplay({
      id: "j1",
      lecture_id: "l1",
      status: "partial",
      current_step: "partial:notes",
      progress_pct: 50,
      options: null,
      checkpoint_state: { failed_step: "notes" },
      error_message: "Empty LLM response",
      attempts: 1,
      started_at: null,
      completed_at: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    expect(partialUi.kind).toBe("partial");
    expect(partialUi.title).toContain("notes failed");

    const unknownUi = getJobStatusDisplay({
      id: "j2",
      lecture_id: "l2",
      status: "future_custom_status",
      current_step: "custom_step",
      progress_pct: 20,
      options: null,
      error_message: null,
      attempts: 1,
      started_at: null,
      completed_at: null,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    expect(unknownUi.kind).toBe("processing");
  });

  it("Whisper prompt is always <= 800 chars with whole terms, Pass 1 caps at 80, and invalid_prompt retries shorter without turbo fallback", async () => {
    const terms195 = Array.from({ length: 195 }, (_, i) => `ThermodynamicTermNumber${i + 1}`);
    const prompt = buildWhisperPrompt(terms195, "mixed", "mixed");
    expect(prompt).toBeDefined();
    expect(prompt!.length).toBeLessThanOrEqual(800);
    // Whole terms only: every term after "Key technical terms: " must be an exact member of terms195
    const termsPart = prompt!.split("Key technical terms: ")[1].replace(/\.$/, "");
    const includedTerms = termsPart.split(", ");
    expect(includedTerms.length).toBeLessThanOrEqual(60);
    for (const t of includedTerms) {
      expect(terms195).toContain(t);
    }

    // Pass 1 caps extracted terms at 80
    const pass1Llm = {
      completeJson: vi.fn().mockResolvedValue({
        technical_terms: Array.from({ length: 100 }, (_, i) => `Tech${i}`),
        names: Array.from({ length: 20 }, (_, i) => `Name${i}`),
        abbreviations: [],
        formulas: [],
      }),
    } as unknown as OpenRouterClient;
    const pass1Hints = await extractLectureTermHints({
      title: "Thermo",
      subject: "Physics",
      llm: pass1Llm,
    });
    expect(pass1Hints.length).toBeLessThanOrEqual(80);

    // invalid_prompt triggers 400-char retry then no-prompt retry on primary, NEVER turbo fallback
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "la-invalid-prompt-"));
    try {
      const dummyWav = path.join(tmpDir, "piece0.wav");
      fs.writeFileSync(dummyWav, "RIFF");
      const notices: string[] = [];
      const seenPrompts: Array<string | undefined> = [];
      const seenModels: string[] = [];

      const transcribeCreate = vi
        .fn()
        .mockImplementation(
          async (req: {
            file?: { on?: (ev: string, fn: () => void) => void; destroy?: () => void };
            model: string;
            prompt?: string;
          }) => {
            req.file?.on?.("error", () => {});
            req.file?.destroy?.();
            seenModels.push(req.model);
            seenPrompts.push(req.prompt);
          if (req.prompt && req.prompt.length > 0) {
            throw { status: 400, code: "invalid_prompt", message: "400 invalid_prompt" };
          }
          return {
            text: "Valid transcription after prompt stripped.",
            segments: [{ start: 0, end: 3, text: "Valid transcription after prompt stripped." }],
          };
        });

      const fakeGroq = {
        audio: { transcriptions: { create: transcribeCreate } },
      } as unknown as Groq;

      const result = await transcribePieces(
        [{ index: 0, path: dummyWav, startSec: 0, endSec: 5 }],
        [],
        makeSettings(tmpDir),
        {
          customVocabulary: terms195,
          groqClient: fakeGroq,
          onNotice: (m) => notices.push(m),
          sleepFn: async () => {},
        }
      );

      expect(result.segments).toHaveLength(1);
      expect(result.fallbackUsed).toBe(false);
      expect(seenModels.every((m) => m === GROQ_PRIMARY_WHISPER_MODEL)).toBe(true);
      expect(seenModels).not.toContain(GROQ_FALLBACK_WHISPER_MODEL);
      expect(seenPrompts).toHaveLength(3);
      expect(seenPrompts[0]!.length).toBeLessThanOrEqual(800);
      expect(seenPrompts[1]!.length).toBeLessThanOrEqual(400);
      expect(seenPrompts[2]).toBeUndefined();
      expect(notices.some((n) => n.includes("invalid_prompt"))).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
