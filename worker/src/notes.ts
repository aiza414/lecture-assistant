import {
  buildTableOfContents,
  deduplicateMarkdownBullets,
  formatTimestamp,
  GlossaryOutputSchema,
  normalizeChunkHeadings,
  sanitizeEnglishStudyText,
  type GlossaryTerm,
  type LanguageHint,
  type ScriptPreference,
  type TranscriptSegment,
} from "@lecture-assistant/shared";
import type { CheckpointAdapter } from "./checkpoint.js";
import type { TextChunk } from "./chunker.js";
import type { OpenRouterClient } from "./llmClient.js";
import {
  buildGlossarySystemPrompt,
  buildNotesSystemPrompt,
  detectDocumentLanguage,
  isMediaSourceKind,
} from "./prompts.js";

export interface NoteChunkRecord {
  chunkIndex: number;
  startLabel: string;
  endLabel: string;
  topicsCovered: string[];
  markdownNotes: string;
  failed?: boolean;
  error?: string;
}

export interface NotesBundle {
  title: string;
  notesMarkdown: string;
  glossary: GlossaryTerm[];
  chunkRecords: NoteChunkRecord[];
  excludedMarkdown: string;
  failedChunkIndices?: number[];
}

function stripOuterMarkdownFence(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/^```(?:markdown|md)?\s*\r?\n([\s\S]*?)\r?\n```\s*$/i);
  return match ? match[1].trim() : trimmed;
}

function extractTopicsFromMarkdown(md: string): string[] {
  const topics: string[] = [];
  for (const line of md.split(/\r?\n/)) {
    const m = line.match(/^#{2,3}\s+(.+)$/);
    if (m) {
      const heading = m[1].trim();
      if (heading && !/^table of contents$/i.test(heading)) {
        topics.push(heading);
      }
    }
  }
  return topics;
}

const NOISE_HEADING_RE = /^(?:greetings?|salam|intro(?:ductory)?\s+chatter|lecture\s+begins|noise|mic\s+check|administrative)(?:\s*\([^)]*\))?$/i;

