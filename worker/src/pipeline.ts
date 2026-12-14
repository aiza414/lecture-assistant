import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  formatTimestamp,
  normalizeLanguageHint,
  normalizeScriptPreference,
  type DifficultyFilter,
  type LanguageHint,
  type PracticeQuestionsPayload,
  type QuizPayload,
  type ScriptPreference,
  type TranscriptSegment,
  type VerificationReport,
} from "@lecture-assistant/shared";
import { prepareSpeechAudio, type PreparedAudio } from "./audio.js";
import { FileCheckpointStore, type CheckpointAdapter } from "./checkpoint.js";
import { chunkPlainText, chunkTranscript, type TextChunk } from "./chunker.js";
import { loadSettings, type WorkerSettings } from "./config.js";
import {
  classifyAndCorrectTranscriptWindows,
  extractLectureTermHints,
} from "./contextAdapt.js";
import { extractTextFromDocument, type DocumentKind } from "./documents.js";
import { resolveUrlInput, routeInput, type RoutedInput, type VideoExtractor } from "./inputRouter.js";
import {
  OpenRouterClient,
  type ModelHealthRecord,
  type ModelHealthSummaryItem,
} from "./llmClient.js";
import { generateNotesMapReduce, type NotesBundle } from "./notes.js";
import { resolveOutputLanguage } from "./prompts.js";
import { generatePracticeQuestions, generateQuiz } from "./quiz.js";
import type { GroqQuotaTracker } from "./quota.js";
import {
  inspectScript,
  transcribePieces,
  type QuotaPauseInfo,
  type TranscriptResult,
} from "./transcribe.js";
import { verifyGroundingInBatches } from "./verify.js";

export type PipelineStep = "classify_and_correct" | "notes" | "quiz" | "verify";

export interface StepTiming {
  step: string;
  durationMs: number;
  status: "completed" | "skipped" | "failed";
}

export interface PipelineOptions {
  title?: string;
  subject?: string;
  language?: LanguageHint;
  technicalTerms?: string[];
  referenceText?: string;
  referenceUrl?: string;
  scriptPreference?: ScriptPreference;
  numQuestions?: number;
  difficulty?: DifficultyFilter;
  topic?: string;
  runId?: string;
  minChunkWords?: number;
  targetChunkWords?: number;
  maxChunkWords?: number;
  resumeFromStep?: PipelineStep;
}

export interface PipelineOutput {
  runId: string;
  runDir: string;
  sourceKind: string;
  sourceText: string;
  termHints: string[];
  notes: NotesBundle | null;
  practiceQuestions: PracticeQuestionsPayload | null;
  quiz: QuizPayload | null;
  verification: VerificationReport | null;
  notices: string[];
  transcript: TranscriptResult | null;
  partial?: boolean;
  failedStep?: PipelineStep;
  failureReason?: string;
  stepTimings: StepTiming[];
  modelHealth?: ModelHealthSummaryItem[];
}

function buildLlm(
  settings: WorkerSettings,
  notices: string[],
  onProgress?: (msg: string) => void,
  healthMap?: Map<string, ModelHealthRecord>
): OpenRouterClient {
  return new OpenRouterClient({
    apiKey: settings.openrouterApiKey,
    primaryModel: settings.openrouterModel,
    fallbackModel: settings.openrouterFallbackModel,
    groqApiKey: settings.groqApiKey,
    groqModel: settings.groqLlmModel,
    groqFallbackModel: settings.groqFallbackModel,
    minIntervalMs: settings.llmMinIntervalMs,
    maxRetries: settings.llmMaxRetries,
    healthMap,
    onNotice: (msg) => {
      notices.push(msg);
      onProgress?.(`[NOTICE] ${msg}`);
    },
  });
}

async function runTimedStep<T>(
  step: string,
  stepTimings: StepTiming[],
  onStepTiming: ((timing: StepTiming) => Promise<void> | void) | undefined,
  fn: () => Promise<{ value: T; status?: "completed" | "skipped" }>
): Promise<T> {
  const startedAt = Date.now();
  try {
    const res = await fn();
    const timing: StepTiming = {
      step,
      durationMs: Math.max(0, Date.now() - startedAt),
      status: res.status ?? "completed",
    };
    stepTimings.push(timing);
    await onStepTiming?.(timing);
    return res.value;
  } catch (err) {
    const timing: StepTiming = {
      step,
      durationMs: Math.max(0, Date.now() - startedAt),
      status: "failed",
    };
    stepTimings.push(timing);
    await onStepTiming?.(timing);
    throw err;
  }
}

function getTranscriptDurationSec(transcript: TranscriptResult | null): number {
  if (!transcript || transcript.segments.length === 0) return 0;
  return transcript.segments.reduce((max, s) => Math.max(max, s.end_sec), 0);
}

