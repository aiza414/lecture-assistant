import { deduplicateMarkdownBullets } from "@lecture-assistant/shared";
import type { LectureRow, NotesRow, QuizRow } from "./types";

const URDU_CHAR_RE = /[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/;
const RLI = "\u2067";
const PDI = "\u2069";

function stripInlineMarkdown(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/(\*|_)(.*?)\1/g, "$2")
    .replace(/\s+#+\s*$/, "")
    .trim();
}

function slugifyHeadingUnicode(text: string): string {
  const clean = text
    .normalize("NFKC")
    .toLowerCase()
    .trim()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, "-")
    .replace(/^-+|-+$/g, "");
  return clean || "section";
}

function buildUnicodeTableOfContents(markdown: string): string {
  const entries: { level: 2 | 3; text: string; id: string }[] = [];
  const seen = new Map<string, number>();
  let inCodeBlock = false;

  for (const line of markdown.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) {
      inCodeBlock = !inCodeBlock;
      continue;
    }
    if (inCodeBlock) continue;

    const match = line.match(/^(#{2,3})\s+(.*)$/);
    if (!match) continue;
    const level = match[1].length as 2 | 3;
    const text = stripInlineMarkdown(match[2]);
    const base = slugifyHeadingUnicode(text);
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    const id = count === 0 ? base : `${base}-${count}`;
    entries.push({ level, text, id });
  }

  if (entries.length === 0) return "";
  const tocLines = ["## Table of Contents", ""];
  for (const entry of entries) {
    const indent = entry.level === 3 ? "  " : "";
    tocLines.push(`${indent}- [${entry.text}](#${entry.id})`);
  }
  return tocLines.join("\n");
}

function wrapUrduLinesWithIsolates(markdown: string): string {
  return markdown
    .split(/\r?\n/)
    .map((line) => {
      if (!URDU_CHAR_RE.test(line)) return line;
      if (line.startsWith(RLI) && line.endsWith(PDI)) return line;
      return `${RLI}${line}${PDI}`;
    })
    .join("\n");
}

/**
 * Strip embedded H1 title, Table of Contents, and Glossary sections from saved notes_markdown
 * so the final Markdown export has each exactly once.
 */
export function extractCleanNotesBody(notesMarkdown: string): string {
  const lines = notesMarkdown.split(/\r?\n/);
  const out: string[] = [];
  let skippingSection: "toc" | "glossary" | null = null;
  let seenContent = false;

  for (const line of lines) {
    const h1Match = line.match(/^#\s+/);
    if (h1Match) {
      skippingSection = null;
      continue;
    }

    const h2Match = line.match(/^##\s+(.*)$/);
    if (h2Match) {
      const heading = h2Match[1].trim().toLowerCase();
      if (heading === "table of contents") {
        skippingSection = "toc";
        continue;
      }
      if (heading === "key-terms glossary" || heading === "glossary") {
        skippingSection = "glossary";
        continue;
      }
      skippingSection = null;
      seenContent = true;
      out.push(line);
      continue;
    }

    if (skippingSection === "toc") {
      if (line.trim() === "---") {
        skippingSection = null;
      }
      continue;
    }
    if (skippingSection === "glossary") {
      continue;
    }

    if (!seenContent && line.trim() === "---") {
      continue;
    }

    if (line.trim()) seenContent = true;
    out.push(line);
  }

  return deduplicateMarkdownBullets(out.join("\n").trim());
}

/**
 * Assemble a self-contained Markdown study pack for downloading or copying.
 */
export function buildMarkdownExport(
  lecture: LectureRow,
  notes: NotesRow,
  quiz?: QuizRow | null
): string {
  const cleanBody = extractCleanNotesBody(notes.notes_markdown);
  const glossaryLines: string[] = [];
  if (Array.isArray(notes.glossary) && notes.glossary.length > 0) {
    glossaryLines.push("## Glossary");
    glossaryLines.push("");
    glossaryLines.push("| Term | Definition | Location |");
    glossaryLines.push("| --- | --- | --- |");
    for (const item of notes.glossary) {
      const term = item.term.replace(/\|/g, "\\|");
      const def = item.definition.replace(/\|/g, "\\|");
      const loc = item.location.replace(/\|/g, "\\|");
      glossaryLines.push(`| ${term} | ${def} | ${loc} |`);
    }
  }
  const glossaryBlock = glossaryLines.join("\n").trim();

  const lines: string[] = [];
  lines.push(`# ${lecture.title}`);
  lines.push("");

  const meta: string[] = [];
  if (lecture.subject) meta.push(`**Subject:** ${lecture.subject}`);
  meta.push(`**Language:** ${lecture.language}`);
  meta.push(`**Input Type:** ${lecture.input_type}`);
  if (lecture.source_url) meta.push(`**Source:** ${lecture.source_url}`);
  if (lecture.whisper_models?.length) {
    meta.push(`**ASR Models:** ${lecture.whisper_models.join(", ")}`);
  }
  lines.push(meta.join(" | "));
  lines.push("");

  const tocSource = [cleanBody, glossaryBlock].filter(Boolean).join("\n\n");
  const toc = buildUnicodeTableOfContents(tocSource);
  if (toc) {
    lines.push(toc);
    lines.push("");
  }

  lines.push("---");
  lines.push("");
  if (cleanBody) {
    lines.push(cleanBody);
    lines.push("");
  }

  if (glossaryBlock) {
    lines.push(glossaryBlock);
    lines.push("");
  }

  if (quiz && Array.isArray(quiz.practice_questions) && quiz.practice_questions.length > 0) {
    lines.push("## Practice Questions");
    lines.push("");
    for (const q of quiz.practice_questions) {
      lines.push(`### Q${q.id} (${q.difficulty} · ${q.question_type})`);
      lines.push("");
      lines.push(q.prompt);
      lines.push("");
      lines.push(`- **Answer:** ${q.answer}`);
      lines.push(`- **Explanation:** ${q.explanation}`);
      lines.push(`- **Source:** ${q.source_section} (${q.source_timestamp})`);
      lines.push("");
    }
  }

  if (notes.excluded_markdown?.trim()) {
    lines.push("## Excluded / Non-Lecture Segments");
    lines.push("");
    lines.push(notes.excluded_markdown.trim());
    lines.push("");
  }

  const report = notes.verification_report;
  if (report && typeof report.grounding_score === "number") {
    lines.push("## Verification Report");
    lines.push("");
    lines.push(
      `- **Status:** ${report.status ?? "completed"} | **Grounded:** ${
        report.grounded ? "Yes" : "Needs Review"
      } | **Score:** ${Math.round(report.grounding_score * 100)}% (${
        report.checked_claims_count
      } claims checked)`
    );
    if (report.summary) {
      lines.push(`- **Summary:** ${report.summary}`);
    }
    if (Array.isArray(report.flagged_items) && report.flagged_items.length > 0) {
      lines.push("");
      for (const flag of report.flagged_items) {
        lines.push(`  - **[${flag.target}] ${flag.location}:** ${flag.claim} — *${flag.reason}*`);
      }
    }
    lines.push("");
  }

  return wrapUrduLinesWithIsolates(lines.join("\n"));
}

export function slugifyFilename(title: string): string {
  const clean = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `${clean || "lecture-notes"}.md`;
}
