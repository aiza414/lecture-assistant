import fs from "node:fs";
import path from "node:path";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import {
  buildTableOfContents,
  normalizeLanguageHint,
  normalizeScriptPreference,
  type DifficultyFilter,
  type InputType,
  type LanguageHint,
  type ScriptPreference,
  type TranscriptSegment,
} from "@lecture-assistant/shared";
import { deleteCompletedLectureBucketFile } from "./cleanup.js";
import { loadSettings, type WorkerSettings } from "./config.js";
import type { ModelHealthRecord, OpenRouterClient } from "./llmClient.js";
import type { NotesBundle } from "./notes.js";
import {
  runRoutedPipeline,
  type PipelineOptions,
  type PipelineOutput,
  type PipelineStep,
  type StepTiming,
} from "./pipeline.js";
import { formatEtaHHMM, GroqQuotaTracker } from "./quota.js";
import { SupabaseCheckpointStore } from "./supabaseCheckpoint.js";
import type { PracticeQuestionsPayload, QuizPayload } from "@lecture-assistant/shared";

const workerModelHealthMap = new Map<string, ModelHealthRecord>();
const JOB_EXISTS_POLL_INTERVAL_MS = 5000;

export class JobDeletedError extends Error {
  constructor(jobId: string) {
    super(`Running job ${jobId} disappeared (deleted by user).`);
    this.name = "JobDeletedError";
  }
}

async function jobRowExists(supabase: SupabaseClient, jobId: string): Promise<boolean> {
  try {
    const query = supabase.from("jobs").select("id").eq("id", jobId);
    if (!query || typeof (query as { maybeSingle?: unknown }).maybeSingle !== "function") {
      return true;
    }
    const res = await query.maybeSingle();
    if (!res || res.error) {
      return true;
    }
    return Boolean(res.data);
  } catch {
    return true;
  }
}

function deleteJobTmpFiles(runDir: string): void {
  if (fs.existsSync(runDir)) {
    fs.rmSync(runDir, { recursive: true, force: true });
  }
}

async function handleDeletedJob(
  supabase: SupabaseClient,
  jobId: string,
  lectureId: string,
  runDir: string
): Promise<null> {
  const noticeMsg = `[NOTICE] Job ${jobId} row disappeared (deleted by user); stopping job cleanly and deleting temporary files.`;
  console.warn(`[Job ${jobId}] ${noticeMsg}`);
  try {
    await recordJobEvent(supabase, jobId, lectureId, "stopped", noticeMsg, "notice");
  } catch {
    // Ignore errors recording notice when job/lecture rows were deleted
  }
  deleteJobTmpFiles(runDir);
  return null;
}

export interface JobRow {
  id: string;
  lecture_id: string;
  status: "queued" | "running" | "waiting_quota" | "partial" | "completed" | "failed" | string;
  current_step: string;
  progress_pct: number;
  options: Record<string, unknown> | null;
  checkpoint_state?: { resume_at?: string; failed_step?: PipelineStep | string } | null;
  attempts: number;
}