function reconstructTranscriptFromSegments(
  segments: TranscriptSegment[],
  scriptPref: ScriptPreference
): TranscriptResult {
  const sorted = [...segments].sort((a, b) => a.index - b.index);
  const speechText = sorted
    .filter((s) => !s.is_silence_gap)
    .map((s) => s.text)
    .join(" ");
  const stats = inspectScript(speechText);
  const modelsUsed = [
    ...new Set(sorted.map((s) => s.whisper_model).filter((m): m is string => Boolean(m))),
  ];
  const fullText = sorted
    .map((s) => (s.is_silence_gap ? s.text : `[${formatTimestamp(s.start_sec)}] ${s.text}`))
    .join("\n");
  return {
    segments: sorted,
    fullText,
    scriptStats: {
      urduChars: stats.urduChars,
      latinChars: stats.latinChars,
      detectedMode: stats.mode,
      normalizedMode: scriptPref,
    },
    modelsUsed,
    fallbackUsed: false,
    warnings: [],
    hasMissingVisualCue: sorted.some((s) => s.is_silence_gap),
  };
}

async function resolveReferenceText(
  options: PipelineOptions,
  workDir: string,
  notices: string[],
  onProgress?: (msg: string) => void
): Promise<string> {
  const parts: string[] = [];
  if (options.referenceText?.trim()) {
    parts.push(options.referenceText.trim());
  }
  if (options.referenceUrl?.trim()) {
    try {
      const resolved = await resolveUrlInput(options.referenceUrl.trim(), workDir);
      if (resolved.kind === "article_text") {
        parts.push(resolved.text);
      }
    } catch (err) {
      const msg = `Could not fetch reference URL (${options.referenceUrl}): ${
        err instanceof Error ? err.message : String(err)
      }`;
      notices.push(msg);
      onProgress?.(`[NOTICE] ${msg}`);
    }
  }
  return parts.join("\n\n").trim();
}

const STEP_RANK: Record<PipelineStep, number> = {
  classify_and_correct: 0,
  notes: 1,
  quiz: 2,
  verify: 3,
};

function shouldSkipStep(resumeFromStep: PipelineStep | undefined, step: PipelineStep): boolean {
  if (!resumeFromStep) return false;
  return STEP_RANK[step] < STEP_RANK[resumeFromStep];
}

