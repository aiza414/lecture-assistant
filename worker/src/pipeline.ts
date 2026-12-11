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
import { classifySegments } from "./classify.js";
import { loadSettings, type WorkerSettings } from "./config.js";
import { correctTranscriptWindows, extractLectureTermHints } from "./contextAdapt.js";
import { extractTextFromDocument } from "./documents.js";
import { resolveUrlInput, type VideoExtractor } from "./inputRouter.js";
import { OpenRouterClient } from "./llmClient.js";
import { generateNotesMapReduce, type NotesBundle } from "./notes.js";
import { generatePracticeQuestions, generateQuiz } from "./quiz.js";
import type { GroqQuotaTracker } from "./quota.js";
import { transcribePieces, type QuotaPauseInfo, type TranscriptResult } from "./transcribe.js";
import { verifyGroundingInBatches } from "./verify.js";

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
}

export interface PipelineOutput {
  runId: string;
  runDir: string;
  sourceKind: string;
  sourceText: string;
  termHints: string[];
  notes: NotesBundle;
  practiceQuestions: PracticeQuestionsPayload;
  quiz: QuizPayload;
  verification: VerificationReport;
  notices: string[];
  transcript: TranscriptResult | null;
}

function buildLlm(
  settings: WorkerSettings,
  notices: string[],
  onProgress?: (msg: string) => void
): OpenRouterClient {
  return new OpenRouterClient({
    apiKey: settings.openrouterApiKey,
    primaryModel: settings.openrouterModel,
    fallbackModel: settings.openrouterFallbackModel,
    minIntervalMs: settings.llmMinIntervalMs,
    maxRetries: settings.llmMaxRetries,
    onNotice: (msg) => {
      notices.push(msg);
      onProgress?.(`[NOTICE] ${msg}`);
    },
  });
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
  llm?: OpenRouterClient;
  onProgress?: (msg: string) => void;
  stepOffset: number;
  totalSteps: number;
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
    onProgress,
    stepOffset,
    totalSteps,
  } = params;

  const llm = params.llm ?? buildLlm(settings, notices, onProgress);

  onProgress?.(`[${stepOffset + 1}/${totalSteps}] Generating detailed study notes & glossary...`);
  const notes = await generateNotesMapReduce(chunks, llm, {
    checkpoint: ckpt,
    lectureTitle: options.title ?? "Lecture Study Notes",
    subject: options.subject ?? "",
    language: options.language ?? "mixed",
    technicalTerms: termHints,
    sourceKind,
    excludedSegments,
    hasMissingVisualCue,
    onProgress,
  });

  onProgress?.(
    `[${stepOffset + 2}/${totalSteps}] Generating practice questions & interactive quiz from finished notes...`
  );
  const numQuestions = Math.max(3, Math.min(options.numQuestions ?? 6, 15));
  const practiceQuestions = await generatePracticeQuestions(notes.notesMarkdown, llm, {
    checkpoint: ckpt,
    numQuestions: Math.min(numQuestions, 8),
    difficulty: options.difficulty ?? "mixed",
    topic: options.topic,
  });

  const quiz = await generateQuiz(notes.notesMarkdown, llm, {
    checkpoint: ckpt,
    numQuestions,
    difficulty: options.difficulty ?? "mixed",
    topic: options.topic,
  });

  onProgress?.(`[${stepOffset + 3}/${totalSteps}] Verifying notes, glossary, and quiz grounding in batches...`);
  const verification = await verifyGroundingInBatches(
    sourceText,
    notes.notesMarkdown,
    notes.glossary,
    quiz,
    llm,
    {
      checkpoint: ckpt,
      onProgress,
    }
  );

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
  };
}

