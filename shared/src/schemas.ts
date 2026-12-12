import { z } from "zod";

export const LanguageHintSchema = z.enum(["ur", "en", "mixed"]);
export type LanguageHint = z.infer<typeof LanguageHintSchema>;

export const ScriptPreferenceSchema = z.enum(["mixed", "english", "urdu"]);
export type ScriptPreference = z.infer<typeof ScriptPreferenceSchema>;

export const DifficultySchema = z.enum(["easy", "medium", "hard"]);
export type DifficultyLevel = z.infer<typeof DifficultySchema>;

export const DifficultyFilterSchema = z.enum(["easy", "medium", "hard", "mixed"]);
export type DifficultyFilter = z.infer<typeof DifficultyFilterSchema>;

export const QuestionTypeSchema = z.enum(["recall", "conceptual", "application"]);
export type QuestionType = z.infer<typeof QuestionTypeSchema>;

export const QuestionFormatSchema = z.enum(["mcq", "true_false", "short_answer"]);
export type QuestionFormat = z.infer<typeof QuestionFormatSchema>;

export const SegmentClassificationTypeSchema = z.enum([
  "lecture_content",
  "administrative",
  "off_topic",
  "unclear",
]);
export type SegmentClassificationType = z.infer<typeof SegmentClassificationTypeSchema>;

export const InputTypeSchema = z.enum(["url", "upload", "text", "document", "local_path"]);
export type InputType = z.infer<typeof InputTypeSchema>;

export const JobStatusSchema = z.enum([
  "queued",
  "running",
  "waiting_quota",
  "partial",
  "completed",
  "failed",
]);
export type JobStatus = z.infer<typeof JobStatusSchema>;

export const VerificationStatusSchema = z.enum(["completed", "skipped", "failed"]);
export type VerificationStatus = z.infer<typeof VerificationStatusSchema>;

export const TranscriptSegmentSchema = z.object({
  index: z.number().int().nonnegative(),
  start_sec: z.number().nonnegative(),
  end_sec: z.number().nonnegative(),
  text: z.string(),
  original_text: z.string().optional(),
  correction_confidence: z.number().min(0).max(1).optional(),
  classification: SegmentClassificationTypeSchema.default("lecture_content"),
  is_important_callout: z.boolean().default(false),
  flags: z.array(z.string()).default([]),
  is_silence_gap: z.boolean().default(false),
  whisper_model: z.string().optional(),
  whisper_avg_logprob: z.number().optional(),
  whisper_no_speech_prob: z.number().optional(),
});
export type TranscriptSegment = z.infer<typeof TranscriptSegmentSchema>;

export const ChunkNotesOutputSchema = z.object({
  topics_covered: z.array(z.string()).default([]),
  markdown_notes: z.string().min(20, "markdown_notes must be detailed (>= 20 chars)"),
});
export type ChunkNotesOutput = z.infer<typeof ChunkNotesOutputSchema>;

export const GlossaryTermSchema = z.object({
  term: z.string().min(1),
  definition: z.string().min(1),
  location: z.string().min(1),
});
export type GlossaryTerm = z.infer<typeof GlossaryTermSchema>;

export const GlossaryOutputSchema = z.object({
  terms: z.array(GlossaryTermSchema).default([]),
});
export type GlossaryOutput = z.infer<typeof GlossaryOutputSchema>;

export const PracticeQuestionSchema = z.object({
  id: z.number().int().positive(),
  question_type: QuestionTypeSchema,
  prompt: z.string().min(5),
  answer: z.string().min(1),
  explanation: z.string().min(5),
  difficulty: DifficultySchema,
  source_section: z.string().min(2),
  source_timestamp: z.string().min(2),
});
export type PracticeQuestion = z.infer<typeof PracticeQuestionSchema>;

export const PracticeQuestionsPayloadSchema = z.object({
  questions: z.array(PracticeQuestionSchema).min(1),
});
export type PracticeQuestionsPayload = z.infer<typeof PracticeQuestionsPayloadSchema>;

export const QuizQuestionSchema = z
  .object({
    id: z.number().int().positive(),
    question_type: QuestionTypeSchema,
    format: QuestionFormatSchema,
    prompt: z.string().min(5),
    options: z.array(z.string()).nullable().optional(),
    correct_answer: z.string().min(1),
    explanation: z.string().min(5),
    difficulty: DifficultySchema,
    source_section: z.string().min(2),
    source_timestamp: z.string().min(2),
  })
  .superRefine((q, ctx) => {
    if (q.format === "mcq") {
      if (!q.options || q.options.length !== 4) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "MCQ questions must have exactly 4 options.",
          path: ["options"],
        });
        return;
      }
      const normalizedSet = new Set(q.options.map((o) => o.trim().toLowerCase()));
      if (normalizedSet.size !== 4) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "MCQ options must be 4 distinct choices.",
          path: ["options"],
        });
      }
      const trimmedOptions = q.options.map((o) => o.trim());
      if (!trimmedOptions.includes(q.correct_answer.trim())) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "MCQ correct_answer must exactly match one of the 4 options.",
          path: ["correct_answer"],
        });
      }
    } else if (q.format === "true_false") {
      const norm = q.correct_answer.trim().toLowerCase();
      if (norm !== "true" && norm !== "false") {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "true_false correct_answer must be 'True' or 'False'.",
          path: ["correct_answer"],
        });
      }
    }
  })
  .transform((q) => {
    if (q.format === "true_false") {
      const norm = q.correct_answer.trim().toLowerCase();
      return {
        ...q,
        options: ["True", "False"],
        correct_answer: norm === "true" ? "True" : "False",
      };
    }
    if (q.format === "short_answer") {
      return {
        ...q,
        options: null,
      };
    }
    return {
      ...q,
      options: q.options ?? null,
    };
  });
