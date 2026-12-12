import type {
  GlossaryTerm,
  InputType,
  JobStatus,
  LanguageHint,
  PracticeQuestion,
  QuizPayload,
  ScriptPreference,
  SegmentClassificationType,
  VerificationReport,
} from "@lecture-assistant/shared";

export const DEFAULT_SCRIPT_PREFERENCE: ScriptPreference = "mixed";

export const SCRIPT_PREFERENCE_OPTIONS: ReadonlyArray<{
  value: ScriptPreference;
  label: string;
}> = [
  { value: "mixed", label: "Mixed (Urdu + English)" },
  { value: "english", label: "English" },
  { value: "urdu", label: "Urdu script" },
];

export interface LectureRow {
  id: string;
  title: string;
  subject: string;
  language: LanguageHint;
  script_preference: ScriptPreference;
  input_type: InputType;
  source_url: string | null;
  storage_path: string | null;
  local_path: string | null;
  raw_text: string | null;
  technical_terms: string[];
  term_hints: string[];
  reference_url: string | null;
  reference_text: string | null;
  source_kind: string | null;
  whisper_models: string[];
  has_missing_visual_cue: boolean;
  notices: string[];
  created_at: string;
  updated_at: string;
}

export interface JobRow {
  id: string;
  lecture_id: string;
  status: JobStatus | string;
  current_step: string;
  progress_pct: number;
  options: {
    num_questions?: number;
    difficulty?: string;
    topic?: string;
  } | null;
  checkpoint_state?: {
    resume_at?: string;
    failed_step?: string;
  } | null;
  error_message: string | null;
  attempts: number;
  started_at: string | null;
  completed_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface JobEventRow {
  id: string;
  job_id: string;
  lecture_id: string;
  step: string;
  level: "info" | "notice" | "error";
  message: string;
  metadata?: {
    resume_at?: string;
    eta_hhmm?: string;
    failed_step?: string;
    duration_ms?: number;
    step_name?: string;
    step_status?: string;
    model_health?: unknown;
  } | null;
  created_at: string;
}

export interface TranscriptSegmentRow {
  id: string;
  lecture_id: string;
  segment_index: number;
  start_sec: number;
  end_sec: number;
  text: string;
  original_text: string | null;
  correction_confidence: number | null;
  classification: SegmentClassificationType;
  is_important_callout: boolean;
  flags: string[];
  is_silence_gap: boolean;
  whisper_model: string | null;
}

export interface NotesRow {
  id: string;
  lecture_id: string;
  notes_markdown: string;
  toc_markdown: string;
  excluded_markdown: string;
  glossary: GlossaryTerm[];
  verification_report: VerificationReport;
  created_at: string;
  updated_at: string;
}

export interface QuizRow {
  id: string;
  lecture_id: string;
  title: string;
  difficulty_filter: string;
  topic_filter: string | null;
  practice_questions: PracticeQuestion[];
  quiz_payload: QuizPayload;
  created_at: string;
}