async function runLlmStages(params: {
  sourceText: string;
  sourceKind: string;
  chunks: TextChunk[];
  termHints: string[];
  excludedSegments?: TranscriptSegment[];
  hasMissingVisualCue?: boolean;
  settings: WorkerSettings;
  options: PipelineOptions;
  ckpt: CheckpointAdapter;
  runId: string;
  notices: string[];
  transcript: TranscriptResult | null;
  llm: OpenRouterClient;
  onProgress?: (msg: string) => void;
  onStepTiming?: (timing: StepTiming) => Promise<void> | void;
  stepTimings: StepTiming[];
  stepOffset: number;
  totalSteps: number;
  existingNotes?: NotesBundle | null;
  existingQuiz?: { practiceQuestions: PracticeQuestionsPayload; quiz: QuizPayload } | null;
}): Promise<PipelineOutput> {
  const {
    sourceText,
    sourceKind,
    chunks,
    termHints,
    excludedSegments,
    hasMissingVisualCue,
    settings,
    options,
    ckpt,
    runId,
    notices,
    transcript,
    llm,
    onProgress,
    onStepTiming,
    stepTimings,
    stepOffset,
    totalSteps,
  } = params;

  const resumeFrom = options.resumeFromStep;
  const outputLanguage = resolveOutputLanguage(sourceKind, sourceText, options.scriptPreference);
  const getHealth = () =>
    typeof llm.getHealthSummary === "function" ? llm.getHealthSummary() : undefined;

  let notes: NotesBundle | null = null;
  let practiceQuestions: PracticeQuestionsPayload | null = null;
  let quiz: QuizPayload | null = null;
  let verification: VerificationReport | null = null;

  try {
    onProgress?.(`[${stepOffset + 1}/${totalSteps}] Generating detailed study notes & glossary...`);
    notes = await runTimedStep("notes", stepTimings, onStepTiming, async () => {
      if (shouldSkipStep(resumeFrom, "notes") && params.existingNotes) {
        return { value: params.existingNotes, status: "skipped" };
      }
      const value = await generateNotesMapReduce(chunks, llm, {
        checkpoint: ckpt,
        lectureTitle: options.title ?? "Lecture Study Notes",
        subject: options.subject ?? "",
        language: options.language ?? "mixed",
        outputLanguage,
        technicalTerms: termHints,
        sourceKind,
        excludedSegments,
        hasMissingVisualCue,
        onProgress,
      });
      return { value, status: "completed" };
    });
  } catch (err) {
    const failureReason = err instanceof Error ? err.message : String(err);
    onProgress?.(`[NOTICE] Step 'notes' failed; saving partial progress (${failureReason}).`);
    return {
      runId,
      runDir: ckpt.runDir,
      sourceKind,
      sourceText,
      termHints,
      notes: null,
      practiceQuestions: null,
      quiz: null,
      verification: null,
      notices,
      transcript,
      partial: true,
      failedStep: "notes",
      failureReason,
      stepTimings,
      modelHealth: getHealth(),
    };
  }

  if (notes.failedChunkIndices && notes.failedChunkIndices.length > 0) {
    const failedCount = notes.failedChunkIndices.length;
    const totalCount = notes.chunkRecords.length;
    const hasAnySuccess = notes.chunkRecords.some((c) => !c.failed);
    const failureReason = `${failedCount} of ${totalCount} note chunk(s) failed (chunk(s): ${notes.failedChunkIndices
      .map((i) => i + 1)
      .join(", ")}).`;
    onProgress?.(`[NOTICE] Step 'notes' partially failed (${failureReason}); saving partial progress.`);
    return {
      runId,
      runDir: ckpt.runDir,
      sourceKind,
      sourceText,
      termHints,
      notes: hasAnySuccess ? notes : null,
      practiceQuestions: null,
      quiz: null,
      verification: null,
      notices,
      transcript,
      partial: true,
      failedStep: "notes",
      failureReason,
      stepTimings,
      modelHealth: getHealth(),
    };
  }

  try {
    onProgress?.(
      `[${stepOffset + 2}/${totalSteps}] Generating practice questions & interactive quiz from finished notes...`
    );
    const numQuestions = Math.max(3, Math.min(options.numQuestions ?? 6, 15));
    const quizPair = await runTimedStep("quiz", stepTimings, onStepTiming, async () => {
      if (shouldSkipStep(resumeFrom, "quiz") && params.existingQuiz) {
        return { value: params.existingQuiz, status: "skipped" };
      }
      const pq = await generatePracticeQuestions(notes.notesMarkdown, llm, {
        checkpoint: ckpt,
        numQuestions: Math.min(numQuestions, 8),
        difficulty: options.difficulty ?? "mixed",
        topic: options.topic,
        outputLanguage,
      });
      const qz = await generateQuiz(notes.notesMarkdown, llm, {
        checkpoint: ckpt,
        numQuestions,
        difficulty: options.difficulty ?? "mixed",
        topic: options.topic,
        outputLanguage,
      });
      return { value: { practiceQuestions: pq, quiz: qz }, status: "completed" };
    });
    practiceQuestions = quizPair.practiceQuestions;
    quiz = quizPair.quiz;
  } catch (err) {
    const failureReason = err instanceof Error ? err.message : String(err);
    onProgress?.(`[NOTICE] Step 'quiz' failed; saving partial progress (${failureReason}).`);
    return {
      runId,
      runDir: ckpt.runDir,
      sourceKind,
      sourceText,
      termHints,
      notes,
      practiceQuestions: null,
      quiz: null,
      verification: null,
      notices,
      transcript,
      partial: true,
      failedStep: "quiz",
      failureReason,
      stepTimings,
      modelHealth: getHealth(),
    };
  }

  try {
    onProgress?.(`[${stepOffset + 3}/${totalSteps}] Verifying notes, glossary, and quiz grounding in batches...`);
    verification = await runTimedStep("verify", stepTimings, onStepTiming, async () => {
      const durationSec = getTranscriptDurationSec(transcript);
      if (durationSec > 3600 && !settings.verifyLong) {
        const skippedReport: VerificationReport = {
          status: "skipped",
          grounded: true,
          grounding_score: 1.0,
          checked_claims_count: 0,
          flagged_items: [],
          summary:
            "Verification skipped by default for lectures longer than 60 minutes (set VERIFY_LONG=true to enable).",
        };
        await ckpt.saveJson("verification.json", skippedReport);
        onProgress?.(skippedReport.summary);
        return { value: skippedReport, status: "skipped" };
      }
      const report = await verifyGroundingInBatches(
        sourceText,
        notes.notesMarkdown,
        notes.glossary,
        quiz,
        llm,
        {
          checkpoint: ckpt,
          outputLanguage,
          onProgress,
        }
      );
      return { value: report, status: report.status === "skipped" ? "skipped" : "completed" };
    });
  } catch (err) {
    const failureReason = err instanceof Error ? err.message : String(err);
    onProgress?.(`[NOTICE] Step 'verify' failed; saving partial progress (${failureReason}).`);
    return {
      runId,
      runDir: ckpt.runDir,
      sourceKind,
      sourceText,
      termHints,
      notes,
      practiceQuestions,
      quiz,
      verification: null,
      notices,
      transcript,
      partial: true,
      failedStep: "verify",
      failureReason,
      stepTimings,
      modelHealth: getHealth(),
    };
  }

  return {
    runId,
    runDir: ckpt.runDir,
    sourceKind,
    sourceText,
    termHints,
    notes,
    practiceQuestions,
    quiz,
    verification,
    notices,
    transcript,
    partial: false,
    stepTimings,
    modelHealth: getHealth(),
  };
}

