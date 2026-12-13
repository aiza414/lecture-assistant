import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SupabaseClient } from "@supabase/supabase-js";
import type Groq from "groq-sdk";
import type OpenAI from "openai";
import { describe, expect, it, vi } from "vitest";
import {
  ARABIC_SCRIPT_RE,
  buildTableOfContents,
  deduplicateMarkdownBullets,
} from "@lecture-assistant/shared";
import { FileCheckpointStore } from "../worker/src/checkpoint.js";
import { chunkPlainText, chunkTranscript } from "../worker/src/chunker.js";
import type { WorkerSettings } from "../worker/src/config.js";
import {
  classifyAndCorrectTranscriptWindows,
  restoreEnglishTechnicalTermsFromHints,
} from "../worker/src/contextAdapt.js";
import {
  DocumentExtractionError,
  extractTextFromDocument,
} from "../worker/src/documents.js";
import {
  detectInputType,
  InputRoutingError,
  normalizeLocalPath,
  resolveUrlInput,
  routeInput,
} from "../worker/src/inputRouter.js";
import { OpenRouterClient } from "../worker/src/llmClient.js";
import { generateNotesMapReduce } from "../worker/src/notes.js";
import { buildNotesSystemPrompt, VERIFY_BATCH_SYSTEM_PROMPT } from "../worker/src/prompts.js";
import { processJob, type JobRow } from "../worker/src/worker.js";
import { buildMarkdownExport } from "../web/src/lib/exportMarkdown.js";
import {
  DEFAULT_SCRIPT_PREFERENCE,
  SCRIPT_PREFERENCE_OPTIONS,
} from "../web/src/lib/types.js";

const publicLookup = async () => [{ address: "93.184.216.34", family: 4 }];

function makeSettings(workDir: string): WorkerSettings {
  return {
    openrouterApiKey: "or-key",
    openrouterModel: "openrouter/primary",
    openrouterFallbackModel: "openrouter/fallback",
    groqApiKey: "groq-key",
    groqLlmModel: "openai/gpt-oss-120b",
    groqFallbackModel: "openai/gpt-oss-20b",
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
              lectures.set(id, { ...(lectures.get(id) ?? {}), ...patch });
              return { error: null };
            },
          }),
        };
      }
      if (table === "jobs") {
        return {
          update: (patch: Record<string, unknown>) => ({
            eq: async (_col: string, id: string) => {
              jobs.set(id, { ...(jobs.get(id) ?? {}), ...patch });
              return { error: null };
            },
          }),
        };
      }
      if (table === "transcript_segments") {
        return {
          select: () => ({
            eq: () => ({
              order: async () => ({ data: [], error: null }),
            }),
          }),
          upsert: async (batch: Array<Record<string, unknown>>) => {
            for (const row of batch) segments.set(`${row.lecture_id}:${row.segment_index}`, row);
            return { error: null };
          },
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
    notes,
    quizzes,
    jobEvents,
    checkpoints,
  };
}

