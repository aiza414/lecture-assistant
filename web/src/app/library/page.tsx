"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  AlertCircle,
  CheckCircle2,
  Clock,
  ExternalLink,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
  Upload,
} from "lucide-react";
import { SupabaseNotice } from "@/components/SupabaseNotice";
import { friendlyError } from "../../lib/friendlyError";
import { getSupabaseClient, isSupabaseConfigured } from "@/lib/supabase";
import type { JobEventRow, JobRow, LectureRow } from "@/lib/types";

interface LibraryEntry {
  lecture: LectureRow;
  latestJob: JobRow | null;
  events: JobEventRow[];
}

const STATUS_BADGES: Record<string, { label: string; classes: string }> = {
  completed: { label: "Completed", classes: "bg-emerald-50 text-emerald-700 border-emerald-200" },
  running: { label: "Processing", classes: "bg-blue-50 text-blue-700 border-blue-200" },
  waiting_quota: { label: "Waiting Quota", classes: "bg-amber-50 text-amber-700 border-amber-200" },
  partial: { label: "Partial", classes: "bg-amber-50 text-amber-700 border-amber-200" },
  queued: { label: "Queued", classes: "bg-amber-50 text-amber-700 border-amber-200" },
  failed: { label: "Failed", classes: "bg-red-50 text-red-700 border-red-200" },
};

