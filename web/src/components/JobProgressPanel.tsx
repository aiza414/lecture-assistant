"use client";

import Link from "next/link";
import { AlertCircle, CheckCircle2, Clock, Loader2, RotateCcw, Upload } from "lucide-react";
import { friendlyError } from "../lib/friendlyError";
import type { JobEventRow, JobRow } from "@/lib/types";

interface JobProgressPanelProps {
  job: JobRow | null;
  events: JobEventRow[];
  retrying: boolean;
  onRetry: () => void;
  hasNotes?: boolean;
  hasSegments?: boolean;
}

function formatEtaTime(isoOrDate: string): string | null {
  const parsed = new Date(isoOrDate);
  if (Number.isNaN(parsed.getTime())) return null;
  const hh = String(parsed.getHours()).padStart(2, "0");
  const mm = String(parsed.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function getJobStatusDisplay(
  job: JobRow,
  events: JobEventRow[] = []
): {
  kind: "queued" | "waiting_quota" | "partial" | "completed" | "failed" | "processing";
  title: string;
} {
  if (job.status === "completed") {
    return { kind: "completed", title: "Study pack ready" };
  }
  if (job.status === "partial") {
    const failedStep =
      job.checkpoint_state?.failed_step ||
      (job.current_step.startsWith("partial:") ? job.current_step.slice("partial:".length) : "");
    return {
      kind: "partial",
      title: failedStep
        ? `Partial: transcript saved (${failedStep} failed)`
        : "Partial: transcript saved",
    };
  }
  if (job.status === "failed") {
    return { kind: "failed", title: "Processing failed (checkpoints saved)" };
  }
  if (job.status === "queued") {
    return { kind: "queued", title: "Queued for local worker..." };
  }
  if (job.status === "waiting_quota") {
    let eta: string | null = null;
    if (job.checkpoint_state?.resume_at) {
      eta = formatEtaTime(job.checkpoint_state.resume_at);
    }
    if (!eta && job.current_step.startsWith("waiting_quota:")) {
      eta = formatEtaTime(job.current_step.slice("waiting_quota:".length));
    }
    if (!eta) {
      const quotaEv = [...events].reverse().find((ev) => ev.step === "waiting_quota");
      if (quotaEv?.metadata?.eta_hhmm) {
        eta = quotaEv.metadata.eta_hhmm;
      } else if (quotaEv?.metadata?.resume_at) {
        eta = formatEtaTime(quotaEv.metadata.resume_at);
      } else if (quotaEv?.message) {
        const m = quotaEv.message.match(/resumes at (\d{2}:\d{2})/i);
        if (m) eta = m[1];
      }
    }
    return {
      kind: "waiting_quota",
      title: eta ? `Waiting for quota, resumes at ${eta}` : "Waiting for quota, resumes soon",
    };
  }
  // Treat "running" and any unknown status as "processing" instead of crashing
  return {
    kind: "processing",
    title: job.current_step ? `Processing: ${job.current_step}` : "Processing",
  };
}

function EventLogList({ events, className }: { events: JobEventRow[]; className: string }) {
  return (
    <div className={className}>
      {events.map((ev) => (
        <div
          key={ev.id}
          className={`flex items-start gap-2 ${
            ev.level === "error"
              ? "text-red-700"
              : ev.level === "notice"
              ? "text-amber-700"
              : "text-slate-700"
          }`}
        >
          <span className="shrink-0 text-slate-400">
            {new Date(ev.created_at).toLocaleTimeString()}
          </span>
          <span className="break-words">{ev.message}</span>
        </div>
      ))}
    </div>
  );
}

export function JobProgressPanel({
  job,
  events,
  retrying,
  onRetry,
  hasNotes = false,
  hasSegments = false,
}: JobProgressPanelProps) {
  if (!job) {
    return (
      <div className="rounded-xl border border-slate-200 bg-white p-5 text-sm text-slate-600">
        No job record found for this lecture.
      </div>
    );
  }

  const display = getJobStatusDisplay(job, events);
  const isProcessing = display.kind === "processing" || display.kind === "queued";
  const isWaitingQuota = display.kind === "waiting_quota";
  const isPartial = display.kind === "partial";
  const isFailed = display.kind === "failed";
  const isDone = display.kind === "completed";

  const friendly = isFailed || isPartial ? friendlyError(job.error_message) : null;
  const showRetry = Boolean(
    (isFailed || isPartial) && (friendly?.retryable || (isPartial && !job.error_message))
  );
  const showUploadNew = Boolean((isFailed || isPartial) && !showRetry && friendly?.suggestUpload);
  const failedStep =
    job.checkpoint_state?.failed_step ||
    (job.current_step.startsWith("partial:") ? job.current_step.slice("partial:".length) : "");
  const notesAvailable =
    hasNotes ||
    failedStep.toLowerCase().includes("quiz") ||
    (job.error_message ?? "").toLowerCase().includes("practicequestions");

  return (
    <div className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-2.5">
          {isProcessing && (
            <Loader2 className="h-5 w-5 animate-spin text-blue-600" />
          )}
          {isWaitingQuota && <Clock className="h-5 w-5 text-amber-600" />}
          {isPartial && <AlertCircle className="h-5 w-5 text-amber-600" />}
          {isDone && <CheckCircle2 className="h-5 w-5 text-emerald-600" />}
          {isFailed && <AlertCircle className="h-5 w-5 text-red-600" />}
          <div>
            <div className="text-sm font-semibold text-slate-900">{display.title}</div>
            <div className="text-xs text-slate-500">
              Attempt #{Math.max(1, job.attempts)} · Progress: {job.progress_pct}%
            </div>
          </div>
        </div>

        <div className="flex items-center gap-2">
          {showRetry && (
            <button
              type="button"
              disabled={retrying}
              onClick={onRetry}
              className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span>
                {retrying ? "Re-queueing..." : isPartial ? "Retry notes" : "Resume / Retry Job"}
              </span>
            </button>
          )}
          {showUploadNew && (
            <Link
              href="/"
              className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-blue-700"
            >
              <Upload className="h-3.5 w-3.5" />
              <span>Upload a new file</span>
            </Link>
          )}
        </div>
      </div>

      <div className="h-2 w-full overflow-hidden rounded-full bg-slate-100">
        <div
          className={`h-full rounded-full transition-all duration-300 ${
            isFailed
              ? "bg-red-500"
              : isDone
              ? "bg-emerald-500"
              : isWaitingQuota || isPartial
              ? "bg-amber-500"
              : "bg-blue-600"
          }`}
          style={{ width: `${Math.max(isProcessing || isWaitingQuota ? 4 : 0, job.progress_pct)}%` }}
        />
      </div>

      {(isFailed || isPartial) && friendly && (
        <div
          className={`space-y-1.5 rounded-lg border px-3.5 py-3 text-xs ${
            isPartial
              ? "border-amber-200 bg-amber-50 text-amber-900"
              : "border-red-200 bg-red-50 text-red-800"
          }`}
        >
          <p className="font-bold">{friendly.title}</p>
          <p>{friendly.explanation}</p>
          <p>{friendly.action}</p>
          {isPartial && (
            <p className="pt-1 font-medium">
              {notesAvailable
                ? "Saved so far: transcript, notes, and glossary are available even if the quiz failed."
                : hasSegments
                ? "Saved so far: your transcript is saved (notes and glossary remain available whenever completed before a quiz failure)."
                : "Saved so far: partial results are saved (notes and glossary are available even if the quiz failed)."}
            </p>
          )}
        </div>
      )}

      {isWaitingQuota && (
        <div className="flex items-center gap-2 rounded-lg bg-amber-50 px-3.5 py-2.5 text-xs text-amber-800">
          <Clock className="h-4 w-4 shrink-0" />
          <span>{display.title}. Saved segments are checkpointed and will resume automatically.</span>
        </div>
      )}

      {display.kind === "queued" && (
        <div className="flex items-center gap-2 rounded-lg bg-amber-50 px-3.5 py-2.5 text-xs text-amber-800">
          <Clock className="h-4 w-4 shrink-0" />
          <span>
            Waiting for the Node.js worker to pick up this job. Run{" "}
            <code className="rounded bg-amber-100 px-1">npm run worker</code> if it is not running yet.
          </span>
        </div>
      )}

      {(isFailed || isPartial) && (job.error_message || events.length > 0) && (
        <details className="rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-xs text-slate-700">
          <summary className="cursor-pointer select-none font-medium text-slate-800">
            Technical details
          </summary>
          <div className="mt-2.5 space-y-2.5">
            {job.error_message && (
              <div className="break-words rounded-lg border border-slate-200 bg-white p-2.5 font-mono text-xs text-red-700">
                {job.error_message}
              </div>
            )}
            {events.length > 0 && (
              <EventLogList
                events={events}
                className="max-h-56 space-y-1.5 overflow-y-auto rounded-lg border border-slate-200 bg-white p-2.5 font-mono text-xs"
              />
            )}
          </div>
        </details>
      )}

      {!isFailed && !isPartial && events.length > 0 && (
        <EventLogList
          events={events}
          className="max-h-56 space-y-1.5 overflow-y-auto rounded-xl border border-slate-100 bg-slate-50 p-3 font-mono text-xs"
        />
      )}
    </div>
  );
}