export async function runAudioPipeline(
  mediaPath: string,
  params?: {
    settings?: WorkerSettings;
    options?: PipelineOptions;
    onProgress?: (msg: string) => void;
    checkpoint?: CheckpointAdapter;
    existingSegments?: TranscriptSegment[];
    quotaTracker?: GroqQuotaTracker;
    onQuotaPause?: (info: QuotaPauseInfo) => Promise<void> | void;
    onQuotaResume?: () => Promise<void> | void;
    onPieceSaved?: (segments: TranscriptSegment[], pieceIndex: number) => Promise<void> | void;
  }
): Promise<PipelineOutput> {
  const settings = params?.settings ?? loadSettings();
  const options = params?.options ?? {};
  const runId = options.runId ?? crypto.randomBytes(6).toString("hex");
  const runDir = path.join(settings.workDir, runId);
  const ckpt = params?.checkpoint ?? new FileCheckpointStore(runDir);
  const notices: string[] = [];
  const onProgress = params?.onProgress;
  const llm = buildLlm(settings, notices, onProgress);

  onProgress?.(`[1/8] Context Pass 1: Extracting lecture technical term hints...`);
  const refText = await resolveReferenceText(options, ckpt.runDir, notices, onProgress);
  const termHints = await extractLectureTermHints({
    title: options.title,
    subject: options.subject,
    referenceText: refText,
    userTerms: options.technicalTerms,
    llm,
    checkpoint: ckpt,
  });
  onProgress?.(`Prepared ${termHints.length} lecture term hint(s).`);

  onProgress?.(`[2/8] Probing media, extracting 16 kHz mono audio, and detecting speech regions...`);
  let prepared = await ckpt.loadJson<PreparedAudio>("prepared_audio.json");
  const piecesExist =
    prepared !== null && prepared.pieces.every((p) => fs.existsSync(p.path));
  if (prepared && piecesExist) {
    onProgress?.(
      `Resumed ${prepared.pieces.length} speech piece(s) and ${prepared.silenceGaps.length} long silence gap(s).`
    );
  } else {
    prepared = await prepareSpeechAudio(mediaPath, ckpt.runDir, {
      noiseDb: settings.silenceNoiseDb,
      minSilenceDurationSec: settings.silenceMinDurationSec,
      maxPieceSec: settings.maxSpeechPieceSec,
      longGapThresholdSec: settings.longGapThresholdSec,
    });
    await ckpt.saveJson("prepared_audio.json", prepared);
    onProgress?.(
      `Prepared ${prepared.pieces.length} speech piece(s) (<= ${settings.maxSpeechPieceSec}s) and ${prepared.silenceGaps.length} silence gap(s) > ${settings.longGapThresholdSec}s.`
    );
  }

  onProgress?.(`[3/8] Context Pass 2: Transcribing speech pieces with Groq Whisper...`);
  const transcript = await transcribePieces(prepared.pieces, prepared.silenceGaps, settings, {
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
  onProgress?.(
    `Transcription complete (${transcript.segments.length} segment(s); models: ${
      transcript.modelsUsed.join(", ") || "none (silence only)"
    }).`
  );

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
    };
  }

  onProgress?.(`[4/8] Context Pass 3: Applying high-confidence windowed transcript corrections...`);
  const correctedSegments = await correctTranscriptWindows(transcript.segments, termHints, llm, {
    checkpoint: ckpt,
    onProgress,
  });
  transcript.segments = correctedSegments;
  transcript.fullText = correctedSegments
    .map((s) => (s.is_silence_gap ? s.text : `[${formatTimestamp(s.start_sec)}] ${s.text}`))
    .join("\n");

  onProgress?.(`[5/8] Classifying segments (lecture content vs administrative / off-topic / unclear)...`);
  const classified = await classifySegments(correctedSegments, llm, {
    checkpoint: ckpt,
    onProgress,
  });

  onProgress?.(`[6/8] Chunking lecture transcript at pauses and topic boundaries...`);
  let chunks = await ckpt.loadJson<TextChunk[]>("chunks.json");
  if (!chunks) {
    chunks = chunkTranscript(classified.includedSegments, {
      minWords: options.minChunkWords ?? 1500,
      targetWords: options.targetChunkWords ?? 2200,
      maxWords: options.maxChunkWords ?? 3000,
    });
    await ckpt.saveJson("chunks.json", chunks);
  }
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
    stepOffset: 5,
    totalSteps: 8,
  });
}

