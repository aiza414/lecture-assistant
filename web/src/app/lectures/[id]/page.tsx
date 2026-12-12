"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import {
  Activity,
  ArrowLeft,
  BookOpen,
  FileText,
  HelpCircle,
  Loader2,
} from "lucide-react";
import { JobProgressPanel } from "@/components/JobProgressPanel";
import { NotesViewer } from "@/components/NotesViewer";
import { QuizScreen } from "@/components/QuizScreen";
import { SupabaseNotice } from "@/components/SupabaseNotice";
import { TranscriptViewer } from "@/components/TranscriptViewer";
import { getSupabaseClient, isSupabaseConfigured } from "@/lib/supabase";
import type {
  JobEventRow,
  JobRow,
  LectureRow,
  NotesRow,
  QuizRow,
  TranscriptSegmentRow,
} from "@/lib/types";

type DetailTab = "notes" | "quiz" | "transcript" | "job";

export default function LectureDetailPage() {
  const params = useParams<{ id: string }>();
  const lectureId = params?.id ?? "";
  const configured = isSupabaseConfigured();

  const [lecture, setLecture] = useState<LectureRow | null>(null);
  const [latestJob, setLatestJob] = useState<JobRow | null>(null);
  const [events, setEvents] = useState<JobEventRow[]>([]);
  const [notes, setNotes] = useState<NotesRow | null>(null);
  const [quizzes, setQuizzes] = useState<QuizRow[]>([]);
  const [segments, setSegments] = useState<TranscriptSegmentRow[]>([]);

  const [activeTab, setActiveTab] = useState<DetailTab>("notes");
  const [loading, setLoading] = useState(true);
  const [retrying, setRetrying] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const fetchAll = useCallback(async () => {
    if (!configured || !lectureId) {
      setLoading(false);
      return;
    }
    try {
      const supabase = getSupabaseClient();
      const [lecRes, jobRes, eventsRes, notesRes, quizRes, segRes] = await Promise.all([
        supabase.from("lectures").select("*").eq("id", lectureId).maybeSingle(),
        supabase
          .from("jobs")
          .select("*")
          .eq("lecture_id", lectureId)
          .order("created_at", { ascending: false })
          .limit(1),
        supabase
          .from("job_events")
          .select("*")
          .eq("lecture_id", lectureId)
          .order("created_at", { ascending: true })
          .limit(200),
        supabase.from("notes").select("*").eq("lecture_id", lectureId).maybeSingle(),
        supabase
          .from("quizzes")
          .select("*")
          .eq("lecture_id", lectureId)
          .order("created_at", { ascending: false }),
        supabase
          .from("transcript_segments")
          .select("*")
          .eq("lecture_id", lectureId)
          .order("segment_index", { ascending: true }),
      ]);

      if (lecRes.error) throw new Error(lecRes.error.message);
      if (!lecRes.data) {
        setError("Lecture not found.");
        setLoading(false);
        return;
      }

      setLecture(lecRes.data as LectureRow);
      const job = ((jobRes.data ?? [])[0] as JobRow | undefined) ?? null;
      setLatestJob(job);
      setEvents((eventsRes.data ?? []) as JobEventRow[]);
      const loadedNotes = (notesRes.data as NotesRow | null) ?? null;
      setNotes(loadedNotes);
      setQuizzes((quizRes.data ?? []) as QuizRow[]);
      setSegments((segRes.data ?? []) as TranscriptSegmentRow[]);

      if (!loadedNotes && job && job.status !== "completed") {
        setActiveTab((prev) => (prev === "notes" ? "job" : prev));
      } else if (loadedNotes && job?.status === "completed") {
        setActiveTab((prev) => (prev === "job" ? "notes" : prev));
      }
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [configured, lectureId]);

  useEffect(() => {
    void fetchAll();
  }, [fetchAll]);

  useEffect(() => {
    if (
      !latestJob ||
      latestJob.status === "completed" ||
      latestJob.status === "failed" ||
      latestJob.status === "partial"
    ) {
      return;
    }
    const timer = setInterval(() => {
      void fetchAll();
    }, 3000);
    return () => clearInterval(timer);
  }, [latestJob, fetchAll]);

  async function handleRetry() {
    if (!latestJob) return;
    setRetrying(true);
    try {
      const supabase = getSupabaseClient();
      const failedStep = latestJob.checkpoint_state?.failed_step;
      const { error: err } = await supabase
        .from("jobs")
        .update({
          status: "queued",
          current_step: failedStep ? `retry:${failedStep}` : "queued",
          error_message: null,
          updated_at: new Date().toISOString(),
        })
        .eq("id", latestJob.id);
      if (err) throw new Error(err.message);
      await fetchAll();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRetrying(false);
    }
  }

  if (!configured) {
    return <SupabaseNotice />;
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center rounded-2xl border border-slate-200 bg-white py-20 text-sm text-slate-500">
        <Loader2 className="mr-2 h-5 w-5 animate-spin text-blue-600" />
        Loading lecture study pack...
      </div>
    );
  }

  if (error || !lecture) {
    return (
      <div className="space-y-4">
        <Link
          href="/library"
          className="inline-flex items-center gap-1.5 text-sm font-medium text-blue-600 hover:underline"
        >
          <ArrowLeft className="h-4 w-4" />
          <span>Back to Library</span>
        </Link>
        <div className="rounded-xl border border-red-200 bg-red-50 p-5 text-sm text-red-800">
          {error ?? "Lecture could not be loaded."}
        </div>
      </div>
    );
  }

  const tabs: { id: DetailTab; label: string; Icon: typeof BookOpen; disabled?: boolean }[] = [
    { id: "notes", label: "Notes & Glossary", Icon: BookOpen, disabled: !notes },
    { id: "quiz", label: "Quiz & Practice", Icon: HelpCircle, disabled: quizzes.length === 0 },
    { id: "transcript", label: `Transcript (${segments.length})`, Icon: FileText, disabled: segments.length === 0 },
    { id: "job", label: "Job Status", Icon: Activity },
  ];

  return (
    <div className="space-y-6">
      <div className="space-y-2">
        <Link
          href="/library"
          className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-500 hover:text-slate-900"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          <span>Back to Library</span>
        </Link>

        <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <h1 className="text-2xl font-bold tracking-tight text-slate-900 sm:text-3xl">
              {lecture.title}
            </h1>
            <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs text-slate-600">
              {lecture.subject && (
                <span className="rounded-md bg-slate-200/70 px-2 py-0.5 font-medium text-slate-800">
                  {lecture.subject}
                </span>
              )}
              <span className="rounded-md bg-slate-100 px-2 py-0.5 uppercase">
                {lecture.input_type}
              </span>
              <span className="rounded-md bg-slate-100 px-2 py-0.5">
                Language: {lecture.language}
              </span>
              {lecture.whisper_models?.length > 0 && (
                <span className="rounded-md bg-slate-100 px-2 py-0.5">
                  ASR: {lecture.whisper_models.join(", ")}
                </span>
              )}
            </div>
          </div>

          {lecture.source_url && (
            <a
              href={lecture.source_url}
              target="_blank"
              rel="noreferrer"
              className="text-xs font-medium text-blue-600 hover:underline"
            >
              Open Original Source &rarr;
            </a>
          )}
        </div>
      </div>

      {latestJob && latestJob.status !== "completed" && activeTab !== "job" && (
        <JobProgressPanel
          job={latestJob}
          events={events}
          retrying={retrying}
          onRetry={() => void handleRetry()}
        />
      )}

      <div className="flex flex-wrap gap-2 border-b border-slate-200 pb-3">
        {tabs.map(({ id, label, Icon, disabled }) => {
          const active = activeTab === id;
          return (
            <button
              key={id}
              type="button"
              disabled={disabled}
              onClick={() => setActiveTab(id)}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3.5 py-2 text-sm font-medium transition ${
                active
                  ? "bg-blue-600 text-white shadow-sm"
                  : disabled
                  ? "cursor-not-allowed bg-slate-100 text-slate-400"
                  : "bg-white text-slate-700 hover:bg-slate-100"
              }`}
            >
              <Icon className="h-4 w-4" />
              <span>{label}</span>
            </button>
          );
        })}
      </div>

      {activeTab === "notes" && notes && (
        <NotesViewer lecture={lecture} notes={notes} quiz={quizzes[0] ?? null} />
      )}
      {activeTab === "quiz" && <QuizScreen quizzes={quizzes} />}
      {activeTab === "transcript" && <TranscriptViewer segments={segments} />}
      {activeTab === "job" && (
        <JobProgressPanel
          job={latestJob}
          events={events}
          retrying={retrying}
          onRetry={() => void handleRetry()}
        />
      )}
    </div>
  );
}