export async function runAudioPipeline(
  mediaPath: string,
  params?: {
    settings?: WorkerSettings;
    options?: PipelineOptions;
    onProgress?: (msg: string) => void;
    onStepTiming?: (timing: StepTiming) => Promise<void> | void;
    checkpoint?: CheckpointAdapter;
    existingSegments?: TranscriptSegment[];
    existingNotes?: NotesBundle | null;
    existingQuiz?: { practiceQuestions: PracticeQuestionsPayload; quiz: QuizPayload } | null;
    quotaTracker?: GroqQuotaTracker;
    onQuotaPause?: (info: QuotaPauseInfo) => Promise<void> | void;
    onQuotaResume?: () => Promise<void> | void;
    onPieceSaved?: (segments: TranscriptSegment[], pieceIndex: number) => Promise<void> | void;
    llm?: OpenRouterClient;
    healthMap?: Map<string, ModelHealthRecord>;
  }
): Promise<PipelineOutput> {
  const settings = params?.settings ?? loadSettings();
  const options = params?.options ?? {};
  const runId = options.runId ?? crypto.randomBytes(6).toString("hex");
  const runDir = path.join(settings.workDir, runId);
  const ckpt = params?.checkpoint ?? new FileCheckpointStore(runDir);
  const notices: string[] = [];
  const stepTimings: StepTiming[] = [];
  const onProgress = params?.onProgress;
  const onStepTiming = params?.onStepTiming;
  const llm = params?.llm ?? buildLlm(settings, notices, onProgress, params?.healthMap);

  if (!params?.llm && typeof llm.checkHealthAndSelectPrimary === "function") {
    await runTimedStep("llm_health_check", stepTimings, onStepTiming, async () => {
      await llm.checkHealthAndSelectPrimary();
      return { value: undefined, status: "completed" };
    });
  }

  onProgress?.(`[1/7] Context Pass 1: Extracting lecture technical term hints...`);
  const termHints = await runTimedStep("term_hints", stepTimings, onStepTiming, async () => {
    const cached = await ckpt.loadJson<string[]>("term_hints.json");
    if (cached) return { value: cached, status: "skipped" };
    const refText = await resolveReferenceText(options, ckpt.runDir, notices, onProgress);
    const hints = await extractLectureTermHints({
      title: options.title,
      subject: options.subject,
      referenceText: refText,
      userTerms: options.technicalTerms,
      llm,
      checkpoint: ckpt,
    });
    return { value: hints, status: "completed" };
  });
  onProgress?.(`Prepared ${termHints.length} lecture term hint(s).`);

  // On partial retry (or if transcript.json already exists), skip audio prep & Whisper transcription
  let transcript = await ckpt.loadJson<TranscriptResult>("transcript.json");
  if (!transcript && options.resumeFromStep && (params?.existingSegments?.length ?? 0) > 0) {
    transcript = reconstructTranscriptFromSegments(
      params!.existingSegments!,
      normalizeScriptPreference(options.scriptPreference)
    );
    await ckpt.saveJson("transcript.json", transcript);
  }

  if (transcript) {
    stepTimings.push({ step: "prepare_audio", durationMs: 0, status: "skipped" });
    stepTimings.push({ step: "transcribe", durationMs: 0, status: "skipped" });
    await onStepTiming?.({ step: "prepare_audio", durationMs: 0, status: "skipped" });
    await onStepTiming?.({ step: "transcribe", durationMs: 0, status: "skipped" });
    onProgress?.(`Resumed saved transcript (${transcript.segments.length} segment(s)).`);
  } else {
    onProgress?.(`[2/7] Probing media, extracting 16 kHz mono audio, and detecting speech regions...`);
    const prepared = await runTimedStep("prepare_audio", stepTimings, onStepTiming, async () => {
      const existing = await ckpt.loadJson<PreparedAudio>("prepared_audio.json");
      const piecesExist = existing !== null && existing.pieces.every((p) => fs.existsSync(p.path));
      if (existing && piecesExist) {
        onProgress?.(
          `Resumed ${existing.pieces.length} speech piece(s) and ${existing.silenceGaps.length} long silence gap(s).`
        );
        return { value: existing, status: "skipped" };
      }
      const prep = await prepareSpeechAudio(mediaPath, ckpt.runDir, {
        noiseDb: settings.silenceNoiseDb,
        minSilenceDurationSec: settings.silenceMinDurationSec,
        maxPieceSec: settings.maxSpeechPieceSec,
        longGapThresholdSec: settings.longGapThresholdSec,
      });
      await ckpt.saveJson("prepared_audio.json", prep);
      onProgress?.(
        `Prepared ${prep.pieces.length} speech piece(s) (<= ${settings.maxSpeechPieceSec}s) and ${prep.silenceGaps.length} silence gap(s) > ${settings.longGapThresholdSec}s.`
      );
      return { value: prep, status: "completed" };
    });

    onProgress?.(`[3/7] Context Pass 2: Transcribing speech pieces with Groq Whisper...`);
    transcript = await runTimedStep("transcribe", stepTimings, onStepTiming, async () => {
      const res = await transcribePieces(prepared.pieces, prepared.silenceGaps, settings, {
        checkpoint: ckpt,
        language: normalizeLanguageHint(options.language),
        customVocabulary: termHints,
        scriptPreference: normalizeScriptPreference(options.scriptPreference),
        existingSegments: params?.existingSegments,
        quotaTracker: params?.quotaTracker,
        onQuotaPause: params?.onQuotaPause,
        onQuotaResume: params?.onQuotaResume,
        onPieceSaved: params?.onPieceSaved,
        onNotice: (msg) => {
          notices.push(msg);
          onProgress?.(`[NOTICE] ${msg}`);
        },
      });
      return { value: res, status: "completed" };
    });
    onProgress?.(
      `Transcription complete (${transcript.segments.length} segment(s); models: ${
        transcript.modelsUsed.join(", ") || "none (silence only)"
      }).`
    );
  }

  const hasSpeechSegments = transcript.segments.some((s) => !s.is_silence_gap);
  if (!hasSpeechSegments) {
    const gapText =
      transcript.segments.map((s) => s.text).join("\n") || "[No speech detected in audio]";
    const emptyNotesMarkdown = `# ${options.title ?? "Lecture Study Notes"}\n\n> **Notice:** No speech was detected in the audio.\n\n${gapText}\n`;
    await ckpt.saveText("notes.md", emptyNotesMarkdown);
    const emptyQuiz: QuizPayload = {
      title: options.title ?? "Lecture Quiz",
      difficulty_filter: options.difficulty ?? "mixed",
      topic_filter: options.topic ?? null,
      questions: [
        {
          id: 1,
          question_type: "recall",
          format: "true_false",
          prompt: "No speech content was detected in this audio recording.",
          options: ["True", "False"],
          correct_answer: "True",
          explanation: "Audio contained only silence.",
          difficulty: "easy",
          source_section: "Notice",
          source_timestamp: "00:00:00",
        },
      ],
    };
    const emptyPractice: PracticeQuestionsPayload = {
      questions: [
        {
          id: 1,
          question_type: "recall",
          prompt: "Why were no study notes generated from this audio?",
          answer: "No speech was detected in the recording.",
          explanation: "Silence detection filtered out all silent segments.",
          difficulty: "easy",
          source_section: "Notice",
          source_timestamp: "00:00:00",
        },
      ],
    };
    const verification: VerificationReport = {
      status: "skipped",
      grounded: true,
      grounding_score: 1.0,
      checked_claims_count: 0,
      flagged_items: [],
      summary: "No speech detected; skipped LLM generation.",
    };
    return {
      runId,
      runDir: ckpt.runDir,
      sourceKind: "audio",
      sourceText: gapText,
      termHints,
      notes: {
        title: options.title ?? "Lecture Study Notes",
        notesMarkdown: emptyNotesMarkdown,
        glossary: [],
        chunkRecords: [],
        excludedMarkdown: "",
      },
      practiceQuestions: emptyPractice,
      quiz: emptyQuiz,
      verification,
      notices,
      transcript,
      partial: false,
      stepTimings,
      modelHealth:
        typeof llm.getHealthSummary === "function" ? llm.getHealthSummary() : undefined,
    };
  }

  // Merged single-call classification + correction per ~2000-word window
  let classified;
  try {
    onProgress?.(
      `[4/7] Classifying & correcting transcript in ~2000-word windows (skipping high-confidence ASR)...`
    );
    classified = await runTimedStep("classify_and_correct", stepTimings, onStepTiming, async () => {
      if (shouldSkipStep(options.resumeFromStep, "classify_and_correct")) {
        const cached = await ckpt.loadJson<{
          includedSegments: TranscriptSegment[];
          excludedSegments: TranscriptSegment[];
          allSegments: TranscriptSegment[];
        }>("classified_segments.json");
        if (cached) return { value: cached, status: "skipped" };
        // Fallback: use transcript segments directly if retrying a later step without cached classification
        return {
          value: {
            includedSegments: transcript.segments,
            excludedSegments: [],
            allSegments: transcript.segments,
          },
          status: "skipped",
        };
      }
      const res = await classifyAndCorrectTranscriptWindows(transcript.segments, termHints, llm, {
        checkpoint: ckpt,
        scriptPreference: normalizeScriptPreference(options.scriptPreference),
        onProgress,
      });
      return { value: res, status: "completed" };
    });
  } catch (err) {
    const failureReason = err instanceof Error ? err.message : String(err);
    onProgress?.(
      `[NOTICE] Step 'classify_and_correct' failed; saving transcript and partial status (${failureReason}).`
    );
    return {
      runId,
      runDir: ckpt.runDir,
      sourceKind: "audio",
      sourceText: transcript.fullText,
      termHints,
      notes: null,
      practiceQuestions: null,
      quiz: null,
      verification: null,
      notices,
      transcript,
      partial: true,
      failedStep: "classify_and_correct",
      failureReason,
      stepTimings,
      modelHealth:
        typeof llm.getHealthSummary === "function" ? llm.getHealthSummary() : undefined,
    };
  }

  transcript.segments = classified.allSegments;
  transcript.fullText = classified.allSegments
    .map((s) => (s.is_silence_gap ? s.text : `[${formatTimestamp(s.start_sec)}] ${s.text}`))
    .join("\n");

  onProgress?.(`[5/7] Chunking lecture transcript at pauses and topic boundaries...`);
  const chunks = await runTimedStep("chunk", stepTimings, onStepTiming, async () => {
    const existing = await ckpt.loadJson<TextChunk[]>("chunks.json");
    if (existing) return { value: existing, status: "skipped" };
    const built = chunkTranscript(classified.includedSegments, {
      minWords: options.minChunkWords ?? 1500,
      targetWords: options.targetChunkWords ?? 2200,
      maxWords: options.maxChunkWords ?? 3000,
    });
    await ckpt.saveJson("chunks.json", built);
    return { value: built, status: "completed" };
  });
  onProgress?.(`Created ${chunks.length} semantic chunk(s).`);

  return runLlmStages({
    sourceText: transcript.fullText,
    sourceKind: "audio",
    chunks,
    termHints,
    excludedSegments: classified.excludedSegments,
    hasMissingVisualCue: transcript.hasMissingVisualCue,
    settings,
    options,
    ckpt,
    runId,
    notices,
    transcript,
    llm,
    onProgress,
    onStepTiming,
    stepTimings,
    stepOffset: 4,
    totalSteps: 7,
    existingNotes: params?.existingNotes,
    existingQuiz: params?.existingQuiz,
  });
}