export interface LectureRow {
  id: string;
  title: string;
  subject: string;
  language: LanguageHint;
  script_preference: ScriptPreference;
  input_type: InputType;
  source_url: string | null;
  storage_path: string | null;
  media_path?: string | null;
  media_deleted_at?: string | null;
  local_path: string | null;
  raw_text: string | null;
  technical_terms: string[] | null;
  reference_url: string | null;
  reference_text: string | null;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function inferStepProgress(message: string): { step: string; pct?: number } {
  const stepMatch = message.match(/^\[(\d+)\/(\d+)\]\s*(.*)$/);
  if (stepMatch) {
    const cur = Number(stepMatch[1]);
    const total = Number(stepMatch[2]);
    const pct = Math.min(95, Math.max(5, Math.round((cur / total) * 90)));
    return { step: stepMatch[3].slice(0, 120), pct };
  }
  return { step: message.slice(0, 120) };
}

async function recordJobEvent(
  supabase: SupabaseClient,
  jobId: string,
  lectureId: string,
  step: string,
  message: string,
  level: "info" | "notice" | "error" = "info",
  metadata?: Record<string, unknown>
): Promise<void> {
  await supabase.from("job_events").insert({
    job_id: jobId,
    lecture_id: lectureId,
    step,
    level,
    message,
    ...(metadata ? { metadata } : {}),
  });
}

async function updateJobStatus(
  supabase: SupabaseClient,
  jobId: string,
  patch: Record<string, unknown>
): Promise<void> {
  await supabase
    .from("jobs")
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq("id", jobId);
}

async function downloadFromStorage(
  supabase: SupabaseClient,
  bucket: string,
  storagePath: string,
  destDir: string
): Promise<string> {
  const { data, error } = await supabase.storage.from(bucket).download(storagePath);
  if (error || !data) {
    throw new Error(`Failed to download '${storagePath}' from Supabase bucket '${bucket}': ${error?.message}`);
  }
  fs.mkdirSync(destDir, { recursive: true });
  const fileName = path.basename(storagePath) || "uploaded_file";
  const destPath = path.join(destDir, fileName);
  const arrayBuf = await data.arrayBuffer();
  fs.writeFileSync(destPath, Buffer.from(arrayBuf));
  return destPath;
}

export async function processJob(
  supabase: SupabaseClient,
  job: JobRow,
  settings: WorkerSettings,
  quotaTracker?: GroqQuotaTracker,
  extra?: {
    llm?: OpenRouterClient;
    healthMap?: Map<string, ModelHealthRecord>;
  }
): Promise<PipelineOutput | null> {
  const runDir = path.join(settings.workDir, job.lecture_id);
  const { data: lectureData, error: lectureErr } = await supabase
    .from("lectures")
    .select("*")
    .eq("id", job.lecture_id)
    .single();

  if (lectureErr || !lectureData) {
    if (!(await jobRowExists(supabase, job.id))) {
      return await handleDeletedJob(supabase, job.id, job.lecture_id, runDir);
    }
    throw new Error(`Lecture ${job.lecture_id} not found: ${lectureErr?.message}`);
  }
  const lecture = lectureData as LectureRow;
  const jobOpts = (job.options ?? {}) as {
    num_questions?: number;
    difficulty?: DifficultyFilter;
    topic?: string;
  };
  const failedStepRaw = job.checkpoint_state?.failed_step;
  const resumeFromStep: PipelineStep | undefined =
    failedStepRaw === "classify_and_correct" ||
    failedStepRaw === "notes" ||
    failedStepRaw === "quiz" ||
    failedStepRaw === "verify"
      ? failedStepRaw
      : undefined;

  const ckpt = new SupabaseCheckpointStore(supabase, lecture.id, runDir);

  let jobDeleted = false;
  const assertJobExists = async (): Promise<void> => {
    if (jobDeleted) {
      throw new JobDeletedError(job.id);
    }
    const exists = await jobRowExists(supabase, job.id);
    if (!exists) {
      jobDeleted = true;
      throw new JobDeletedError(job.id);
    }
  };

  const pipelineOpts: PipelineOptions = {
    runId: lecture.id,
    title: lecture.title,
    subject: lecture.subject,
    language: normalizeLanguageHint(lecture.language),
    scriptPreference: normalizeScriptPreference(lecture.script_preference),
    technicalTerms: Array.isArray(lecture.technical_terms) ? lecture.technical_terms : [],
    referenceUrl: lecture.reference_url ?? undefined,
    referenceText: lecture.reference_text ?? undefined,
    numQuestions: Number(jobOpts.num_questions ?? 6),
    difficulty: jobOpts.difficulty ?? "mixed",
    topic: jobOpts.topic,
    resumeFromStep,
  };

  const onStepTiming = async (timing: StepTiming) => {
    await assertJobExists();
    await recordJobEvent(
      supabase,
      job.id,
      lecture.id,
      `timing:${timing.step}`,
      `Step '${timing.step}' ${timing.status} in ${(timing.durationMs / 1000).toFixed(2)}s.`,
      timing.status === "failed" ? "error" : "info",
      { step_name: timing.step, duration_ms: timing.durationMs, step_status: timing.status }
    );
  };

  const onProgress = (msg: string) => {
    if (jobDeleted) {
      throw new JobDeletedError(job.id);
    }
    console.log(`[Job ${job.id}] ${msg}`);
    const level = msg.startsWith("[NOTICE]") ? "notice" : "info";
    const { step, pct } = inferStepProgress(msg);
    void recordJobEvent(supabase, job.id, lecture.id, step, msg, level);
    if (pct !== undefined) {
      void (async () => {
        if (!(await jobRowExists(supabase, job.id))) {
          jobDeleted = true;
          return;
        }
        await updateJobStatus(supabase, job.id, { current_step: step, progress_pct: pct });
      })();
    }
  };

  if (!(await jobRowExists(supabase, job.id))) {
    return await handleDeletedJob(supabase, job.id, lecture.id, runDir);
  }

  await updateJobStatus(supabase, job.id, {
    status: "running",
    current_step: "starting",
    progress_pct: 2,
    started_at: new Date().toISOString(),
    error_message: null,
    attempts: (job.attempts ?? 0) + 1,
  });
  await recordJobEvent(supabase, job.id, lecture.id, "starting", `Worker claimed job (attempt ${(job.attempts ?? 0) + 1}).`);

  const tracker =
    quotaTracker ??
    new GroqQuotaTracker({
      hourlyLimitSec: settings.groqHourlyAudioSec,
      persistPath: path.join(settings.workDir, "groq_quota_usage.json"),
    });

  const { data: savedSegData } = await supabase
    .from("transcript_segments")
    .select("*")
    .eq("lecture_id", lecture.id)
    .order("segment_index", { ascending: true });

  const existingSegments: TranscriptSegment[] = ((savedSegData ?? []) as Array<Record<string, unknown>>).map(
    (row, idx) => ({
      index: Number(row.segment_index ?? idx),
      start_sec: Number(row.start_sec ?? 0),
      end_sec: Number(row.end_sec ?? 0),
      text: String(row.text ?? ""),
      original_text: typeof row.original_text === "string" ? row.original_text : undefined,
      correction_confidence:
        typeof row.correction_confidence === "number" ? row.correction_confidence : undefined,
      classification: (row.classification as TranscriptSegment["classification"]) ?? "lecture_content",
      is_important_callout: Boolean(row.is_important_callout),
      flags: Array.isArray(row.flags) ? (row.flags as string[]) : [],
      is_silence_gap: Boolean(row.is_silence_gap),
      whisper_model: typeof row.whisper_model === "string" ? row.whisper_model : undefined,
    })
  );

  const onPieceSaved = async (pieceSegments: TranscriptSegment[], pieceIndex: number) => {
    await assertJobExists();
    const batch = pieceSegments.map((s, localIdx) => ({
      lecture_id: lecture.id,
      segment_index: pieceIndex * 1000 + localIdx,
      start_sec: s.start_sec,
      end_sec: s.end_sec,
      text: s.text,
      original_text: s.original_text ?? s.text,
      correction_confidence: s.correction_confidence ?? null,
      classification: s.classification,
      is_important_callout: s.is_important_callout,
      flags: s.flags,
      is_silence_gap: s.is_silence_gap,
      whisper_model: s.whisper_model ?? null,
    }));
    const { error } = await supabase
      .from("transcript_segments")
      .upsert(batch, { onConflict: "lecture_id,segment_index" });
    if (error) {
      console.warn(`[Job ${job.id}] Warning saving piece ${pieceIndex} segments: ${error.message}`);
    }
  };

  const onQuotaPause = async ({ resumeAt, reason }: { resumeAt: Date; reason: string }) => {
    await assertJobExists();
    const etaHHMM = formatEtaHHMM(resumeAt);
    const resumeIso = resumeAt.toISOString();
    const message = `Waiting for quota, resumes at ${etaHHMM} (${reason}).`;
    await updateJobStatus(supabase, job.id, {
      status: "waiting_quota",
      current_step: `waiting_quota:${resumeIso}`,
      checkpoint_state: { resume_at: resumeIso },
    });
    await recordJobEvent(supabase, job.id, lecture.id, "waiting_quota", message, "notice", {
      resume_at: resumeIso,
      eta_hhmm: etaHHMM,
    });
  };

  const onQuotaResume = async () => {
    await assertJobExists();
    await updateJobStatus(supabase, job.id, {
      status: "running",
      current_step: "resuming_transcription",
      checkpoint_state: {},
    });
    await recordJobEvent(
      supabase,
      job.id,
      lecture.id,
      "running",
      "Groq quota window reset; resuming transcription."
    );
  };

  let existingNotes: NotesBundle | null = null;
  let existingQuiz: { practiceQuestions: PracticeQuestionsPayload; quiz: QuizPayload } | null = null;
  if (resumeFromStep === "quiz" || resumeFromStep === "verify") {
    const { data: notesRow } = await supabase
      .from("notes")
      .select("*")
      .eq("lecture_id", lecture.id)
      .maybeSingle();
    if (notesRow && typeof notesRow.notes_markdown === "string") {
      existingNotes = {
        title: lecture.title,
        notesMarkdown: notesRow.notes_markdown,
        glossary: Array.isArray(notesRow.glossary) ? notesRow.glossary : [],
        chunkRecords: Array.isArray(notesRow.chunk_records) ? notesRow.chunk_records : [],
        excludedMarkdown: typeof notesRow.excluded_markdown === "string" ? notesRow.excluded_markdown : "",
      };
    }
    if (resumeFromStep === "verify") {
      const { data: quizRows } = await supabase
        .from("quizzes")
        .select("*")
        .eq("lecture_id", lecture.id)
        .order("created_at", { ascending: false })
        .limit(1);
      const qRow = Array.isArray(quizRows) ? quizRows[0] : undefined;
      if (qRow?.quiz_payload) {
        existingQuiz = {
          practiceQuestions: {
            questions: Array.isArray(qRow.practice_questions) ? qRow.practice_questions : [],
          },
          quiz: qRow.quiz_payload as QuizPayload,
        };
      }
    }
  }

  const sharedPipelineCallbacks = {
    onProgress,
    onStepTiming,
    checkpoint: ckpt,
    existingNotes,
    existingQuiz,
    llm: extra?.llm,
    healthMap: extra?.healthMap ?? workerModelHealthMap,
  };

  const quotaCallbacks = {
    existingSegments,
    quotaTracker: tracker,
    onQuotaPause,
    onQuotaResume,
    onPieceSaved,
  };

  const onRouted = async (routed: { detectedType: string; chosenRoute: string }) => {
    await assertJobExists();
    await recordJobEvent(
      supabase,
      job.id,
      lecture.id,
      "input_routed",
      `Detected input type '${routed.detectedType}'; routed via '${routed.chosenRoute}'.`,
      "info",
      {
        input_type: lecture.input_type,
        detected_type: routed.detectedType,
        chosen_route: routed.chosenRoute,
      }
    );
  };

  try {
    let routedInput: {
      sourceUrl?: string | null;
      filePath?: string | null;
      rawText?: string | null;
    };

    if (lecture.input_type === "url") {
      if (!lecture.source_url) throw new Error("Lecture input_type is 'url' but source_url is empty.");
      routedInput = { sourceUrl: lecture.source_url };
    } else if (lecture.input_type === "upload" || lecture.input_type === "document") {
      const bucketPath = lecture.storage_path || lecture.media_path;
      if (!bucketPath) {
        throw new Error(`Lecture input_type is '${lecture.input_type}' but storage_path is empty.`);
      }
      const hasSavedCheckpoint =
        (await ckpt.exists("transcript.json")) ||
        (await ckpt.exists("source.txt")) ||
        (Boolean(resumeFromStep) && existingSegments.length > 0);
      if (hasSavedCheckpoint) {
        routedInput = { filePath: bucketPath };
      } else {
        const inputDir = path.join(runDir, "input");
        const localDownloaded = path.join(inputDir, path.basename(bucketPath));
        const filePath = fs.existsSync(localDownloaded)
          ? localDownloaded
          : await downloadFromStorage(supabase, settings.supabaseBucket, bucketPath, inputDir);
        routedInput = { filePath };
      }
    } else if (lecture.input_type === "local_path") {
      if (!lecture.local_path) {
        throw new Error("Lecture input_type is 'local_path' but local_path is empty.");
      }
      routedInput = { filePath: lecture.local_path };
    } else if (lecture.input_type === "text") {
      if (!lecture.raw_text?.trim()) {
        throw new Error("Lecture input_type is 'text' but raw_text is empty.");
      }
      routedInput = { rawText: lecture.raw_text };
    } else {
      throw new Error(`Unsupported input_type: ${String(lecture.input_type)}`);
    }

    let checkingJob = false;
    const watchTimer = setInterval(() => {
      if (jobDeleted || checkingJob) return;
      checkingJob = true;
      void jobRowExists(supabase, job.id)
        .then((exists) => {
          if (!exists) {
            jobDeleted = true;
          }
        })
        .finally(() => {
          checkingJob = false;
        });
    }, JOB_EXISTS_POLL_INTERVAL_MS);
    watchTimer.unref?.();

    let output: PipelineOutput;
    try {
      output = await runRoutedPipeline(routedInput, {
        settings,
        options: pipelineOpts,
        onRouted,
        ...sharedPipelineCallbacks,
        ...quotaCallbacks,
      });
    } finally {
      clearInterval(watchTimer);
    }

    await assertJobExists();

    await updateJobStatus(supabase, job.id, { current_step: "saving_results", progress_pct: 96 });

    // Persist transcript segments if present (even for partial jobs)
    if (output.transcript && output.transcript.segments.length > 0) {
      const segRows = output.transcript.segments.map((s) => ({
        lecture_id: lecture.id,
        segment_index: s.index,
        start_sec: s.start_sec,
        end_sec: s.end_sec,
        text: s.text,
        original_text: s.original_text ?? s.text,
        correction_confidence: s.correction_confidence ?? null,
        classification: s.classification,
        is_important_callout: s.is_important_callout,
        flags: s.flags,
        is_silence_gap: s.is_silence_gap,
        whisper_model: s.whisper_model ?? null,
      }));

      for (let i = 0; i < segRows.length; i += 200) {
        const batch = segRows.slice(i, i + 200);
        const { error } = await supabase
          .from("transcript_segments")
          .upsert(batch, { onConflict: "lecture_id,segment_index" });
        if (error) throw new Error(`Failed saving transcript_segments: ${error.message}`);
      }
      await supabase
        .from("transcript_segments")
        .delete()
        .eq("lecture_id", lecture.id)
        .gte("segment_index", segRows.length);
    }

    // Persist notes + glossary + verification report when notes were produced
    if (output.notes) {
      const tocMarkdown = buildTableOfContents(output.notes.notesMarkdown);
      const { error: notesErr } = await supabase.from("notes").upsert(
        {
          lecture_id: lecture.id,
          notes_markdown: output.notes.notesMarkdown,
          toc_markdown: tocMarkdown,
          excluded_markdown: output.notes.excludedMarkdown,
          glossary: output.notes.glossary,
          chunk_records: output.notes.chunkRecords,
          verification_report: output.verification ?? {},
          updated_at: new Date().toISOString(),
        },
        { onConflict: "lecture_id" }
      );
      if (notesErr) throw new Error(`Failed saving notes: ${notesErr.message}`);
    }

    // Persist practice questions & quiz when generated
    if (output.quiz && output.practiceQuestions) {
      const { error: quizErr } = await supabase.from("quizzes").insert({
        lecture_id: lecture.id,
        title: output.quiz.title,
        difficulty_filter: output.quiz.difficulty_filter,
        topic_filter: output.quiz.topic_filter ?? null,
        practice_questions: output.practiceQuestions.questions,
        quiz_payload: output.quiz,
      });
      if (quizErr) throw new Error(`Failed saving quiz: ${quizErr.message}`);
    }

    // Update lecture summary fields
    await supabase
      .from("lectures")
      .update({
        term_hints: output.termHints,
        source_kind: output.sourceKind,
        whisper_models: output.transcript?.modelsUsed ?? [],
        has_missing_visual_cue: output.transcript?.hasMissingVisualCue ?? false,
        notices: output.notices,
        updated_at: new Date().toISOString(),
      })
      .eq("id", lecture.id);

    // Persist model health summary in job_events
    if (output.modelHealth && output.modelHealth.length > 0) {
      const summaryLine = output.modelHealth
        .map((m) => `${m.key}=${m.healthy ? "healthy" : "unhealthy"}`)
        .join(", ");
      await recordJobEvent(
        supabase,
        job.id,
        lecture.id,
        "llm_health",
        `Model health summary: ${summaryLine}`,
        "info",
        { model_health: output.modelHealth }
      );
    }

    if (output.partial) {
      const failedStep = output.failedStep ?? "notes";
      const reason = output.failureReason ?? "LLM stage failed; transcript saved.";
      await recordJobEvent(
        supabase,
        job.id,
        lecture.id,
        failedStep,
        `Partial completion: step '${failedStep}' failed (${reason}). Transcript saved.`,
        "error",
        { failed_step: failedStep }
      );
      await updateJobStatus(supabase, job.id, {
        status: "partial",
        current_step: `partial:${failedStep}`,
        error_message: reason,
        checkpoint_state: { failed_step: failedStep },
      });
      return output;
    }

    await assertJobExists();

    await updateJobStatus(supabase, job.id, {
      status: "completed",
      current_step: "completed",
      progress_pct: 100,
      checkpoint_state: {},
      completed_at: new Date().toISOString(),
    });
    await recordJobEvent(supabase, job.id, lecture.id, "completed", "Lecture processing completed.");

    if (settings.mediaRetention === "delete") {
      await deleteCompletedLectureBucketFile(supabase, settings.supabaseBucket, lecture);
      deleteJobTmpFiles(runDir);
    }

    return output;
  } catch (err) {
    if (err instanceof JobDeletedError || jobDeleted || !(await jobRowExists(supabase, job.id))) {
      return await handleDeletedJob(supabase, job.id, lecture.id, runDir);
    }
    const errMsg = err instanceof Error ? err.message : String(err);
    console.error("FULL ERROR:", err, "\nCAUSE:", (err as any)?.cause);
    console.error(`[Job ${job.id}] Failed: ${errMsg}`);
    await recordJobEvent(supabase, job.id, lecture.id, "failed", errMsg, "error");
    await updateJobStatus(supabase, job.id, {
      status: "failed",
      current_step: "failed",
      error_message: errMsg,
    });
    throw err;
  }
}

export async function pollOnce(
  supabase: SupabaseClient,
  settings: WorkerSettings,
  quotaTracker?: GroqQuotaTracker
): Promise<boolean> {
  const { data: queuedJobs, error } = await supabase
    .from("jobs")
    .select("*")
    .in("status", ["queued", "waiting_quota"])
    .order("created_at", { ascending: true })
    .limit(10);

  if (error) {
    console.error(`[Worker] Poll error: ${error.message}`);
    return false;
  }

  if (!queuedJobs || queuedJobs.length === 0) {
    return false;
  }

  const now = Date.now();
  const readyJob = (queuedJobs as JobRow[]).find((j) => {
    if (j.status !== "waiting_quota") return true;
    const resumeIso = j.checkpoint_state?.resume_at;
    if (!resumeIso) return true;
    const resumeMs = Date.parse(resumeIso);
    return !Number.isFinite(resumeMs) || resumeMs <= now;
  });

  if (!readyJob) {
    return false;
  }

  try {
    await processJob(supabase, readyJob, settings, quotaTracker);
  } catch {
    // Error already recorded on job row and job_events
  }
  return true;
}

async function main(): Promise<void> {
  const settings = loadSettings();
  if (!settings.supabaseUrl || !settings.supabaseServiceRoleKey) {
    console.error("SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set in .env to run the worker.");
    process.exit(1);
  }

  const supabase = createClient(settings.supabaseUrl, settings.supabaseServiceRoleKey, {
    auth: { persistSession: false },
  });

  const quotaTracker = new GroqQuotaTracker({
    hourlyLimitSec: settings.groqHourlyAudioSec,
    persistPath: path.join(settings.workDir, "groq_quota_usage.json"),
  });

  console.log(`Lecture Assistant worker started. Polling Supabase every 4s (bucket='${settings.supabaseBucket}')...`);
  let stopping = false;
  process.on("SIGINT", () => {
    console.log("\nShutting down worker gracefully...");
    stopping = true;
  });

  while (!stopping) {
    const worked = await pollOnce(supabase, settings, quotaTracker);
    if (!worked && !stopping) {
      await sleep(4000);
    }
  }
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]).endsWith("worker.ts");
if (isEntrypoint) {
  main().catch((err) => {
    console.error("Worker fatal error:", err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