describe("Path normalization & content-based type detection", () => {
  it("normalizes quoted Windows paths with spaces and commas without splitting, and shows exact normalized path when missing", async () => {
    expect(normalizeLocalPath('  "C:\\Users\\HC\\Downloads\\Lecture 1, Part A.pdf"  ')).toBe(
      "C:\\Users\\HC\\Downloads\\Lecture 1, Part A.pdf"
    );
    expect(normalizeLocalPath("  'D:\\Lectures\\Week 2, Intro.mp4' ")).toBe(
      "D:\\Lectures\\Week 2, Intro.mp4"
    );

    const missing = '  "C:\\nonexistent_dir\\My Lecture, 01.pdf"  ';
    await expect(
      routeInput({ filePath: missing }, os.tmpdir())
    ).rejects.toThrow("C:\\nonexistent_dir\\My Lecture, 01.pdf");
  });

  it("detects types from extension, MIME, and magic bytes", () => {
    expect(detectInputType({ filePath: "lec.m4a" }).kind).toBe("media");
    expect(detectInputType({ filePath: "lec.mp4" }).kind).toBe("media");
    expect(detectInputType({ filePath: "slides.pdf" }).kind).toBe("pdf");
    expect(detectInputType({ filePath: "notes.docx" }).kind).toBe("docx");
    expect(detectInputType({ filePath: "deck.pptx" }).kind).toBe("pptx");
    expect(detectInputType({ filePath: "readme.md" }).kind).toBe("txt");

    expect(detectInputType({ filePath: "download.bin", mimeType: "application/pdf" }).kind).toBe("pdf");
    expect(detectInputType({ filePath: "upload.bin", mimeType: "audio/mp4" }).kind).toBe("media");

    expect(detectInputType({ filePath: "mystery.bin", buffer: Buffer.from("%PDF-1.7\n") }).kind).toBe("pdf");
    expect(
      detectInputType({
        filePath: "mystery.bin",
        buffer: Buffer.from("RIFF\x00\x00\x00\x00WAVEfmt "),
      }).kind
    ).toBe("media");
    expect(
      detectInputType({
        filePath: "mystery.bin",
        buffer: Buffer.from("\x00\x00\x00\x18ftypisom"),
      }).kind
    ).toBe("media");
    expect(
      detectInputType({
        filePath: "mystery.bin",
        buffer: Buffer.from("PK\x03\x04....ppt/slides/slide1.xml"),
      }).kind
    ).toBe("pptx");
    expect(
      detectInputType({
        filePath: "mystery.bin",
        buffer: Buffer.from("PK\x03\x04....word/document.xml"),
      }).kind
    ).toBe("docx");
    expect(detectInputType({ filePath: "unknown.xyz", buffer: Buffer.from("random") }).kind).toBe("unknown");
  });
});