export async function runTextPipeline(
  rawText: string,
  params?: {
    sourceKind?: string;
    settings?: WorkerSettings;
    options?: PipelineOptions;
    onProgress?: (msg: string) => void;
    onStepTiming?: (timing: StepTiming) => Promise<void> | void;
    checkpoint?: CheckpointAdapter;
    existingNotes?: NotesBundle | null;
    existingQuiz?: { practiceQuestions: PracticeQuestionsPayload; quiz: QuizPayload } | null;
    llm?: OpenRouterClient;
    healthMap?: Map<string, ModelHealthRecord>;
  }
): Promise<PipelineOutput> {
  const cleaned = rawText.trim();
  if (!cleaned) {
    throw new Error("Input text is empty.");
  }

  const settings = params?.settings ?? loadSettings();
  const options = params?.options ?? {};
  const sourceKind = params?.sourceKind ?? "transcript";
  const runId = options.runId ?? crypto.randomBytes(6).toString("hex");
  const runDir = path.join(settings.workDir, runId);
  const ckpt = params?.checkpoint ?? new FileCheckpointStore(runDir);
  const notices: string[] = [];
  const stepTimings: StepTiming[] = [];
  const onProgress = params?.onProgress;
  const onStepTiming = params?.onStepTiming;
  const llm = params?.llm ?? buildLlm(settings, notices, onProgress, params?.healthMap);

  if (!params?.llm && typeof llm.checkHealthAndSelectPrimary === "function") {
    await runTimedStep("llm_health_check", stepTimings, onStepTiming, async () => {
      await llm.checkHealthAndSelectPrimary();
      return { value: undefined, status: "completed" };
    });
  }

  await ckpt.saveText("source.txt", cleaned);

  onProgress?.(`[1/5] Context Pass 1: Extracting lecture term hints...`);
  const termHints = await runTimedStep("term_hints", stepTimings, onStepTiming, async () => {
    const cached = await ckpt.loadJson<string[]>("term_hints.json");
    if (cached) return { value: cached, status: "skipped" };
    const refText = await resolveReferenceText(options, ckpt.runDir, notices, onProgress);
    const hints = await extractLectureTermHints({
      title: options.title,
      subject: options.subject,
      referenceText: refText || cleaned.slice(0, 4000),
      userTerms: options.technicalTerms,
      llm,
      checkpoint: ckpt,
    });
    return { value: hints, status: "completed" };
  });

  onProgress?.(`[2/5] Chunking text at topic/paragraph boundaries...`);
  const chunks = await runTimedStep("chunk", stepTimings, onStepTiming, async () => {
    const existing = await ckpt.loadJson<TextChunk[]>("chunks.json");
    if (existing) return { value: existing, status: "skipped" };
    const built = chunkPlainText(cleaned, {
      minWords: options.minChunkWords ?? 1500,
      targetWords: options.targetChunkWords ?? 2200,
      maxWords: options.maxChunkWords ?? 3000,
    });
    await ckpt.saveJson("chunks.json", built);
    return { value: built, status: "completed" };
  });
  onProgress?.(`Created ${chunks.length} semantic chunk(s).`);

  return runLlmStages({
    sourceText: cleaned,
    sourceKind,
    chunks,
    termHints,
    settings,
    options,
    ckpt,
    runId,
    notices,
    transcript: null,
    llm,
    onProgress,
    onStepTiming,
    stepTimings,
    stepOffset: 2,
    totalSteps: 5,
    existingNotes: params?.existingNotes,
    existingQuiz: params?.existingQuiz,
  });
}