export default function LibraryPage() {
  const router = useRouter();
  const configured = isSupabaseConfigured();
  const [entries, setEntries] = useState<LibraryEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState<string>("all");
  const [busyId, setBusyId] = useState<string | null>(null);

  const loadLectures = useCallback(async () => {
    if (!configured) {
      setLoading(false);
      return;
    }
    setError(null);
    let redirected = false;
    try {
      const supabase = getSupabaseClient();
      const {
        data: { session },
      } = await supabase.auth.getSession();
      if (!session) {
        redirected = true;
        router.replace("/login");
        return;
      }
      const [lecturesRes, jobsRes] = await Promise.all([
        supabase.from("lectures").select("*").order("created_at", { ascending: false }),
        supabase.from("jobs").select("*").order("created_at", { ascending: false }),
      ]);

      if (lecturesRes.error) throw new Error(lecturesRes.error.message);
      if (jobsRes.error) throw new Error(jobsRes.error.message);

      const latestByLecture = new Map<string, JobRow>();
      for (const job of (jobsRes.data ?? []) as JobRow[]) {
        if (!latestByLecture.has(job.lecture_id)) {
          latestByLecture.set(job.lecture_id, job);
        }
      }

      const failedOrPartialIds = Array.from(latestByLecture.values())
        .filter((j) => j.status === "failed" || j.status === "partial")
        .map((j) => j.lecture_id);

      const eventsByLecture = new Map<string, JobEventRow[]>();
      if (failedOrPartialIds.length > 0) {
        const eventsRes = await supabase
          .from("job_events")
          .select("*")
          .in("lecture_id", failedOrPartialIds)
          .order("created_at", { ascending: true })
          .limit(300);
        if (!eventsRes.error) {
          for (const ev of (eventsRes.data ?? []) as JobEventRow[]) {
            const list = eventsByLecture.get(ev.lecture_id) ?? [];
            list.push(ev);
            eventsByLecture.set(ev.lecture_id, list);
          }
        }
      }

      const combined: LibraryEntry[] = ((lecturesRes.data ?? []) as LectureRow[]).map((lecture) => ({
        lecture,
        latestJob: latestByLecture.get(lecture.id) ?? null,
        events: eventsByLecture.get(lecture.id) ?? [],
      }));
      setEntries(combined);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (!redirected) {
        setLoading(false);
      }
    }
  }, [configured, router]);

  useEffect(() => {
    void loadLectures();
  }, [loadLectures]);

  const hasActiveJobs = useMemo(
    () =>
      entries.some(
        (e) =>
          Boolean(e.latestJob) &&
          e.latestJob?.status !== "completed" &&
          e.latestJob?.status !== "failed" &&
          e.latestJob?.status !== "partial"
      ),
    [entries]
  );

  useEffect(() => {
    if (!hasActiveJobs) return;
    const timer = setInterval(() => {
      void loadLectures();
    }, 5000);
    return () => clearInterval(timer);
  }, [hasActiveJobs, loadLectures]);

  const filteredEntries = useMemo(() => {
    const q = query.trim().toLowerCase();
    return entries.filter(({ lecture, latestJob }) => {
      if (statusFilter !== "all" && (latestJob?.status ?? "none") !== statusFilter) {
        return false;
      }
      if (!q) return true;
      return (
        lecture.title.toLowerCase().includes(q) ||
        (lecture.subject ?? "").toLowerCase().includes(q) ||
        (lecture.source_url ?? "").toLowerCase().includes(q)
      );
    });
  }, [entries, query, statusFilter]);

  async function handleRetry(job: JobRow) {
    setBusyId(job.lecture_id);
    try {
      const supabase = getSupabaseClient();
      const failedStep = job.checkpoint_state?.failed_step;
      const { error: err } = await supabase
        .from("jobs")
        .update({
          status: "queued",
          current_step: failedStep ? `retry:${failedStep}` : "queued",
          error_message: null,
          updated_at: new Date().toISOString(),
        })
        .eq("id", job.id);
      if (err) throw new Error(err.message);
      await loadLectures();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  async function handleDelete(lecture: LectureRow) {
    if (!window.confirm(`Delete "${lecture.title}" and all generated notes & quizzes?`)) {
      return;
    }
    setBusyId(lecture.id);
    setError(null);
    try {
      const supabase = getSupabaseClient();
      const { data, error: err } = await supabase
        .from("lectures")
        .delete()
        .eq("id", lecture.id)
        .select();
      if (err) throw new Error(err.message);
      if (!data || data.length === 0) {
        throw new Error("Delete failed: no matching lecture row was deleted.");
      }
      await loadLectures();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900 sm:text-3xl">
            Lecture Library
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Browse processed lectures, monitor active worker jobs, and open notes or quizzes.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void loadLectures()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-medium text-slate-700 hover:bg-slate-50"
          >
            <RefreshCw className="h-4 w-4" />
            <span>Refresh</span>
          </button>
          <Link
            href="/"
            className="inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-3.5 py-2 text-sm font-semibold text-white hover:bg-blue-700"
          >
            <Plus className="h-4 w-4" />
            <span>New Lecture</span>
          </Link>
        </div>
      </div>

      {!configured && <SupabaseNotice />}

      <div className="flex flex-col gap-3 rounded-xl border border-slate-200 bg-white p-4 sm:flex-row sm:items-center">
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <input
            type="search"
            placeholder="Search by title, subject, or URL..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="w-full rounded-lg border border-slate-300 py-2 pl-9 pr-3 text-sm focus:border-blue-500 focus:outline-none"
          />
        </div>
        <div className="flex flex-wrap gap-1.5">
          {(["all", "completed", "running", "queued", "failed"] as const).map((status) => (
            <button
              key={status}
              type="button"
              onClick={() => setStatusFilter(status)}
              className={`rounded-lg px-3 py-1.5 text-xs font-medium capitalize transition ${
                statusFilter === status
                  ? "bg-slate-900 text-white"
                  : "bg-slate-100 text-slate-700 hover:bg-slate-200"
              }`}
            >
              {status}
            </button>
          ))}
        </div>
      </div>

      {error && (
        <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
          {error}
        </div>
      )}

      {loading ? (
        <div className="flex items-center justify-center rounded-2xl border border-slate-200 bg-white py-16 text-sm text-slate-500">
          <Loader2 className="mr-2 h-5 w-5 animate-spin text-blue-600" />
          Loading lectures...
        </div>
      ) : filteredEntries.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-slate-300 bg-white py-16 text-center">
          <p className="text-sm font-medium text-slate-700">No lectures found.</p>
          <p className="mt-1 text-xs text-slate-500">
            Create a new lecture from a URL, file upload, or pasted transcript.
          </p>
          <Link
            href="/"
            className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-700"
          >
            <Plus className="h-4 w-4" />
            <span>Create First Lecture</span>
          </Link>
        </div>
      ) : (
        <div className="grid gap-4 sm:grid-cols-2">
          {filteredEntries.map(({ lecture, latestJob, events }) => {
            const status = latestJob?.status ?? "queued";
            const badge = STATUS_BADGES[status] ?? STATUS_BADGES.running;
            const isBusy = busyId === lecture.id;
            const isFailedOrPartial = status === "failed" || status === "partial";
            const friendly = isFailedOrPartial ? friendlyError(latestJob?.error_message) : null;
            const showRetry = Boolean(
              isFailedOrPartial &&
                (friendly?.retryable || (status === "partial" && !latestJob?.error_message))
            );
            const showUploadNew = Boolean(
              isFailedOrPartial && !showRetry && friendly?.suggestUpload
            );
            const failedStep =
              latestJob?.checkpoint_state?.failed_step ||
              (latestJob?.current_step.startsWith("partial:")
                ? latestJob.current_step.slice("partial:".length)
                : "");
            const quizFailed =
              failedStep.toLowerCase().includes("quiz") ||
              (latestJob?.error_message ?? "").toLowerCase().includes("practicequestions");

            return (
              <div
                key={lecture.id}
                className="flex flex-col justify-between rounded-2xl border border-slate-200 bg-white p-5 shadow-sm transition hover:border-slate-300"
              >
                <div className="space-y-3">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0">
                      <Link
                        href={`/lectures/${lecture.id}`}
                        className="block truncate text-base font-semibold text-slate-900 hover:text-blue-600"
                      >
                        {lecture.title}
                      </Link>
                      <p className="mt-0.5 truncate text-xs text-slate-500">
                        {lecture.subject || "General"} · {new Date(lecture.created_at).toLocaleString()}
                      </p>
                    </div>
                    <span
                      className={`inline-flex shrink-0 items-center gap-1 rounded-full border px-2.5 py-0.5 text-xs font-medium ${badge.classes}`}
                    >
                      {status === "completed" && <CheckCircle2 className="h-3.5 w-3.5" />}
                      {status !== "completed" &&
                        status !== "queued" &&
                        status !== "waiting_quota" &&
                        status !== "partial" &&
                        status !== "failed" && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                      {(status === "queued" || status === "waiting_quota") && (
                        <Clock className="h-3.5 w-3.5" />
                      )}
                      {(status === "failed" || status === "partial") && (
                        <AlertCircle className="h-3.5 w-3.5" />
                      )}
                      <span>{badge.label}</span>
                    </span>
                  </div>

                  <div className="flex flex-wrap gap-1.5 text-xs text-slate-600">
                    <span className="rounded bg-slate-100 px-2 py-0.5 font-medium uppercase">
                      {lecture.input_type}
                    </span>
                    <span className="rounded bg-slate-100 px-2 py-0.5">
                      Lang: {lecture.language}
                    </span>
                    {lecture.source_kind && (
                      <span className="rounded bg-slate-100 px-2 py-0.5">{lecture.source_kind}</span>
                    )}
                  </div>

                  {latestJob && status !== "completed" && status !== "failed" && status !== "partial" && (
                    <div className="space-y-1">
                      <div className="flex justify-between text-xs text-slate-600">
                        <span className="truncate">{latestJob.current_step}</span>
                        <span className="font-medium">{latestJob.progress_pct}%</span>
                      </div>
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-100">
                        <div
                          className="h-full rounded-full bg-blue-600 transition-all"
                          style={{ width: `${Math.max(4, latestJob.progress_pct)}%` }}
                        />
                      </div>
                    </div>
                  )}

                  {isFailedOrPartial && latestJob && friendly && (
                    <div className="space-y-2">
                      <div
                        className={`space-y-1 rounded-lg px-3 py-2 text-xs ${
                          latestJob.status === "partial"
                            ? "bg-amber-50 text-amber-900"
                            : "bg-red-50 text-red-800"
                        }`}
                      >
                        <p className="font-bold">{friendly.title}</p>
                        <p>{friendly.explanation}</p>
                        <p>{friendly.action}</p>
                        {latestJob.status === "partial" && (
                          <p className="pt-0.5 font-medium">
                            {quizFailed
                              ? "Saved so far: transcript, notes, and glossary are available even if the quiz failed."
                              : "Saved so far: transcript is saved (notes and glossary remain available if completed before a quiz failure)."}
                          </p>
                        )}
                      </div>
                      {(latestJob.error_message || events.length > 0) && (
                        <details className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-700">
                          <summary className="cursor-pointer select-none font-medium text-slate-800">
                            Technical details
                          </summary>
                          <div className="mt-2 space-y-2">
                            {latestJob.error_message && (
                              <div className="break-words rounded border border-slate-200 bg-white p-2 font-mono text-[11px] text-red-700">
                                {latestJob.error_message}
                              </div>
                            )}
                            {events.length > 0 && (
                              <div className="max-h-36 space-y-1 overflow-y-auto rounded border border-slate-200 bg-white p-2 font-mono text-[11px]">
                                {events.map((ev) => (
                                  <div
                                    key={ev.id}
                                    className={`flex items-start gap-1.5 ${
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
                        </details>
                      )}
                    </div>
                  )}
                </div>

                <div className="mt-4 flex items-center justify-between border-t border-slate-100 pt-3">
                  <Link
                    href={`/lectures/${lecture.id}`}
                    className="inline-flex items-center gap-1.5 text-sm font-medium text-blue-600 hover:text-blue-700"
                  >
                    <span>Open Study Pack</span>
                    <ExternalLink className="h-3.5 w-3.5" />
                  </Link>

                  <div className="flex items-center gap-2">
                    {showRetry && latestJob && (
                      <button
                        type="button"
                        disabled={isBusy}
                        onClick={() => void handleRetry(latestJob)}
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-200 px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                      >
                        <RotateCcw className="h-3.5 w-3.5" />
                        <span>{latestJob.status === "partial" ? "Retry notes" : "Retry"}</span>
                      </button>
                    )}
                    {showUploadNew && (
                      <Link
                        href="/"
                        className="inline-flex items-center gap-1 rounded-lg border border-blue-200 bg-blue-50 px-2.5 py-1 text-xs font-medium text-blue-700 hover:bg-blue-100"
                      >
                        <Upload className="h-3.5 w-3.5" />
                        <span>Upload a new file</span>
                      </Link>
                    )}
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleDelete(lecture)}
                      title="Delete lecture"
                      aria-label={`Delete ${lecture.title}`}
                      className="inline-flex items-center gap-1 rounded-lg border border-red-200 px-2.5 py-1 text-xs font-medium text-red-600 hover:bg-red-50 disabled:opacity-50"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      <span>Delete</span>
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