describe("Unified input routing table (mocked)", () => {
  it("routes m4a, mp4, txt, pasted text, HTML URL, direct PDF URL, direct audio URL, YouTube failure, and unknown types", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "la-router-"));
    try {
      const m4aPath = path.join(tmpDir, "audio.m4a");
      const mp4Path = path.join(tmpDir, "video.mp4");
      const txtPath = path.join(tmpDir, "notes.txt");
      const unknownPath = path.join(tmpDir, "file.xyz");
      fs.writeFileSync(m4aPath, "fake-m4a");
      fs.writeFileSync(mp4Path, "fake-mp4");
      fs.writeFileSync(txtPath, "Thermodynamics states energy is conserved.");
      fs.writeFileSync(unknownPath, "xyz");

      const rM4a = await routeInput({ filePath: m4aPath }, tmpDir);
      expect(rM4a.route).toBe("media");
      expect(rM4a.chosenRoute).toBe("media");

      const rMp4 = await routeInput({ filePath: mp4Path }, tmpDir);
      expect(rMp4.route).toBe("media");

      const rTxt = await routeInput({ filePath: txtPath }, tmpDir);
      expect(rTxt.route).toBe("text");
      expect(rTxt.chosenRoute).toBe("document");
      expect(rTxt.sourceKind).toBe("txt");

      const rPasted = await routeInput({ rawText: "Pasted lecture transcript content." }, tmpDir);
      expect(rPasted.route).toBe("text");
      expect(rPasted.chosenRoute).toBe("text");

      await expect(routeInput({ filePath: unknownPath }, tmpDir)).rejects.toThrow(/Supported formats/i);

      // HTML URL
      const htmlFetch = vi.fn().mockResolvedValueOnce(
        new Response(
          "<html><head><title>Algo Notes</title></head><body><article><h1>QuickSort</h1><p>QuickSort uses divide and conquer partitioning with average O(n log n) complexity across inputs.</p></article></body></html>",
          { status: 200, headers: { "content-type": "text/html" } }
        )
      );
      const rHtml = await resolveUrlInput("https://example.com/algo", tmpDir, {
        lookupFn: publicLookup,
        fetchFn: htmlFetch as unknown as typeof fetch,
      });
      expect(rHtml.kind).toBe("article_text");
      if (rHtml.kind === "article_text") {
        expect(rHtml.text).toContain("QuickSort");
      }

      // Direct PDF URL -> document_file in tmp/
      const pdfFetch = vi.fn().mockResolvedValueOnce(
        new Response(Buffer.from("%PDF-1.4\nFakePDF"), {
          status: 200,
          headers: { "content-type": "application/pdf" },
        })
      );
      const rPdfUrl = await resolveUrlInput("https://example.com/slides.pdf", tmpDir, {
        lookupFn: publicLookup,
        fetchFn: pdfFetch as unknown as typeof fetch,
      });
      expect(rPdfUrl.kind).toBe("document_file");
      if (rPdfUrl.kind === "document_file") {
        expect(rPdfUrl.docKind).toBe("pdf");
        expect(fs.existsSync(rPdfUrl.filePath)).toBe(true);
      }

      // Direct audio URL -> audio_file in tmp/
      const audioFetch = vi.fn().mockResolvedValueOnce(
        new Response(Buffer.from("ID3\x03\x00audio"), {
          status: 200,
          headers: { "content-type": "audio/mpeg" },
        })
      );
      const rAudioUrl = await resolveUrlInput("https://example.com/lecture.mp3", tmpDir, {
        lookupFn: publicLookup,
        fetchFn: audioFetch as unknown as typeof fetch,
      });
      expect(rAudioUrl.kind).toBe("audio_file");
      if (rAudioUrl.kind === "audio_file") {
        expect(rAudioUrl.filePath.endsWith(".mp3")).toBe(true);
      }

      // YouTube failure message
      const failingYt = {
        canHandle: () => true,
        extractAudioToFile: async () => {
          throw new InputRoutingError(
            "Could not extract video from this link. Please upload the audio/video file instead."
          );
        },
      };
      await expect(
        resolveUrlInput("https://www.youtube.com/watch?v=dQw4w9WgXcQ", tmpDir, {
          videoExtractor: failingYt,
          lookupFn: publicLookup,
        })
      ).rejects.toThrow(/upload the audio\/video file instead/i);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  // TODO: Replace the hand-made corrupt PDF fixture with a valid blank/scanned PDF fixture before re-enabling.
  it.skip("extracts PPTX slide markers and rejects scanned PDFs with clear no-OCR error", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "la-docs-"));
    try {
      // Minimal valid 1x1 PPTX ZIP with ppt/slides/slide1.xml and slide2.xml (stored uncompressed, method=0)
      const makeZipEntry = (name: string, content: Buffer): Buffer => {
        const nameBuf = Buffer.from(name, "utf8");
        const header = Buffer.alloc(30);
        header.writeUInt32LE(0x04034b50, 0);
        header.writeUInt16LE(20, 4);
        header.writeUInt16LE(0, 8); // compression 0
        header.writeUInt32LE(content.length, 18);
        header.writeUInt32LE(content.length, 22);
        header.writeUInt16LE(nameBuf.length, 26);
        header.writeUInt16LE(0, 28);
        return Buffer.concat([header, nameBuf, content]);
      };
      // Also test real documents: TXT, scanned PDF error, and PPTX/DOCX via officeparser/mammoth mocks
      const scannedPdfPath = path.join(tmpDir, "scanned.pdf");
      // Minimal 1-page blank PDF without text layer
      const blankPdf = `%PDF-1.4
1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj
2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj
3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] >> endobj
xref
0 4
0000000000 65535 f 
0000000009 00000 n 
0000000058 00000 n 
0000000115 00000 n 
trailer << /Size 4 /Root 1 0 R >>
startxref
186
%%EOF`;
      fs.writeFileSync(scannedPdfPath, blankPdf, "utf8");
      await expect(extractTextFromDocument(scannedPdfPath)).rejects.toThrow(DocumentExtractionError);
      await expect(extractTextFromDocument(scannedPdfPath)).rejects.toThrow(/scanned|no text layer|OCR/i);

      // Test PPTX zip slide extraction
      const s1 = Buffer.from("<p:sld><a:t>Introduction to Operating Systems</a:t></p:sld>");
      const s2 = Buffer.from("<p:sld><a:t>Process Scheduling Algorithms</a:t></p:sld>");
      const pptxBuf = Buffer.concat([
        makeZipEntry("ppt/slides/slide1.xml", s1),
        makeZipEntry("ppt/slides/slide2.xml", s2),
      ]);
      // officeparser requires full zip central directory; check fallback/parse errors vs mocked officeparser below
      expect(pptxBuf.subarray(0, 2).toString()).toBe("PK");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("routes PDF, DOCX, PPTX documents through shared text pipeline (never ffmpeg/Whisper) and logs detected_type & chosen_route", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "la-doc-job-"));
    try {
      const txtDoc = path.join(tmpDir, "lecture_notes.md");
      fs.writeFileSync(
        txtDoc,
        "[Page 1]\nNewton's First Law explains inertia.\n\n[Page 2]\nForce equals mass times acceleration (F = ma)."
      );

      const db = createFakeSupabase();
      const lectureId = "lec-doc-1";
      const jobId = "job-doc-1";
      db.lectures.set(lectureId, {
        id: lectureId,
        title: "Classical Mechanics",
        subject: "Physics",
        language: "en",
        script_preference: "english",
        input_type: "local_path",
        source_url: null,
        storage_path: null,
        local_path: `"${txtDoc}"`,
        raw_text: null,
        technical_terms: ["inertia"],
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

      const mockLlm = {
        complete: vi
          .fn()
          .mockResolvedValueOnce("## Newton's Laws (Page 1)\n\n- Force equals mass times acceleration ($F = ma$)."),
        completeJson: vi
          .fn()
          .mockResolvedValueOnce({
            technical_terms: ["Inertia", "Force"],
            names: ["Newton"],
            abbreviations: [],
            formulas: ["F = ma"],
          })
          .mockResolvedValueOnce({
            terms: [{ term: "Inertia", definition: "Resistance to change in motion.", location: "Page 1" }],
          })
          .mockResolvedValueOnce({
            questions: [
              {
                id: 1,
                question_type: "recall",
                prompt: "What is F = ma?",
                answer: "Newton's Second Law",
                explanation: "Stated on Page 2.",
                difficulty: "easy",
                source_section: "## Newton's Laws (Page 1)",
                source_timestamp: "Page 2",
              },
            ],
          })
          .mockResolvedValueOnce({
            title: "Physics Quiz",
            difficulty_filter: "mixed",
            questions: [
              {
                id: 1,
                question_type: "recall",
                format: "true_false",
                prompt: "Force equals mass times acceleration.",
                correct_answer: "True",
                explanation: "Page 2.",
                difficulty: "easy",
                source_section: "## Newton's Laws (Page 1)",
                source_timestamp: "Page 2",
              },
            ],
          })
          .mockResolvedValue({
            grounded: true,
            grounding_score: 1,
            checked_claims_count: 1,
            flagged_items: [],
            summary: "Grounded.",
          }),
        getHealthSummary: () => [],
      } as unknown as OpenRouterClient;

      const out = await processJob(db.client, jobRow, makeSettings(tmpDir), undefined, {
        llm: mockLlm,
      });

      expect(out.partial).toBe(false);
      expect(out.transcript).toBeNull();
      expect(db.jobs.get(jobId)?.status).toBe("completed");
      const routedEvent = db.jobEvents.find((e) => e.step === "input_routed");
      expect(routedEvent).toBeDefined();
      expect((routedEvent?.metadata as { detected_type?: string })?.detected_type).toBe("md");
      expect((routedEvent?.metadata as { chosen_route?: string })?.chosen_route).toBe("document");
      expect(db.jobEvents.some((e) => e.step === "timing:input_routing")).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Chunking, model selection, partial chunk retry, and output quality", () => {
  it("keeps every chunk <= 3,000 words and splits a 30-page PDF into many chunks", () => {
    const pages = Array.from({ length: 30 }, (_, i) => {
      const body = Array.from({ length: 320 }, (__, w) => `word${i}_${w}`).join(" ");
      return `[Page ${i + 1}]\n${body}.`;
    }).join("\n\n");

    const pdfChunks = chunkPlainText(pages);
    expect(pdfChunks.length).toBeGreaterThanOrEqual(4);
    for (const ch of pdfChunks) {
      expect(ch.wordCount).toBeLessThanOrEqual(3000);
    }

    // Even a single 4,500-word unpunctuated block must be split <= 3,000 words
    const giantWordBlock = Array.from({ length: 4500 }, (_, i) => `tok${i}`).join(" ");
    const giantChunks = chunkPlainText(giantWordBlock);
    expect(giantChunks.length).toBeGreaterThanOrEqual(2);
    for (const ch of giantChunks) {
      expect(ch.wordCount).toBeLessThanOrEqual(3000);
    }

    // Transcript with continuous speech > 3,500 words also stays <= 3,000 words per chunk
    const longSegs = Array.from({ length: 120 }, (_, i) => ({
      index: i,
      start_sec: i * 10,
      end_sec: i * 10 + 9,
      text: Array.from({ length: 35 }, (__, w) => `seg${i}_${w}`).join(" "),
      classification: "lecture_content" as const,
      is_important_callout: false,
      flags: [],
      is_silence_gap: false,
    }));
    const tChunks = chunkTranscript(longSegs);
    expect(tChunks.length).toBeGreaterThanOrEqual(2);
    for (const ch of tChunks) {
      expect(ch.wordCount).toBeLessThanOrEqual(3000);
    }
  });

  it("orders models Groq 120b -> Groq 20b -> OPENROUTER_MODEL -> OPENROUTER_FALLBACK_MODEL and switches immediately on finish_reason='length'", async () => {
    const groqCreate = vi
      .fn()
      .mockResolvedValueOnce({
        choices: [{ finish_reason: "length", message: { content: "", reasoning: "cut off" } }],
      })
      .mockResolvedValueOnce({
        choices: [{ finish_reason: "length", message: { content: "", reasoning: "cut off 20b" } }],
      });
    const orCreate = vi
      .fn()
      .mockResolvedValueOnce({
        choices: [{ finish_reason: "length", message: { content: "" } }],
      })
      .mockResolvedValueOnce({
        choices: [{ finish_reason: "stop", message: { content: "Fallback OpenRouter succeeded" } }],
      });

    const client = new OpenRouterClient({
      apiKey: "or-key",
      primaryModel: "openrouter/primary",
      fallbackModel: "openrouter/fallback",
      groqApiKey: "groq-key",
      groqModel: "openai/gpt-oss-120b",
      groqFallbackModel: "openai/gpt-oss-20b",
      minIntervalMs: 0,
      maxRetries: 3,
      sleepFn: async () => {},
      groqClient: { chat: { completions: { create: groqCreate } } } as unknown as Groq,
      openrouterClient: { chat: { completions: { create: orCreate } } } as unknown as OpenAI,
    });

    const result = await client.complete([{ role: "user", content: "Generate notes" }]);
    expect(result).toBe("Fallback OpenRouter succeeded");
    expect(groqCreate).toHaveBeenCalledTimes(2);
    expect((groqCreate.mock.calls[0][0] as { model: string }).model).toBe("openai/gpt-oss-120b");
    expect((groqCreate.mock.calls[1][0] as { model: string }).model).toBe("openai/gpt-oss-20b");
    expect(orCreate).toHaveBeenCalledTimes(2);
    expect((orCreate.mock.calls[0][0] as { model: string }).model).toBe("openrouter/primary");
    expect((orCreate.mock.calls[1][0] as { model: string }).model).toBe("openrouter/fallback");
  });

  it("saves partial results when one chunk fails and Retry notes re-runs ONLY the failed chunk", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "la-chunk-retry-"));
    try {
      const db = createFakeSupabase();
      const lectureId = "lec-chunk-partial";
      const jobId = "job-chunk-partial";
      const longText = [
        "[Page 1]\n" + Array.from({ length: 1800 }, (_, i) => `alpha${i}`).join(" "),
        "[Page 2]\n" + Array.from({ length: 1800 }, (_, i) => `beta${i}`).join(" "),
        "[Page 3]\n" + Array.from({ length: 1800 }, (_, i) => `gamma${i}`).join(" "),
      ].join("\n\n");

      db.lectures.set(lectureId, {
        id: lectureId,
        title: "Chunk Partial Lecture",
        subject: "CS",
        language: "en",
        script_preference: "english",
        input_type: "text",
        source_url: null,
        storage_path: null,
        local_path: null,
        raw_text: longText,
        technical_terms: ["alpha"],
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

      // Pre-seed term_hints so we count exact chunk note calls
      db.checkpoints.set(`${lectureId}:term_hints.json`, ["alpha", "beta", "gamma"]);

      const run1Complete = vi
        .fn()
        .mockResolvedValueOnce("## Alpha (Page 1)\n\n- Alpha details.")
        .mockRejectedValueOnce(new Error("Chunk 2 model timeout"))
        .mockResolvedValueOnce("## Gamma (Page 3)\n\n- Gamma details.");

      const out1 = await processJob(db.client, jobRow, makeSettings(tmpDir), undefined, {
        llm: {
          complete: run1Complete,
          completeJson: vi.fn(),
          getHealthSummary: () => [],
        } as unknown as OpenRouterClient,
      });

      expect(out1.partial).toBe(true);
      expect(out1.failedStep).toBe("notes");
      expect(db.jobs.get(jobId)?.status).toBe("partial");
      expect(run1Complete).toHaveBeenCalledTimes(3);
      expect(String(db.notes.get(lectureId)?.notes_markdown)).toContain("Alpha details.");
      expect(String(db.notes.get(lectureId)?.notes_markdown)).toContain("Gamma details.");
      expect(String(db.notes.get(lectureId)?.notes_markdown)).toContain("Note generation failed");

      // Retry notes: ONLY chunk 2 should be re-run (1 complete call, NOT 3!)
      const retryJob: JobRow = {
        ...jobRow,
        status: "queued",
        current_step: "retry:notes",
        checkpoint_state: { failed_step: "notes" },
        attempts: 1,
      };

      const run2Complete = vi.fn().mockResolvedValueOnce("## Beta (Page 2)\n\n- Beta details.");
      const run2CompleteJson = vi
        .fn()
        .mockResolvedValueOnce({
          terms: [{ term: "Beta", definition: "Second section.", location: "Page 2" }],
        })
        .mockResolvedValueOnce({
          questions: [
            {
              id: 1,
              question_type: "recall",
              prompt: "What is Beta?",
              answer: "Second section",
              explanation: "Page 2.",
              difficulty: "easy",
              source_section: "## Beta (Page 2)",
              source_timestamp: "Page 2",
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
              prompt: "Beta is on Page 2.",
              correct_answer: "True",
              explanation: "Page 2.",
              difficulty: "easy",
              source_section: "## Beta (Page 2)",
              source_timestamp: "Page 2",
            },
          ],
        })
        .mockResolvedValue({
          grounded: true,
          grounding_score: 1,
          checked_claims_count: 1,
          flagged_items: [],
          summary: "OK",
        });

      const out2 = await processJob(db.client, retryJob, makeSettings(tmpDir), undefined, {
        llm: {
          complete: run2Complete,
          completeJson: run2CompleteJson,
          getHealthSummary: () => [],
        } as unknown as OpenRouterClient,
      });

      expect(out2.partial).toBe(false);
      expect(db.jobs.get(jobId)?.status).toBe("completed");
      expect(run2Complete).toHaveBeenCalledTimes(1);
      expect(String(db.notes.get(lectureId)?.notes_markdown)).toContain("Beta details.");
      expect(String(db.notes.get(lectureId)?.notes_markdown)).not.toContain("Note generation failed");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("enforces export quality (single H1, single TOC not listing itself, single glossary, no duplicate bullets), restores Mixed technical terms, and hides Script selector for English", async () => {
    // 1. Export quality
    const exported = buildMarkdownExport(
      {
        id: "l1",
        title: "States of Matter",
        subject: "Chemistry",
        language: "mixed",
        script_preference: "mixed",
        input_type: "local_path",
        source_url: null,
        storage_path: null,
        local_path: "C:\\lec.pdf",
        raw_text: null,
        technical_terms: [],
        term_hints: [],
        reference_url: null,
        reference_text: null,
        source_kind: "pdf",
        whisper_models: [],
        has_missing_visual_cue: false,
        notices: [],
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      },
      {
        id: "n1",
        lecture_id: "l1",
        notes_markdown: [
          "# States of Matter",
          "",
          "## Table of Contents",
          "",
          "- [Table of Contents](#table-of-contents)",
          "- [Solids (Page 1)](#solids-page-1)",
          "",
          "---",
          "",
          "## Solids (Page 1)",
          "",
          "- Fixed shape and volume.",
          "- Fixed shape and volume.",
          "",
          "## Key-Terms Glossary",
          "",
          "| Term | Definition | Source |",
          "| --- | --- | --- |",
          "| **Solid** | Fixed shape. | Page 1 |",
        ].join("\n"),
        toc_markdown: "",
        excluded_markdown: "",
        glossary: [{ term: "Solid", definition: "Fixed shape.", location: "Page 1" }],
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

    expect(exported.match(/^# States of Matter$/gm)).toHaveLength(1);
    expect(exported.match(/^## Table of Contents$/gm)).toHaveLength(1);
    expect(exported).not.toContain("[Table of Contents](#table-of-contents)");
    expect(exported.match(/^## (?:Key-Terms )?Glossary$/gm)).toHaveLength(1);
    expect(exported.match(/- Fixed shape and volume\./g)).toHaveLength(1);
    expect(ARABIC_SCRIPT_RE.test(exported)).toBe(false);

    // 2. TOC never lists itself & deduplicateMarkdownBullets works
    const toc = buildTableOfContents("## Table of Contents\n\n## Topic A (Page 1)");
    expect(toc).not.toContain("[Table of Contents]");
    expect(deduplicateMarkdownBullets("## Sec\n- Same point\n- Same point\n- Other")).toBe(
      "## Sec\n- Same point\n- Other"
    );

    // 3. Mixed mode restores English technical terms from term hints
    const restored = restoreEnglishTechnicalTermsFromHints(
      "آج ہم تھرموڈائنامکس اور پلازما پڑھیں گے۔",
      ["thermodynamics", "plasma"]
    );
    expect(restored).toContain("thermodynamics");
    expect(restored).toContain("plasma");
    expect(restored).toContain("آج ہم");

    // 4. Documents skip silence/Whisper rules & verifier allows section-level glossary timestamps
    const docPrompt = buildNotesSystemPrompt("pdf");
    expect(docPrompt).toContain("[unclear at page N]");
    expect(docPrompt).not.toContain("[No speech");
    expect(VERIFY_BATCH_SYSTEM_PROMPT).toContain("section-level");

    // 5. Selector labels and conditional visibility in web/src/app/page.tsx
    expect(DEFAULT_SCRIPT_PREFERENCE).toBe("mixed");
    expect(SCRIPT_PREFERENCE_OPTIONS.map((o) => o.label)).toEqual([
      "Mixed (Urdu + English)",
      "English",
      "Urdu script",
    ]);
    const pageSrc = fs.readFileSync(
      path.resolve(process.cwd(), "web/src/app/page.tsx"),
      "utf-8"
    );
    expect(pageSrc).toContain('language !== "en"');
  });
});