export async function runUrlPipeline(
  url: string,
  params?: {
    settings?: WorkerSettings;
    options?: PipelineOptions;
    onProgress?: (msg: string) => void;
    onStepTiming?: (timing: StepTiming) => Promise<void> | void;
    checkpoint?: CheckpointAdapter;
    videoExtractor?: VideoExtractor;
    existingSegments?: TranscriptSegment[];
    existingNotes?: NotesBundle | null;
    existingQuiz?: { practiceQuestions: PracticeQuestionsPayload; quiz: QuizPayload } | null;
    quotaTracker?: GroqQuotaTracker;
    onQuotaPause?: (info: QuotaPauseInfo) => Promise<void> | void;
    onQuotaResume?: () => Promise<void> | void;
    onPieceSaved?: (segments: TranscriptSegment[], pieceIndex: number) => Promise<void> | void;
    llm?: OpenRouterClient;
    healthMap?: Map<string, ModelHealthRecord>;
  }
): Promise<PipelineOutput> {
  const settings = params?.settings ?? loadSettings();
  const options = { ...(params?.options ?? {}) };
  const runId = options.runId ?? crypto.randomBytes(6).toString("hex");
  const runDir = path.join(settings.workDir, runId);
  const ckpt = params?.checkpoint ?? new FileCheckpointStore(runDir);

  // If resuming a job whose transcript or extracted text is already saved, bypass URL re-download
  if (options.resumeFromStep) {
    const cachedTranscript = await ckpt.loadJson<TranscriptResult>("transcript.json");
    if (cachedTranscript || (params?.existingSegments?.length ?? 0) > 0) {
      return runAudioPipeline("", {
        settings,
        options: { ...options, runId },
        onProgress: params?.onProgress,
        onStepTiming: params?.onStepTiming,
        checkpoint: ckpt,
        existingSegments: params?.existingSegments,
        existingNotes: params?.existingNotes,
        existingQuiz: params?.existingQuiz,
        quotaTracker: params?.quotaTracker,
        onQuotaPause: params?.onQuotaPause,
        onQuotaResume: params?.onQuotaResume,
        onPieceSaved: params?.onPieceSaved,
        llm: params?.llm,
        healthMap: params?.healthMap,
      });
    }
    const cachedSourceText = await ckpt.loadText("source.txt");
    if (cachedSourceText) {
      return runTextPipeline(cachedSourceText, {
        sourceKind: (await ckpt.loadText("source_kind.txt"))?.trim() || "article",
        settings,
        options: { ...options, runId },
        onProgress: params?.onProgress,
        onStepTiming: params?.onStepTiming,
        checkpoint: ckpt,
        existingNotes: params?.existingNotes,
        existingQuiz: params?.existingQuiz,
        llm: params?.llm,
        healthMap: params?.healthMap,
      });
    }
  }

  params?.onProgress?.(`Resolving URL input safely: ${url}`);
  const resolved = await resolveUrlInput(url, ckpt.runDir, {
    videoExtractor: params?.videoExtractor,
  });

  if (!options.title && resolved.suggestedTitle) {
    options.title = resolved.suggestedTitle;
  }

  if (resolved.kind === "audio_file") {
    return runAudioPipeline(resolved.filePath, {
      settings,
      options: { ...options, runId },
      onProgress: params?.onProgress,
      onStepTiming: params?.onStepTiming,
      checkpoint: ckpt,
      existingSegments: params?.existingSegments,
      existingNotes: params?.existingNotes,
      existingQuiz: params?.existingQuiz,
      quotaTracker: params?.quotaTracker,
      onQuotaPause: params?.onQuotaPause,
      onQuotaResume: params?.onQuotaResume,
      onPieceSaved: params?.onPieceSaved,
      llm: params?.llm,
      healthMap: params?.healthMap,
    });
  }

  if (resolved.kind === "document_file") {
    return runDocumentPipeline(resolved.filePath, {
      forceKind: resolved.docKind,
      settings,
      options: { ...options, runId },
      onProgress: params?.onProgress,
      onStepTiming: params?.onStepTiming,
      checkpoint: ckpt,
      existingNotes: params?.existingNotes,
      existingQuiz: params?.existingQuiz,
      llm: params?.llm,
      healthMap: params?.healthMap,
    });
  }

  await ckpt.saveText("source_kind.txt", resolved.detectedType === "html" ? "article" : "txt");
  return runTextPipeline(resolved.text, {
    sourceKind: resolved.detectedType === "html" ? "article" : "txt",
    settings,
    options: { ...options, runId },
    onProgress: params?.onProgress,
    onStepTiming: params?.onStepTiming,
    checkpoint: ckpt,
    existingNotes: params?.existingNotes,
    existingQuiz: params?.existingQuiz,
    llm: params?.llm,
    healthMap: params?.healthMap,
  });
}