function removeEmptyAndNoiseSections(md: string): string {
  const lines = md.split(/\r?\n/);
  const sections: Array<{ heading: string | null; body: string[] }> = [];
  let current: { heading: string | null; body: string[] } = { heading: null, body: [] };

  for (const line of lines) {
    if (/^#{2,3}\s+/.test(line)) {
      sections.push(current);
      current = { heading: line, body: [] };
    } else {
      current.body.push(line);
    }
  }
  sections.push(current);

  const kept: string[] = [];
  for (let i = 0; i < sections.length; i++) {
    const sec = sections[i];
    if (!sec.heading) {
      const bodyStr = sec.body.join("\n").trim();
      if (bodyStr) kept.push(bodyStr);
      continue;
    }
    const headingTitle = sec.heading.replace(/^#{2,3}\s+/, "").trim();
    if (NOISE_HEADING_RE.test(headingTitle)) continue;

    const bodyStr = sec.body.join("\n").trim();
    const isH2WithChildH3 =
      sec.heading.startsWith("## ") &&
      !bodyStr &&
      i + 1 < sections.length &&
      Boolean(sections[i + 1].heading?.startsWith("### "));
    if (!bodyStr && !isH2WithChildH3) continue;

    kept.push(bodyStr ? `${sec.heading}\n\n${bodyStr}` : sec.heading);
  }

  return kept.join("\n\n").trim();
}

function formatExcludedMarkdown(excludedSegments: TranscriptSegment[]): string {
  if (excludedSegments.length === 0) return "";
  const lines = [
    "<details>",
    `<summary>Excluded Segments (Administrative & Off-Topic: ${excludedSegments.length})</summary>`,
    "",
  ];
  for (const seg of excludedSegments) {
    lines.push(
      `- **[${formatTimestamp(seg.start_sec)}-${formatTimestamp(seg.end_sec)}]** (${seg.classification}): ${seg.text}`
    );
  }
  lines.push("", "</details>");
  return lines.join("\n");
}

function formatGlossaryMarkdown(glossary: GlossaryTerm[]): string {
  const lines = ["## Key-Terms Glossary", ""];
  if (glossary.length === 0) {
    lines.push("*No glossary terms extracted.*");
    return lines.join("\n");
  }
  lines.push("| Term | Definition | Source |");
  lines.push("| --- | --- | --- |");
  for (const item of glossary) {
    const term = item.term.replace(/\|/g, "\\|").trim();
    const defn = item.definition.replace(/\|/g, "\\|").trim();
    const loc = item.location.replace(/\|/g, "\\|").trim();
    lines.push(`| **${term}** | ${defn} | ${loc} |`);
  }
  return lines.join("\n");
}

function sanitizeStudyField(
  text: string,
  outputLanguage: ScriptPreference,
  fallbackLocation?: string
): string {
  return outputLanguage === "english"
    ? sanitizeEnglishStudyText(text, fallbackLocation)
    : text.trim();
}

function deduplicateGlossary(
  terms: GlossaryTerm[],
  outputLanguage: ScriptPreference = "english"
): GlossaryTerm[] {
  const seen = new Set<string>();
  const out: GlossaryTerm[] = [];
  for (const t of terms) {
    const key = t.term.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({
      term: sanitizeStudyField(t.term.trim(), outputLanguage, t.location),
      definition: sanitizeStudyField(t.definition.trim(), outputLanguage, t.location),
      location: sanitizeStudyField(t.location.trim(), outputLanguage),
    });
  }
  return out;
}

async function generateGlossaryFromNotes(
  notesBody: string,
  llm: OpenRouterClient,
  technicalTerms: string[],
  outputLanguage: ScriptPreference = "english"
): Promise<GlossaryTerm[]> {
  const excerpt = notesBody.slice(0, 24_000);
  const termsHint = technicalTerms.length > 0 ? technicalTerms.join(", ") : "None";
  const parsed = await llm.completeJson(
    [
      { role: "system", content: buildGlossarySystemPrompt(outputLanguage) },
      {
        role: "user",
        content: `Output Language: ${outputLanguage}\nCustom vocabulary hints: ${termsHint}\n\nFinished Study Notes:\n${excerpt}`,
      },
    ],
    GlossaryOutputSchema,
    {
      schemaName: "GlossaryOutput",
      schemaHint: '{ "terms": [{ "term": "...", "definition": "...", "location": "00:01:00" }] }',
      temperature: 0.1,
      maxTokens: 4096,
      repairAttempts: 1,
    }
  );
  return deduplicateGlossary(parsed.terms, outputLanguage);
}

export async function generateNotesMapReduce(
  chunks: TextChunk[],
  llm: OpenRouterClient,
  options: {
    checkpoint?: CheckpointAdapter;
    lectureTitle?: string;
    subject?: string;
    language?: LanguageHint;
    outputLanguage?: ScriptPreference;
    technicalTerms?: string[];
    sourceKind?: string;
    excludedSegments?: TranscriptSegment[];
    hasMissingVisualCue?: boolean;
    onProgress?: (msg: string) => void;
  }
): Promise<NotesBundle> {
  if (chunks.length === 0) {
    throw new Error("Cannot generate notes from empty chunks.");
  }

  const ckpt = options.checkpoint;
  const title = options.lectureTitle?.trim() || "Lecture Study Notes";
  const subject = options.subject?.trim() || "General";
  const terms = options.technicalTerms ?? [];
  const sourceKind = options.sourceKind ?? "audio";
  const outputLanguage: ScriptPreference =
    options.outputLanguage ??
    (isMediaSourceKind(sourceKind)
      ? "english"
      : detectDocumentLanguage(chunks.map((c) => c.text).join("\n")));
  const excludedSegments = options.excludedSegments ?? [];

  if (ckpt) {
    const cachedNotes = await ckpt.loadText("notes.md");
    const cachedGlossary = await ckpt.loadJson<GlossaryTerm[]>("glossary.json");
    const cachedChunks: NoteChunkRecord[] = [];
    for (const ch of chunks) {
      const rec = await ckpt.loadJson<NoteChunkRecord>(
        `chunk_notes/${String(ch.index).padStart(4, "0")}.json`
      );
      if (rec) cachedChunks.push(rec);
    }
    if (
      cachedNotes &&
      cachedGlossary &&
      cachedChunks.length === chunks.length &&
      cachedChunks.every((c) => !c.failed)
    ) {
      return {
        title,
        notesMarkdown: cachedNotes,
        glossary: cachedGlossary,
        chunkRecords: cachedChunks,
        excludedMarkdown: formatExcludedMarkdown(excludedSegments),
        failedChunkIndices: [],
      };
    }
  }

  const systemPrompt = buildNotesSystemPrompt(sourceKind, outputLanguage);
  const vocabLine = terms.length > 0 ? terms.join(", ") : "None provided";
  const topicsSoFar: string[] = [];
  const chunkRecords: NoteChunkRecord[] = [];

  for (const chunk of chunks) {
    const ckptKey = `chunk_notes/${String(chunk.index).padStart(4, "0")}.json`;
    if (ckpt) {
      const cached = await ckpt.loadJson<NoteChunkRecord>(ckptKey);
      if (cached && !cached.failed) {
        chunkRecords.push(cached);
        topicsSoFar.push(...cached.topicsCovered);
        options.onProgress?.(
          `Resumed notes for chunk ${chunk.index + 1}/${chunks.length} (${chunk.startLabel}-${chunk.endLabel}).`
        );
        continue;
      }
    }

    options.onProgress?.(
      `Generating study notes for chunk ${chunk.index + 1}/${chunks.length} (${chunk.startLabel}-${chunk.endLabel})...`
    );

    const rollingContext =
      topicsSoFar.length > 0 ? topicsSoFar.slice(-15).join(", ") : "Start of lecture";

    const userPrompt = [
      `Lecture Title: ${title}`,
      `Subject: ${subject}`,
      `Output Language: ${outputLanguage}`,
      `Technical Terms: ${vocabLine}`,
      `Chunk ${chunk.index + 1} of ${chunks.length} (${chunk.startLabel} to ${chunk.endLabel})`,
      `Topics covered so far: ${rollingContext}`,
      "",
      `Source Content:\n${chunk.text}`,
    ].join("\n");

    try {
      const rawMarkdown = await llm.complete(
        [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt },
        ],
        {
          temperature: 0.15,
          maxTokens: 8000,
        }
      );

      const stripped = stripOuterMarkdownFence(rawMarkdown);
      const normalized = normalizeChunkHeadings(stripped);
      const sanitizedNormalized =
        outputLanguage === "english"
          ? sanitizeEnglishStudyText(normalized, chunk.startLabel)
          : normalized;
      const cleanedMd = deduplicateMarkdownBullets(
        removeEmptyAndNoiseSections(sanitizedNormalized)
      );
      if (!cleanedMd || cleanedMd.length < 10) {
        throw new Error(`Chunk ${chunk.index + 1} produced empty Markdown notes.`);
      }

      const rec: NoteChunkRecord = {
        chunkIndex: chunk.index,
        startLabel: chunk.startLabel,
        endLabel: chunk.endLabel,
        topicsCovered: extractTopicsFromMarkdown(cleanedMd).map((t) =>
          sanitizeStudyField(t, outputLanguage, chunk.startLabel)
        ),
        markdownNotes: cleanedMd,
        failed: false,
      };
      if (ckpt) await ckpt.saveJson(ckptKey, rec);
      chunkRecords.push(rec);
      topicsSoFar.push(...rec.topicsCovered);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      options.onProgress?.(
        `[NOTICE] Chunk ${chunk.index + 1}/${chunks.length} failed (${errMsg}); keeping remaining chunks.`
      );
      const failedRec: NoteChunkRecord = {
        chunkIndex: chunk.index,
        startLabel: chunk.startLabel,
        endLabel: chunk.endLabel,
        topicsCovered: [],
        markdownNotes: `## Section (${chunk.startLabel}-${chunk.endLabel})\n\n> **Notice:** Note generation failed for this section (${errMsg}). Click **Retry notes** to regenerate.`,
        failed: true,
        error: errMsg,
      };
      if (ckpt) await ckpt.saveJson(ckptKey, failedRec);
      chunkRecords.push(failedRec);
    }
  }

  const failedChunkIndices = chunkRecords.filter((r) => r.failed).map((r) => r.chunkIndex);
  const mergedBody = deduplicateMarkdownBullets(
    removeEmptyAndNoiseSections(
      chunkRecords
        .map((r) => r.markdownNotes)
        .join("\n\n")
        .trim()
    )
  );

  const visualNotice =
    isMediaSourceKind(sourceKind) && options.hasMissingVisualCue
      ? "> **Visual Content Notice:** This lecture contains long pauses or references to slides/board work. Some visual content may be missing from audio—consider uploading the lecture slides as a document.\n\n"
      : "";

  const excludedMd = formatExcludedMarkdown(excludedSegments);

  if (failedChunkIndices.length > 0) {
    const partialToc = buildTableOfContents(mergedBody);
    const rawPartialMarkdown = `# ${title}\n\n${visualNotice}${partialToc}\n\n---\n\n${mergedBody}\n`;
    const partialMarkdown =
      outputLanguage === "english"
        ? sanitizeEnglishStudyText(rawPartialMarkdown)
        : rawPartialMarkdown;
    return {
      title,
      notesMarkdown: partialMarkdown,
      glossary: [],
      chunkRecords,
      excludedMarkdown: excludedMd,
      failedChunkIndices,
    };
  }

  options.onProgress?.("Merging notes in original order and building glossary...");
  const glossary = await generateGlossaryFromNotes(mergedBody, llm, terms, outputLanguage);
  const glossaryMd = formatGlossaryMarkdown(glossary);

  const fullBody = [mergedBody, glossaryMd].join("\n\n").trim();
  const tocMd = buildTableOfContents(fullBody);
  const rawFinalMarkdown = `# ${title}\n\n${visualNotice}${tocMd}\n\n---\n\n${fullBody}\n`;
  const finalMarkdown =
    outputLanguage === "english" ? sanitizeEnglishStudyText(rawFinalMarkdown) : rawFinalMarkdown;

  if (ckpt) {
    await ckpt.saveText("notes.md", finalMarkdown);
    await ckpt.saveJson("glossary.json", glossary);
  }

  return {
    title,
    notesMarkdown: finalMarkdown,
    glossary,
    chunkRecords,
    excludedMarkdown: excludedMd,
    failedChunkIndices: [],
  };
}
