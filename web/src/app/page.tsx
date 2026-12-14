"use client";

import { useEffect, useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import {
  FileText,
  HardDrive,
  Link2,
  Loader2,
  Sparkles,
  Upload,
} from "lucide-react";
import {
  CreateLectureJobInputSchema,
  type DifficultyFilter,
  type InputType,
  type LanguageHint,
  type ScriptPreference,
} from "@lecture-assistant/shared";
import { SupabaseNotice } from "@/components/SupabaseNotice";
import { compressMediaToAudioOnlyFile } from "@/lib/audioCompress";
import {
  DEFAULT_SCRIPT_PREFERENCE,
  SCRIPT_PREFERENCE_OPTIONS,
} from "@/lib/types";
import {
  BUCKET_WARN_BYTES,
  estimateBucketUsageBytes,
  getSupabaseClient,
  isSupabaseConfigured,
  LECTURES_BUCKET,
  MAX_BROWSER_UPLOAD_BYTES,
} from "@/lib/supabase";

type SourceTab = "url" | "upload" | "text" | "local_path";

const AUDIO_UPLOAD_EXTENSIONS = new Set([
  ".mp3",
  ".m4a",
  ".wav",
  ".mp4",
  ".mkv",
  ".mov",
  ".webm",
  ".ogg",
  ".flac",
  ".aac",
]);

const DOCUMENT_UPLOAD_EXTENSIONS = new Set([".pdf", ".docx", ".pptx", ".ppt", ".txt", ".md"]);

function normalizeLocalInputPath(raw: string): string {
  let cleaned = raw.trim();
  while (
    cleaned.length >= 2 &&
    ((cleaned.startsWith('"') && cleaned.endsWith('"')) ||
      (cleaned.startsWith("'") && cleaned.endsWith("'")))
  ) {
    cleaned = cleaned.slice(1, -1).trim();
  }
  return cleaned;
}

function getExtension(name: string): string {
  const idx = name.lastIndexOf(".");
  return idx >= 0 ? name.slice(idx).toLowerCase() : "";
}

function sanitizeFilename(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]+/g, "_");
}