export async function runDocumentPipeline(
  docPath: string,
  params?: {
    forceKind?: DocumentKind;
    settings?: WorkerSettings;
    options?: PipelineOptions;
    onProgress?: (msg: string) => void;
    onStepTiming?: (timing: StepTiming) => Promise<void> | void;
    checkpoint?: CheckpointAdapter;
    existingNotes?: NotesBundle | null;
    existingQuiz?: { practiceQuestions: PracticeQuestionsPayload; quiz: QuizPayload } | null;
    llm?: OpenRouterClient;
    healthMap?: Map<string, ModelHealthRecord>;
  }
): Promise<PipelineOutput> {
  const settings = params?.settings ?? loadSettings();
  const options = params?.options ?? {};
  const runId = options.runId ?? crypto.randomBytes(6).toString("hex");
  const runDir = path.join(settings.workDir, runId);
  const ckpt = params?.checkpoint ?? new FileCheckpointStore(runDir);

  if (options.resumeFromStep) {
    const cachedText = await ckpt.loadText("source.txt");
    if (cachedText) {
      const cachedKind = (await ckpt.loadText("source_kind.txt"))?.trim() || "pdf";
      return runTextPipeline(cachedText, {
        sourceKind: cachedKind,
        settings,
        options: { ...options, runId },
        onProgress: params?.onProgress,
        onStepTiming: params?.onStepTiming,
        checkpoint: ckpt,
        existingNotes: params?.existingNotes,
        existingQuiz: params?.existingQuiz,
        llm: params?.llm,
        healthMap: params?.healthMap,
      });
    }
  }

  params?.onProgress?.(`Extracting text from document: ${path.basename(docPath)}`);
  const extracted = await extractTextFromDocument(docPath, { forceKind: params?.forceKind });
  await ckpt.saveText("source_kind.txt", extracted.kind);
  return runTextPipeline(extracted.text, {
    sourceKind: extracted.kind,
    settings,
    options: { ...options, runId },
    onProgress: params?.onProgress,
    onStepTiming: params?.onStepTiming,
    checkpoint: ckpt,
    existingNotes: params?.existingNotes,
    existingQuiz: params?.existingQuiz,
    llm: params?.llm,
    healthMap: params?.healthMap,
  });
}