export type QuizQuestion = z.infer<typeof QuizQuestionSchema>;

export const QuizPayloadSchema = z.object({
  title: z.string().min(1),
  difficulty_filter: z.string().default("mixed"),
  topic_filter: z.string().nullable().optional(),
  questions: z.array(QuizQuestionSchema).min(1),
});
export type QuizPayload = z.infer<typeof QuizPayloadSchema>;

export const FlaggedItemSchema = z.object({
  target: z.enum(["notes", "glossary", "quiz"]),
  location: z.string().min(1),
  claim: z.string().min(1),
  reason: z.string().min(1),
});
export type FlaggedItem = z.infer<typeof FlaggedItemSchema>;

export const VerificationBatchResultSchema = z.object({
  grounded: z.boolean(),
  grounding_score: z.number().min(0).max(1),
  checked_claims_count: z.number().int().nonnegative(),
  flagged_items: z.array(FlaggedItemSchema).default([]),
  summary: z.string(),
});
export type VerificationBatchResult = z.infer<typeof VerificationBatchResultSchema>;

export const VerificationReportSchema = z.object({
  status: VerificationStatusSchema.default("completed"),
  grounded: z.boolean(),
  grounding_score: z.number().min(0).max(1),
  checked_claims_count: z.number().int().nonnegative(),
  flagged_items: z.array(FlaggedItemSchema).default([]),
  summary: z.string(),
  batches: z
    .object({
      notes: VerificationStatusSchema.optional(),
      glossary: VerificationStatusSchema.optional(),
      quiz: VerificationStatusSchema.optional(),
    })
    .optional(),
});
export type VerificationReport = z.infer<typeof VerificationReportSchema>;

export const ContextAdaptationTermsSchema = z.object({
  technical_terms: z.array(z.string()).default([]),
  names: z.array(z.string()).default([]),
  abbreviations: z.array(z.string()).default([]),
  formulas: z.array(z.string()).default([]),
});
export type ContextAdaptationTerms = z.infer<typeof ContextAdaptationTermsSchema>;

export const TranscriptCorrectionItemSchema = z.object({
  index: z.number().int().nonnegative(),
  corrected_text: z.string(),
  confidence: z.number().min(0).max(1),
  reason: z.string().default(""),
});
export type TranscriptCorrectionItem = z.infer<typeof TranscriptCorrectionItemSchema>;

export const TranscriptCorrectionBatchSchema = z.object({
  corrections: z.array(TranscriptCorrectionItemSchema).default([]),
});
export type TranscriptCorrectionBatch = z.infer<typeof TranscriptCorrectionBatchSchema>;

export const SegmentClassificationItemSchema = z.object({
  index: z.number().int().nonnegative(),
  classification: SegmentClassificationTypeSchema,
  is_important_callout: z.boolean().default(false),
  possible_misstatement: z.boolean().default(false),
  reason: z.string().default(""),
});
export type SegmentClassificationItem = z.infer<typeof SegmentClassificationItemSchema>;

export const SegmentClassificationBatchSchema = z.object({
  items: z.array(SegmentClassificationItemSchema).default([]),
});
export type SegmentClassificationBatch = z.infer<typeof SegmentClassificationBatchSchema>;

export const SegmentClassifyAndCorrectBatchSchema = z.object({
  items: z.array(SegmentClassificationItemSchema).default([]),
  corrections: z.array(TranscriptCorrectionItemSchema).default([]),
});
export type SegmentClassifyAndCorrectBatch = z.infer<typeof SegmentClassifyAndCorrectBatchSchema>;

export const CreateLectureJobInputSchema = z.object({
  input_type: InputTypeSchema,
  source_url: z.string().url().optional(),
  storage_path: z.string().optional(),
  local_path: z.string().optional(),
  raw_text: z.string().optional(),
  title: z.string().min(1).default("Untitled Lecture"),
  subject: z.string().default(""),
  language: LanguageHintSchema.default("mixed"),
  script_preference: ScriptPreferenceSchema.default("mixed"),
  technical_terms: z.array(z.string()).default([]),
  reference_url: z.string().url().optional(),
  reference_text: z.string().optional(),
  num_questions: z.number().int().min(1).max(20).default(6),
  difficulty: DifficultyFilterSchema.default("mixed"),
  topic: z.string().optional(),
  rights_confirmed: z.boolean().default(true),
});
export type CreateLectureJobInput = z.infer<typeof CreateLectureJobInputSchema>;

export interface QuizQuestionGrade {
  id: number;
  prompt: string;
  format: QuestionFormat;
  user_answer: string;
  correct_answer: string;
  is_correct: boolean;
  explanation: string;
  source_section: string;
  source_timestamp: string;
}

export interface QuizGradeResult {
  total: number;
  correct: number;
  score_percent: number;
  results: QuizQuestionGrade[];
  missed: QuizQuestionGrade[];
}