export async function runTextPipeline(
  rawText: string,
  params?: {
    sourceKind?: string;
    settings?: WorkerSettings;
    options?: PipelineOptions;
    onProgress?: (msg: string) => void;
    checkpoint?: CheckpointAdapter;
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
  const onProgress = params?.onProgress;
  const llm = buildLlm(settings, notices, onProgress);

  await ckpt.saveText("source.txt", cleaned);

  onProgress?.(`[1/5] Context Pass 1: Extracting lecture term hints...`);
  const refText = await resolveReferenceText(options, ckpt.runDir, notices, onProgress);
  const termHints = await extractLectureTermHints({
    title: options.title,
    subject: options.subject,
    referenceText: refText || cleaned.slice(0, 4000),
    userTerms: options.technicalTerms,
    llm,
    checkpoint: ckpt,
  });

  onProgress?.(`[2/5] Chunking text at topic/paragraph boundaries...`);
  let chunks = await ckpt.loadJson<TextChunk[]>("chunks.json");
  if (!chunks) {
    chunks = chunkPlainText(cleaned, {
      minWords: options.minChunkWords ?? 1500,
      targetWords: options.targetChunkWords ?? 2200,
      maxWords: options.maxChunkWords ?? 3000,
    });
    await ckpt.saveJson("chunks.json", chunks);
  }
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
    stepOffset: 2,
    totalSteps: 5,
  });
}

export async function runUrlPipeline(
  url: string,
  params?: {
    settings?: WorkerSettings;
    options?: PipelineOptions;
    onProgress?: (msg: string) => void;
    checkpoint?: CheckpointAdapter;
    videoExtractor?: VideoExtractor;
    existingSegments?: TranscriptSegment[];
    quotaTracker?: GroqQuotaTracker;
    onQuotaPause?: (info: QuotaPauseInfo) => Promise<void> | void;
    onQuotaResume?: () => Promise<void> | void;
    onPieceSaved?: (segments: TranscriptSegment[], pieceIndex: number) => Promise<void> | void;
  }
): Promise<PipelineOutput> {
  const settings = params?.settings ?? loadSettings();
  const options = { ...(params?.options ?? {}) };
  const runId = options.runId ?? crypto.randomBytes(6).toString("hex");
  const runDir = path.join(settings.workDir, runId);
  const ckpt = params?.checkpoint ?? new FileCheckpointStore(runDir);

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
      checkpoint: ckpt,
      existingSegments: params?.existingSegments,
      quotaTracker: params?.quotaTracker,
      onQuotaPause: params?.onQuotaPause,
      onQuotaResume: params?.onQuotaResume,
      onPieceSaved: params?.onPieceSaved,
    });
  }

  return runTextPipeline(resolved.text, {
    sourceKind: "article",
    settings,
    options: { ...options, runId },
    onProgress: params?.onProgress,
    checkpoint: ckpt,
  });
}

export async function runDocumentPipeline(
  docPath: string,
  params?: {
    settings?: WorkerSettings;
    options?: PipelineOptions;
    onProgress?: (msg: string) => void;
    checkpoint?: CheckpointAdapter;
  }
): Promise<PipelineOutput> {
  params?.onProgress?.(`Extracting text from document: ${path.basename(docPath)}`);
  const extracted = await extractTextFromDocument(docPath);
  return runTextPipeline(extracted.text, {
    sourceKind: extracted.kind,
    settings: params?.settings,
    options: params?.options,
    onProgress: params?.onProgress,
    checkpoint: params?.checkpoint,
  });
}