export default function HomePage() {
  const router = useRouter();
  const configured = isSupabaseConfigured();

  const [tab, setTab] = useState<SourceTab>("url");
  const [title, setTitle] = useState("");
  const [subject, setSubject] = useState("");
  const [sourceUrl, setSourceUrl] = useState("");
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [compressAudio, setCompressAudio] = useState(true);
  const [rawText, setRawText] = useState("");
  const [localPath, setLocalPath] = useState("");

  const [language, setLanguage] = useState<LanguageHint>("mixed");
  const [scriptPreference, setScriptPreference] = useState<ScriptPreference>(
    DEFAULT_SCRIPT_PREFERENCE
  );
  const [numQuestions, setNumQuestions] = useState(6);
  const [difficulty, setDifficulty] = useState<DifficultyFilter>("mixed");
  const [topic, setTopic] = useState("");

  const [showContext, setShowContext] = useState(false);
  const [technicalTerms, setTechnicalTerms] = useState("");
  const [referenceUrl, setReferenceUrl] = useState("");
  const [referenceText, setReferenceText] = useState("");
  const [rightsConfirmed, setRightsConfirmed] = useState(true);

  const [submitting, setSubmitting] = useState(false);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [bucketWarning, setBucketWarning] = useState<string | null>(null);
  const [loading, setLoading] = useState(configured);
  const [hasSession, setHasSession] = useState(!configured);

  useEffect(() => {
    if (!configured) {
      setLoading(false);
      setHasSession(true);
      return;
    }

    let cancelled = false;
    let settled = false;
    let subscription: { unsubscribe: () => void } | null = null;

    const timeoutId = window.setTimeout(() => {
      if (cancelled || settled) return;
      settled = true;
      setHasSession(false);
      setLoading(false);
      router.replace("/login");
    }, 5000);

    try {
      const supabase = getSupabaseClient();
      const { data } = supabase.auth.onAuthStateChange((_event, session) => {
        if (cancelled) return;
        settled = true;
        window.clearTimeout(timeoutId);
        setHasSession(Boolean(session));
        setLoading(false);
        if (!session) {
          router.replace("/login");
        }
      });
      subscription = data.subscription;

      void (async () => {
        try {
          const {
            data: { session },
          } = await supabase.auth.getSession();
          if (cancelled) return;
          settled = true;
          window.clearTimeout(timeoutId);
          setHasSession(Boolean(session));
          if (!session) {
            router.replace("/login");
          }
        } catch {
          if (!cancelled) {
            settled = true;
            window.clearTimeout(timeoutId);
            setHasSession(false);
            router.replace("/login");
          }
        } finally {
          if (!cancelled) {
            setLoading(false);
          }
        }
      })();
    } catch {
      if (!cancelled) {
        settled = true;
        window.clearTimeout(timeoutId);
        setHasSession(false);
        setLoading(false);
        router.replace("/login");
      }
    }

    return () => {
      cancelled = true;
      window.clearTimeout(timeoutId);
      subscription?.unsubscribe();
    };
  }, [configured, router]);

  useEffect(() => {
    if (tab !== "upload" || !configured || !hasSession) return;
    let cancelled = false;
    void (async () => {
      try {
        const bytes = await estimateBucketUsageBytes(getSupabaseClient(), LECTURES_BUCKET);
        if (!cancelled && bytes >= BUCKET_WARN_BYTES) {
          setBucketWarning(
            `Storage warning: "${LECTURES_BUCKET}" bucket is using ~${(bytes / (1024 * 1024)).toFixed(
              0
            )} MB (above 800 MB of the 1 GB Supabase free tier). Consider using the Local Path option or cleaning completed lectures.`
          );
        } else if (!cancelled) {
          setBucketWarning(null);
        }
      } catch {
        // Ignore non-fatal bucket estimation errors
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [tab, configured, hasSession]);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setErrorMessage(null);
    setStatusMessage(null);

    if (!configured) {
      setErrorMessage("Supabase is not configured. Check NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_ANON_KEY.");
      return;
    }

    if ((tab === "url" || tab === "upload") && !rightsConfirmed) {
      setErrorMessage("Please confirm you have permission or rights to process this lecture source.");
      return;
    }

    const lectureId = crypto.randomUUID();
    const resolvedTitle = title.trim() || (selectedFile ? selectedFile.name.replace(/\.[^.]+$/, "") : "Untitled Lecture");
    const parsedTerms = technicalTerms
      .split(",")
      .map((t) => t.trim())
      .filter(Boolean);

    let inputType: InputType = tab;
    let storagePath: string | undefined;

    setSubmitting(true);
    try {
      const supabase = getSupabaseClient();
      const {
        data: { session },
      } = await supabase.auth.getSession();
      if (!session) {
        router.replace("/login");
        return;
      }

      if (tab === "url") {
        if (!sourceUrl.trim()) {
          throw new Error("Please enter a valid lecture URL.");
        }
      } else if (tab === "text") {
        if (!rawText.trim()) {
          throw new Error("Please paste lecture text or a transcript.");
        }
      } else if (tab === "local_path") {
        if (!normalizeLocalInputPath(localPath)) {
          throw new Error("Please provide a file path on your worker machine.");
        }
      } else if (tab === "upload") {
        if (!selectedFile) {
          throw new Error("Please choose a file to upload.");
        }
        const ext = getExtension(selectedFile.name);
        const isAudioOrVideo = AUDIO_UPLOAD_EXTENSIONS.has(ext);
        const isDocument = DOCUMENT_UPLOAD_EXTENSIONS.has(ext);
        if (!isAudioOrVideo && !isDocument) {
          throw new Error(
            "Unsupported file type. Supported uploads: audio/video (.mp3, .m4a, .wav, .mp4, .mkv, .webm) and documents (.pdf, .docx, .pptx, .txt, .md)."
          );
        }
        inputType = isDocument ? "document" : "upload";

        let fileToUpload = selectedFile;
        if (isAudioOrVideo && compressAudio) {
          setStatusMessage("Compressing audio in browser (16 kHz mono WAV)...");
          try {
            fileToUpload = await compressMediaToAudioOnlyFile(selectedFile);
          } catch {
            // Fall back to original file if browser cannot decode codec
            fileToUpload = selectedFile;
          }
        }

        if (fileToUpload.size > MAX_BROWSER_UPLOAD_BYTES) {
          throw new Error(
            `File is ${(fileToUpload.size / (1024 * 1024)).toFixed(
              1
            )} MB (max 45 MB for browser uploads). Please use the Local Path option instead.`
          );
        }

        try {
          const usedBytes = await estimateBucketUsageBytes(supabase, LECTURES_BUCKET);
          if (usedBytes >= BUCKET_WARN_BYTES) {
            setBucketWarning(
              `Storage warning: "${LECTURES_BUCKET}" bucket is using ~${(
                usedBytes /
                (1024 * 1024)
              ).toFixed(0)} MB (above 800 MB of the 1 GB Supabase free tier).`
            );
          }
        } catch {
          // Non-fatal
        }

        storagePath = `${lectureId}/${sanitizeFilename(fileToUpload.name)}`;
        setStatusMessage("Uploading file to Supabase Storage...");
        const { error: uploadErr } = await supabase.storage
          .from(LECTURES_BUCKET)
          .upload(storagePath, fileToUpload, { upsert: true });

        if (uploadErr) {
          throw new Error(`Storage upload failed: ${uploadErr.message}`);
        }
      }

      const effectiveScriptPreference: ScriptPreference =
        language === "en" ? "english" : scriptPreference;

      const validated = CreateLectureJobInputSchema.parse({
        input_type: inputType,
        source_url: tab === "url" ? sourceUrl.trim() : undefined,
        storage_path: storagePath,
        local_path: tab === "local_path" ? normalizeLocalInputPath(localPath) : undefined,
        raw_text: tab === "text" ? rawText.trim() : undefined,
        title: resolvedTitle,
        subject: subject.trim(),
        language,
        script_preference: effectiveScriptPreference,
        technical_terms: parsedTerms,
        reference_url: referenceUrl.trim() || undefined,
        reference_text: referenceText.trim() || undefined,
        num_questions: numQuestions,
        difficulty,
        topic: topic.trim() || undefined,
        rights_confirmed: rightsConfirmed,
      });

      setStatusMessage("Creating lecture & queueing worker job...");
      const { error: lectureErr } = await supabase.from("lectures").insert({
        id: lectureId,
        title: validated.title,
        subject: validated.subject,
        language: validated.language,
        script_preference: validated.script_preference,
        input_type: validated.input_type,
        source_url: validated.source_url ?? null,
        storage_path: validated.storage_path ?? null,
        local_path: validated.local_path ?? null,
        raw_text: validated.raw_text ?? null,
        technical_terms: validated.technical_terms,
        reference_url: validated.reference_url ?? null,
        reference_text: validated.reference_text ?? null,
      });

      if (lectureErr) {
        throw new Error(`Failed saving lecture: ${lectureErr.message}`);
      }

      const { error: jobErr } = await supabase.from("jobs").insert({
        lecture_id: lectureId,
        status: "queued",
        current_step: "queued",
        progress_pct: 0,
        options: {
          num_questions: validated.num_questions,
          difficulty: validated.difficulty,
          topic: validated.topic ?? null,
        },
      });

      if (jobErr) {
        throw new Error(`Failed queueing job: ${jobErr.message}`);
      }

      router.push(`/lectures/${lectureId}`);
    } catch (err) {
      setErrorMessage(err instanceof Error ? err.message : String(err));
      setSubmitting(false);
      setStatusMessage(null);
    }
  }

  const isDocumentSelected =
    (tab === "upload" &&
      selectedFile !== null &&
      DOCUMENT_UPLOAD_EXTENSIONS.has(getExtension(selectedFile.name))) ||
    (tab === "local_path" &&
      DOCUMENT_UPLOAD_EXTENSIONS.has(getExtension(normalizeLocalInputPath(localPath))));
  const isScriptDisabled = tab === "text" || isDocumentSelected;

  const tabButton = (id: SourceTab, label: string, Icon: typeof Link2) => {
    const active = tab === id;
    return (
      <button
        type="button"
        onClick={() => setTab(id)}
        className={`flex items-center justify-center gap-2 rounded-lg border px-3 py-2.5 text-sm font-medium transition ${
          active
            ? "border-blue-600 bg-blue-50 text-blue-700 shadow-sm"
            : "border-slate-200 bg-white text-slate-600 hover:bg-slate-50 hover:text-slate-900"
        }`}
      >
        <Icon className="h-4 w-4" />
        <span>{label}</span>
      </button>
    );
  };

  if (loading) {
    return (
      <div className="mx-auto flex max-w-3xl items-center justify-center rounded-2xl border border-slate-200 bg-white py-20 text-sm text-slate-500 shadow-sm">
        <Loader2 className="mr-2 h-5 w-5 animate-spin text-blue-600" />
        Checking session...
      </div>
    );
  }

  if (configured && !hasSession) {
    return null;
  }

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-slate-900 sm:text-3xl">
            Create Lecture Study Pack
          </h1>
          <p className="mt-1 text-sm text-slate-600">
            Turn a lecture URL, recording, or document into structured Markdown notes, a glossary, and a gradable quiz.
          </p>
        </div>
        <Link
          href="/library"
          className="text-sm font-medium text-blue-600 hover:text-blue-700 hover:underline"
        >
          Browse Library &rarr;
        </Link>
      </div>

      {!configured && <SupabaseNotice />}

      <form
        onSubmit={handleSubmit}
        className="space-y-6 rounded-2xl border border-slate-200 bg-white p-6 shadow-sm"
      >
        <div>
          <label className="mb-2 block text-xs font-semibold uppercase tracking-wider text-slate-500">
            1. Lecture Source
          </label>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            {tabButton("url", "Lecture URL", Link2)}
            {tabButton("upload", "Upload File", Upload)}
            {tabButton("text", "Paste Text", FileText)}
            {tabButton("local_path", "Local Path", HardDrive)}
          </div>
        </div>

        {tab === "url" && (
          <div className="space-y-1.5">
            <label htmlFor="source-url" className="block text-sm font-medium text-slate-800">
              Lecture Video, Audio, or Article URL
            </label>
            <input
              id="source-url"
              type="url"
              required
              placeholder="https://example.com/lecture.mp3"
              value={sourceUrl}
              onChange={(e) => setSourceUrl(e.target.value)}
              className="w-full rounded-lg border border-slate-300 px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            />
            <p className="text-xs text-slate-500">
              Direct media links (.mp3, .m4a, .mp4, .wav) and web articles are supported. Links from video platforms like YouTube, TikTok and others may not work; upload the file instead if it fails.
            </p>
          </div>
        )}

        {tab === "upload" && (
          <div className="space-y-3">
            {bucketWarning && (
              <div className="rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-800">
                {bucketWarning}
              </div>
            )}
            <label htmlFor="file-upload" className="block text-sm font-medium text-slate-800">
              File Upload — Audio/Video or Document (max 45 MB)
            </label>
            <input
              id="file-upload"
              type="file"
              accept=".mp3,.m4a,.wav,.mp4,.mkv,.mov,.webm,.ogg,.flac,.aac,.pdf,.docx,.pptx,.txt,.md"
              onChange={(e) => setSelectedFile(e.target.files?.[0] ?? null)}
              className="block w-full rounded-lg border border-dashed border-slate-300 bg-slate-50 px-3.5 py-3 text-sm text-slate-700 file:mr-4 file:rounded-md file:border-0 file:bg-blue-600 file:px-3 file:py-1.5 file:text-xs file:font-semibold file:text-white hover:file:bg-blue-700"
            />
            {selectedFile && (
              <p className="text-xs text-slate-600">
                Selected: <span className="font-medium">{selectedFile.name}</span> (
                {(selectedFile.size / (1024 * 1024)).toFixed(2)} MB)
              </p>
            )}
            {selectedFile && selectedFile.size > MAX_BROWSER_UPLOAD_BYTES && (
              <div className="rounded-lg border border-amber-200 bg-amber-50 px-3.5 py-2.5 text-xs text-amber-900">
                This file exceeds the 45 MB browser upload limit. Please use the{" "}
                <strong>Local Path</strong> option instead (or enable compression if it compresses under 45 MB).
              </div>
            )}
            <label className="flex items-center gap-2 text-xs text-slate-700">
              <input
                type="checkbox"
                checked={compressAudio}
                onChange={(e) => setCompressAudio(e.target.checked)}
                className="rounded border-slate-300 text-blue-600 focus:ring-blue-500"
              />
              <span>
                Compress audio to 16 kHz mono WAV in browser before upload (keeps uploads under 45 MB limit)
              </span>
            </label>
          </div>
        )}

        {tab === "text" && (
          <div className="space-y-1.5">
            <label htmlFor="raw-text" className="block text-sm font-medium text-slate-800">
              Paste Transcript or Lecture Notes
            </label>
            <textarea
              id="raw-text"
              rows={7}
              required
              placeholder="Paste raw transcript or Urdu/English lecture text here..."
              value={rawText}
              onChange={(e) => setRawText(e.target.value)}
              className="w-full rounded-lg border border-slate-300 px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            />
          </div>
        )}

        {tab === "local_path" && (
          <div className="space-y-1.5">
            <label htmlFor="local-path" className="block text-sm font-medium text-slate-800">
              File Path on Local Worker Machine
            </label>
            <input
              id="local-path"
              type="text"
              required
              placeholder="C:\Users\HC\Downloads\lecture.mp4 or ./samples/Recording.m4a"
              value={localPath}
              onChange={(e) => setLocalPath(e.target.value)}
              className="w-full rounded-lg border border-slate-300 px-3.5 py-2.5 text-sm text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            />
            <p className="text-xs text-slate-500">
              Ideal for multi-hour recordings larger than 50 MB when running <code className="rounded bg-slate-100 px-1">npm run worker</code> locally.
            </p>
          </div>
        )}

        <div className="grid gap-4 sm:grid-cols-2">
          <div>
            <label htmlFor="lecture-title" className="mb-1 block text-sm font-medium text-slate-800">
              Lecture Title
            </label>
            <input
              id="lecture-title"
              type="text"
              placeholder="e.g., States of Matter & Phase Transitions"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              className="w-full rounded-lg border border-slate-300 px-3.5 py-2 text-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            />
          </div>
          <div>
            <label htmlFor="lecture-subject" className="mb-1 block text-sm font-medium text-slate-800">
              Subject / Course
            </label>
            <input
              id="lecture-subject"
              type="text"
              placeholder="e.g., Chemistry, Linear Algebra, OS"
              value={subject}
              onChange={(e) => setSubject(e.target.value)}
              className="w-full rounded-lg border border-slate-300 px-3.5 py-2 text-sm focus:border-blue-500 focus:outline-none focus:ring-2 focus:ring-blue-500/20"
            />
          </div>
        </div>

        <div className={`grid gap-4 ${language === "en" ? "sm:grid-cols-3" : "sm:grid-cols-4"}`}>
          <div>
            <label htmlFor="language" className="mb-1 block text-xs font-medium text-slate-700">
              Language
            </label>
            <select
              id="language"
              value={language}
              onChange={(e) => setLanguage(e.target.value as LanguageHint)}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm focus:border-blue-500 focus:outline-none"
            >
              <option value="mixed">Mixed (Urdu/English)</option>
              <option value="en">English</option>
              <option value="ur">Urdu</option>
            </select>
          </div>
          {language !== "en" && (
            <div>
              <label
                htmlFor="script"
                className={`mb-1 block text-xs font-medium ${
                  isScriptDisabled ? "text-slate-400" : "text-slate-700"
                }`}
              >
                Script Preference
              </label>
              <select
                id="script"
                value={scriptPreference}
                disabled={isScriptDisabled}
                onChange={(e) => setScriptPreference(e.target.value as ScriptPreference)}
                className={`w-full rounded-lg border px-3 py-2 text-sm focus:border-blue-500 focus:outline-none ${
                  isScriptDisabled
                    ? "cursor-not-allowed border-slate-200 bg-slate-100 text-slate-400 opacity-75"
                    : "border-slate-300 bg-white text-slate-900"
                }`}
              >
                {SCRIPT_PREFERENCE_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
              <p className="mt-1.5 text-xs text-slate-500">
                Script applies to audio/video lectures. For PDFs and documents the output follows the
                document&apos;s language: Urdu document gives Urdu, otherwise English.
              </p>
            </div>
          )}
          <div>
            <label htmlFor="num-questions" className="mb-1 block text-xs font-medium text-slate-700">
              Quiz Questions
            </label>
            <input
              id="num-questions"
              type="number"
              min={1}
              max={20}
              value={numQuestions}
              onChange={(e) => setNumQuestions(Math.max(1, Math.min(20, Number(e.target.value) || 6)))}
              className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:border-blue-500 focus:outline-none"
            />
          </div>
          <div>
            <label htmlFor="difficulty" className="mb-1 block text-xs font-medium text-slate-700">
              Quiz Difficulty
            </label>
            <select
              id="difficulty"
              value={difficulty}
              onChange={(e) => setDifficulty(e.target.value as DifficultyFilter)}
              className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm focus:border-blue-500 focus:outline-none"
            >
              <option value="mixed">Mixed</option>
              <option value="easy">Easy</option>
              <option value="medium">Medium</option>
              <option value="hard">Hard</option>
            </select>
          </div>
        </div>

        <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-4">
          <button
            type="button"
            onClick={() => setShowContext((prev) => !prev)}
            className="flex w-full items-center justify-between text-left text-sm font-medium text-slate-800"
          >
            <span>Optional Context Adaptation & Topic Focus</span>
            <span className="text-xs text-blue-600">{showContext ? "Hide" : "Show"}</span>
          </button>

          {showContext && (
            <div className="mt-4 space-y-3">
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label htmlFor="technical-terms" className="mb-1 block text-xs font-medium text-slate-700">
                    Technical Terms (comma-separated)
                  </label>
                  <input
                    id="technical-terms"
                    type="text"
                    placeholder="eigenvalue, backpropagation, enthalpy"
                    value={technicalTerms}
                    onChange={(e) => setTechnicalTerms(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm focus:border-blue-500 focus:outline-none"
                  />
                </div>
                <div>
                  <label htmlFor="topic-focus" className="mb-1 block text-xs font-medium text-slate-700">
                    Quiz Topic Focus (optional)
                  </label>
                  <input
                    id="topic-focus"
                    type="text"
                    placeholder="e.g., Latent Heat"
                    value={topic}
                    onChange={(e) => setTopic(e.target.value)}
                    className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm focus:border-blue-500 focus:outline-none"
                  />
                </div>
              </div>
              <div>
                <label htmlFor="ref-url" className="mb-1 block text-xs font-medium text-slate-700">
                  Reference Syllabus / Slides URL (optional)
                </label>
                <input
                  id="ref-url"
                  type="url"
                  placeholder="https://example.com/syllabus"
                  value={referenceUrl}
                  onChange={(e) => setReferenceUrl(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm focus:border-blue-500 focus:outline-none"
                />
              </div>
              <div>
                <label htmlFor="ref-text" className="mb-1 block text-xs font-medium text-slate-700">
                  Reference Notes / Key Vocabulary (optional)
                </label>
                <textarea
                  id="ref-text"
                  rows={3}
                  placeholder="Paste syllabus outline, formula sheet, or terminology hints to improve transcription accuracy..."
                  value={referenceText}
                  onChange={(e) => setReferenceText(e.target.value)}
                  className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm focus:border-blue-500 focus:outline-none"
                />
              </div>
            </div>
          )}
        </div>

        {(tab === "url" || tab === "upload") && (
          <label className="flex items-start gap-2.5 text-xs text-slate-600">
            <input
              type="checkbox"
              checked={rightsConfirmed}
              onChange={(e) => setRightsConfirmed(e.target.checked)}
              className="mt-0.5 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
            />
            <span>
              I confirm this recording/URL is for personal study or I have permission to process it.
            </span>
          </label>
        )}

        {errorMessage && (
          <div className="rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800">
            {errorMessage}
          </div>
        )}

        {statusMessage && (
          <div className="flex items-center gap-2 rounded-lg border border-blue-200 bg-blue-50 px-4 py-3 text-sm text-blue-800">
            <Loader2 className="h-4 w-4 animate-spin" />
            <span>{statusMessage}</span>
          </div>
        )}

        <div className="flex items-center justify-end pt-1">
          <button
            type="submit"
            disabled={submitting || !configured}
            className="inline-flex items-center gap-2 rounded-xl bg-blue-600 px-5 py-2.5 text-sm font-semibold text-white shadow-sm transition hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {submitting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
            <span>{submitting ? "Submitting..." : "Generate Study Pack"}</span>
          </button>
        </div>
      </form>
    </div>
  );
}
