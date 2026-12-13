import type {
  LanguageHint,
  QuizGradeResult,
  QuizPayload,
  QuizQuestionGrade,
  ScriptPreference,
} from "./schemas.js";

/**
 * Normalize saved or external language hints.
 * Maps legacy "hi" and any unknown value safely to "mixed".
 */
export function normalizeLanguageHint(value: unknown): LanguageHint {
  if (typeof value !== "string") return "mixed";
  const norm = value.trim().toLowerCase();
  if (norm === "ur") return "ur";
  if (norm === "en") return "en";
  if (norm === "mixed" || norm === "hi") return "mixed";
  return "mixed";
}

/**
 * Normalize saved or external script preferences.
 * Maps legacy values ("auto", "roman", "devanagari") and unknown values safely.
 */
export function normalizeScriptPreference(value: unknown): ScriptPreference {
  if (typeof value !== "string") return "mixed";
  const norm = value.trim().toLowerCase();
  if (norm === "english" || norm === "roman") return "english";
  if (norm === "urdu" || norm === "devanagari") return "urdu";
  if (norm === "mixed" || norm === "auto") return "mixed";
  return "mixed";
}

/**
 * Format seconds as `hh:mm:ss`.
 */
export function formatTimestamp(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  return `${String(hrs).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export const ARABIC_SCRIPT_RE =
  /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;

const ARABIC_SCRIPT_RUN_RE =
  /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]+(?:\s+[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]+)*/g;

/**
 * Strip any leaked Urdu/Arabic-script spans from English-only study outputs,
 * replacing them with `[unclear at hh:mm:ss]`, `[unclear at page N]`, `[unclear at slide N]`, or `[unclear]`.
 */
export function sanitizeEnglishStudyText(text: string, fallbackLocation?: string): string {
  if (!ARABIC_SCRIPT_RE.test(text)) return text;
  const resolveMarker = (line: string): string => {
    const tsMatch = line.match(/\b(\d{2}:\d{2}:\d{2})\b/);
    if (tsMatch) return `[unclear at ${tsMatch[1]}]`;
    const pageMatch = line.match(/\bPage\s+(\d+)\b/i);
    if (pageMatch) return `[unclear at page ${pageMatch[1]}]`;
    const slideMatch = line.match(/\bSlide\s+(\d+)\b/i);
    if (slideMatch) return `[unclear at slide ${slideMatch[1]}]`;
    if (fallbackLocation) {
      const fbPage = fallbackLocation.match(/\bPage\s+(\d+)\b/i);
      if (fbPage) return `[unclear at page ${fbPage[1]}]`;
      const fbSlide = fallbackLocation.match(/\bSlide\s+(\d+)\b/i);
      if (fbSlide) return `[unclear at slide ${fbSlide[1]}]`;
      return `[unclear at ${fallbackLocation}]`;
    }
    return "[unclear]";
  };
  return text
    .split(/\r?\n/)
    .map((line) => {
      if (!ARABIC_SCRIPT_RE.test(line)) return line;
      const marker = resolveMarker(line);
      return line.replace(ARABIC_SCRIPT_RUN_RE, marker).replace(/\s{2,}/g, " ").trimEnd();
    })
    .join("\n");
}

/**
 * Wrap any line containing Urdu/Arabic-script characters in Unicode bidi isolates (U+2067 ... U+2069).
 */
export function wrapRtlLinesWithUnicodeIsolates(markdown: string): string {
  return markdown
    .split(/\r?\n/)
    .map((line) => {
      if (!ARABIC_SCRIPT_RE.test(line)) return line;
      if (line.startsWith("\u2067") && line.endsWith("\u2069")) return line;
      return `\u2067${line}\u2069`;
    })
    .join("\n");
}

export function slugifyHeading(text: string): string {
  const slug = text
    .trim()
    .toLowerCase()
    .replace(/[^\w\s-]/g, "")
    .replace(/[\s_]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "section";
}

/**
 * Ensure chunk notes only use H2 (##) and H3 (###) so H1 is reserved for document title.
 */
export function normalizeChunkHeadings(md: string): string {
  const outLines: string[] = [];
  for (const line of md.split(/\r?\n/)) {
    const match = line.match(/^(#{1,6})\s+(.*)$/);
    if (match) {
      let level = match[1].length;
      if (level === 1) level = 2;
      else if (level > 3) level = 3;
      outLines.push(`${"#".repeat(level)} ${match[2].trim()}`);
    } else {
      outLines.push(line);
    }
  }
  return outLines.join("\n").trim();
}

/**
 * Build a deterministic Markdown Table of Contents from ## and ### headings.
 * Never lists the Table of Contents heading itself.
 */
export function buildTableOfContents(markdownBody: string): string {
  const tocLines: string[] = ["## Table of Contents", ""];
  const seenSlugs = new Map<string, number>();

  for (const line of markdownBody.split(/\r?\n/)) {
    const match = line.match(/^(#{2,3})\s+(.*)$/);
    if (!match) continue;
    const level = match[1].length;
    const headingText = match[2].trim();
    if (/^table of contents$/i.test(headingText)) continue;
    const baseSlug = slugifyHeading(headingText);
    const count = seenSlugs.get(baseSlug) ?? 0;
    seenSlugs.set(baseSlug, count + 1);
    const slug = count === 0 ? baseSlug : `${baseSlug}-${count}`;
    const indent = level === 2 ? "" : "  ";
    tocLines.push(`${indent}- [${headingText}](#${slug})`);
  }

  if (tocLines.length === 2) {
    tocLines.push("- *(No sections detected)*");
  }
  return tocLines.join("\n");
}