/**
 * ONE unified pipeline entry point using the content-based input router.
 */
export async function runRoutedPipeline(
  input: {
    sourceUrl?: string | null;
    filePath?: string | null;
    rawText?: string | null;
    mimeType?: string;
    originalName?: string;
  },
  params?: {
    settings?: WorkerSettings;
    options?: PipelineOptions;
    onProgress?: (msg: string) => void;
    onStepTiming?: (timing: StepTiming) => Promise<void> | void;
    onRouted?: (routed: { detectedType: string; chosenRoute: string }) => Promise<void> | void;
    checkpoint?: CheckpointAdapter;
    videoExtractor?: VideoExtractor;
    existingSegments?: TranscriptSegment[];
    existingNotes?: NotesBundle | null;
    existingQuiz?: { practiceQuestions: PracticeQuestionsPayload; quiz: QuizPayload } | null;
    quotaTracker?: GroqQuotaTracker;
    onQuotaPause?: (info: QuotaPauseInfo) => Promise<void> | void;
    onQuotaResume?: () => Promise<void> | void;
    onPieceSaved?: (segments: TranscriptSegment[], pieceIndex: number) => Promise<void> | void;
    llm?: OpenRouterClient;
    healthMap?: Map<string, ModelHealthRecord>;
  }
): Promise<PipelineOutput> {
  const settings = params?.settings ?? loadSettings();
  const options = { ...(params?.options ?? {}) };
  const runId = options.runId ?? crypto.randomBytes(6).toString("hex");
  const runDir = path.join(settings.workDir, runId);
  const ckpt = params?.checkpoint ?? new FileCheckpointStore(runDir);
  const routingTimings: StepTiming[] = [];

  if (options.resumeFromStep) {
    const cachedTranscript = await ckpt.loadJson<TranscriptResult>("transcript.json");
    if (cachedTranscript || (params?.existingSegments?.length ?? 0) > 0) {
      await params?.onRouted?.({ detectedType: "media", chosenRoute: "media" });
      return runAudioPipeline("", {
        settings,
        options: { ...options, runId },
        onProgress: params?.onProgress,
        onStepTiming: params?.onStepTiming,
        checkpoint: ckpt,
        existingSegments: params?.existingSegments,
        existingNotes: params?.existingNotes,
        existingQuiz: params?.existingQuiz,
        quotaTracker: params?.quotaTracker,
        onQuotaPause: params?.onQuotaPause,
        onQuotaResume: params?.onQuotaResume,
        onPieceSaved: params?.onPieceSaved,
        llm: params?.llm,
        healthMap: params?.healthMap,
      });
    }
    const cachedText = await ckpt.loadText("source.txt");
    if (cachedText) {
      const cachedKind = (await ckpt.loadText("source_kind.txt"))?.trim() || "text";
      await params?.onRouted?.({ detectedType: cachedKind, chosenRoute: "text" });
      return runTextPipeline(cachedText, {
        sourceKind: cachedKind,
        settings,
        options: { ...options, runId },
        onProgress: params?.onProgress,
        onStepTiming: params?.onStepTiming,
        checkpoint: ckpt,
        existingNotes: params?.existingNotes,
        existingQuiz: params?.existingQuiz,
        llm: params?.llm,
        healthMap: params?.healthMap,
      });
    }
  }

  const routed: RoutedInput = await runTimedStep(
    "input_routing",
    routingTimings,
    params?.onStepTiming,
    async () => {
      const res = await routeInput(input, ckpt.runDir, {
        videoExtractor: params?.videoExtractor,
      });
      return { value: res, status: "completed" };
    }
  );

  await params?.onRouted?.({
    detectedType: routed.detectedType,
    chosenRoute: routed.chosenRoute,
  });

  if (!options.title && routed.suggestedTitle) {
    options.title = routed.suggestedTitle;
  }

  let output: PipelineOutput;
  if (routed.route === "media") {
    output = await runAudioPipeline(routed.mediaPath, {
      settings,
      options: { ...options, runId },
      onProgress: params?.onProgress,
      onStepTiming: params?.onStepTiming,
      checkpoint: ckpt,
      existingSegments: params?.existingSegments,
      existingNotes: params?.existingNotes,
      existingQuiz: params?.existingQuiz,
      quotaTracker: params?.quotaTracker,
      onQuotaPause: params?.onQuotaPause,
      onQuotaResume: params?.onQuotaResume,
      onPieceSaved: params?.onPieceSaved,
      llm: params?.llm,
      healthMap: params?.healthMap,
    });
  } else {
    await ckpt.saveText("source_kind.txt", routed.sourceKind);
    output = await runTextPipeline(routed.text, {
      sourceKind: routed.sourceKind,
      settings,
      options: { ...options, runId },
      onProgress: params?.onProgress,
      onStepTiming: params?.onStepTiming,
      checkpoint: ckpt,
      existingNotes: params?.existingNotes,
      existingQuiz: params?.existingQuiz,
      llm: params?.llm,
      healthMap: params?.healthMap,
    });
  }

  return {
    ...output,
    stepTimings: [...routingTimings, ...output.stepTimings],
  };
}
