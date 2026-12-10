"use client";

import { AlertCircle, CheckCircle2, Clock, Loader2, RotateCcw } from "lucide-react";
import type { JobEventRow, JobRow } from "@/lib/types";

interface JobProgressPanelProps {
  job: JobRow | null;
  events: JobEventRow[];
  retrying: boolean;
  onRetry: () => void;
}

export function JobProgressPanel({ job, events, retrying, onRetry }: JobProgressPanelProps) {
  if (!job) {
    return (
      <div className="rounded-xl border border-slate-200 bg-white p-5 text-sm text-slate-600">
        No job record found for this lecture.
      </div>
    );
  }

  const isRunning = job.status === "running" || job.status === "queued";
  const isFailed = job.status === "failed";
  const isDone = job.status === "completed";

  return (
    <div className="space-y-4 rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="flex items-center gap-2.5">
          {isRunning && (
            <Loader2 className="h-5 w-5 animate-spin text-blue-600" />
          )}
          {isDone && <CheckCircle2 className="h-5 w-5 text-emerald-600" />}
          {isFailed && <AlertCircle className="h-5 w-5 text-red-600" />}
          <div>
            <div className="text-sm font-semibold text-slate-900">
              {job.status === "queued" && "Queued for local worker..."}
              {job.status === "running" && `Processing: ${job.current_step}`}
              {job.status === "completed" && "Study pack ready"}
              {job.status === "failed" && "Processing failed (checkpoints saved)"}
            </div>
            <div className="text-xs text-slate-500">
              Attempt #{Math.max(1, job.attempts)} · Progress: {job.progress_pct}%
            </div>
          </div>
        </div>

        {isFailed && (
          <button
            type="button"
            disabled={retrying}
            onClick={onRetry}
            className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            <span>{retrying ? "Re-queueing..." : "Resume / Retry Job"}</span>
          </button>
        )}
      </div>

      <div className="h-2 w-full overflow-hidden rounded-full bg-slate-100">
        <div
          className={`h-full rounded-full transition-all duration-300 ${
            isFailed ? "bg-red-500" : isDone ? "bg-emerald-500" : "bg-blue-600"
          }`}
          style={{ width: `${Math.max(isRunning ? 4 : 0, job.progress_pct)}%` }}
        />
      </div>

      {job.status === "queued" && (
        <div className="flex items-center gap-2 rounded-lg bg-amber-50 px-3.5 py-2.5 text-xs text-amber-800">
          <Clock className="h-4 w-4 shrink-0" />
          <span>
            Waiting for the Node.js worker to pick up this job. Run{" "}
            <code className="rounded bg-amber-100 px-1">npm run worker</code> if it is not running yet.
          </span>
        </div>
      )}

      {isFailed && job.error_message && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-3.5 py-2.5 text-xs text-red-800">
          <strong>Error:</strong> {job.error_message}
        </div>
      )}

      {events.length > 0 && (
        <div className="max-h-56 space-y-1.5 overflow-y-auto rounded-xl border border-slate-100 bg-slate-50 p-3 font-mono text-xs">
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
      )}
    </div>
  );
}