/**
 * Remove duplicate bullet lines within each heading section while preserving order and sub-items.
 */
export function deduplicateMarkdownBullets(markdown: string): string {
  const out: string[] = [];
  let seenInSection = new Set<string>();

  for (const line of markdown.split(/\r?\n/)) {
    if (/^#{1,6}\s+/.test(line)) {
      seenInSection = new Set<string>();
      out.push(line);
      continue;
    }
    const bulletMatch = line.match(/^(\s*[-*]\s+)(.+)$/);
    if (bulletMatch) {
      const normalized = bulletMatch[2].trim().replace(/\s+/g, " ").toLowerCase();
      if (normalized && seenInSection.has(normalized)) {
        continue;
      }
      if (normalized) seenInSection.add(normalized);
    }
    out.push(line);
  }

  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Extract raw JSON payload from optional markdown code fences or surrounding prose.
 */
export function stripJsonFences(raw: string): string {
  const text = raw.trim();
  const fenceMatch = text.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
  if (fenceMatch) {
    return fenceMatch[1].trim();
  }
  const firstBrace = text.indexOf("{");
  const firstBracket = text.indexOf("[");
  const candidates = [firstBrace, firstBracket].filter((idx) => idx !== -1);
  if (candidates.length === 0) return text;
  const start = Math.min(...candidates);
  const end = Math.max(text.lastIndexOf("}"), text.lastIndexOf("]"));
  if (end > start) {
    return text.slice(start, end + 1).trim();
  }
  return text;
}

/**
 * Grade user answers against a validated QuizPayload and return missed-question review links.
 */
export function gradeQuiz(quiz: QuizPayload, userAnswers: Record<number, string>): QuizGradeResult {
  const results: QuizQuestionGrade[] = [];
  let correctCount = 0;

  for (const q of quiz.questions) {
    const given = (userAnswers[q.id] ?? "").trim();
    const expected = q.correct_answer.trim();
    let isCorrect = false;

    if (q.format === "mcq" || q.format === "true_false") {
      isCorrect = given.toLowerCase() === expected.toLowerCase();
    } else {
      const expTokens = new Set(expected.toLowerCase().split(/\s+/).filter((w) => w.length > 2));
      const givTokens = new Set(given.toLowerCase().split(/\s+/).filter((w) => w.length > 2));
      if (expTokens.size === 0) {
        isCorrect = given.toLowerCase() === expected.toLowerCase();
      } else {
        let shared = 0;
        for (const tok of expTokens) {
          if (givTokens.has(tok)) shared += 1;
        }
        const overlap = shared / expTokens.size;
        isCorrect = given.toLowerCase() === expected.toLowerCase() || overlap >= 0.6;
      }
    }

    if (isCorrect) correctCount += 1;

    results.push({
      id: q.id,
      prompt: q.prompt,
      format: q.format,
      user_answer: given,
      correct_answer: q.correct_answer,
      is_correct: isCorrect,
      explanation: q.explanation,
      source_section: q.source_section,
      source_timestamp: q.source_timestamp,
    });
  }

  const total = quiz.questions.length;
  const scorePercent = total > 0 ? Math.round((correctCount / total) * 1000) / 10 : 0;
  const missed = results.filter((r) => !r.is_correct);
  return {
    total,
    correct: correctCount,
    score_percent: scorePercent,
    results,
    missed,
  };
}
