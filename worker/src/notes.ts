import {
  buildTableOfContents,
  ChunkNotesOutputSchema,
  formatTimestamp,
  GlossaryOutputSchema,
  normalizeChunkHeadings,
  sanitizeEnglishStudyText,
  type GlossaryTerm,
  type LanguageHint,
  type TranscriptSegment,
} from "@lecture-assistant/shared";
import type { CheckpointAdapter } from "./checkpoint.js";
import type { TextChunk } from "./chunker.js";
import type { OpenRouterClient } from "./llmClient.js";
import { buildNotesSystemPrompt, GLOSSARY_SYSTEM_PROMPT } from "./prompts.js";

export interface NoteChunkRecord {
  chunkIndex: number;
  startLabel: string;
  endLabel: string;
  topicsCovered: string[];
  markdownNotes: string;
}

export interface NotesBundle {
  title: string;
  notesMarkdown: string;
  glossary: GlossaryTerm[];
  chunkRecords: NoteChunkRecord[];
  excludedMarkdown: string;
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

function deduplicateGlossary(terms: GlossaryTerm[]): GlossaryTerm[] {
  const seen = new Set<string>();
  const out: GlossaryTerm[] = [];
  for (const t of terms) {
    const key = t.term.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({
      term: sanitizeEnglishStudyText(t.term.trim()),
      definition: sanitizeEnglishStudyText(t.definition.trim()),
      location: sanitizeEnglishStudyText(t.location.trim()),
    });
  }
  return out;
}

async function generateGlossaryFromNotes(
  notesBody: string,
  llm: OpenRouterClient,
  technicalTerms: string[]
): Promise<GlossaryTerm[]> {
  const excerpt = notesBody.slice(0, 24_000);
  const termsHint = technicalTerms.length > 0 ? technicalTerms.join(", ") : "None";
  const parsed = await llm.completeJson(
    [
      { role: "system", content: GLOSSARY_SYSTEM_PROMPT },
      {
        role: "user",
        content: `Custom vocabulary hints: ${termsHint}\n\nFinished Study Notes:\n${excerpt}`,
      },
    ],
    GlossaryOutputSchema,
    {
      schemaName: "GlossaryOutput",
      schemaHint: '{ "terms": [{ "term": "...", "definition": "...", "location": "00:01:00" }] }',
      temperature: 0.1,
      maxTokens: 4096,
    }
  );
  return deduplicateGlossary(parsed.terms);
}

export async function generateNotesMapReduce(
  chunks: TextChunk[],
  llm: OpenRouterClient,
  options: {
    checkpoint?: CheckpointAdapter;
    lectureTitle?: string;
    subject?: string;
    language?: LanguageHint;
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
  const language = options.language ?? "mixed";
  const terms = options.technicalTerms ?? [];
  const sourceKind = options.sourceKind ?? "audio";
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
    if (cachedNotes && cachedGlossary && cachedChunks.length === chunks.length) {
      return {
        title,
        notesMarkdown: cachedNotes,
        glossary: cachedGlossary,
        chunkRecords: cachedChunks,
        excludedMarkdown: formatExcludedMarkdown(excludedSegments),
      };
    }
  }

  const systemPrompt = buildNotesSystemPrompt(sourceKind);
  const vocabLine = terms.length > 0 ? terms.join(", ") : "None provided";
  const topicsSoFar: string[] = [];
  const chunkRecords: NoteChunkRecord[] = [];

  for (const chunk of chunks) {
    const ckptKey = `chunk_notes/${String(chunk.index).padStart(4, "0")}.json`;
    if (ckpt) {
      const cached = await ckpt.loadJson<NoteChunkRecord>(ckptKey);
      if (cached) {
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
      `Language: ${language}`,
      `Technical Terms: ${vocabLine}`,
      `Chunk ${chunk.index + 1} of ${chunks.length} (${chunk.startLabel} to ${chunk.endLabel})`,
      `Topics covered so far: ${rollingContext}`,
      "",
      `Source Content:\n${chunk.text}`,
    ].join("\n");

    const parsed = await llm.completeJson(
      [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
      ChunkNotesOutputSchema,
      {
        schemaName: "ChunkNotesOutput",
        schemaHint: '{ "topics_covered": ["..."], "markdown_notes": "## Topic (00:00:10)\\n..." }',
        temperature: 0.15,
        maxTokens: 8000,
      }
    );

    const rec: NoteChunkRecord = {
      chunkIndex: chunk.index,
      startLabel: chunk.startLabel,
      endLabel: chunk.endLabel,
      topicsCovered: parsed.topics_covered.map((t) => sanitizeEnglishStudyText(t, chunk.startLabel)),
      markdownNotes: sanitizeEnglishStudyText(
        normalizeChunkHeadings(parsed.markdown_notes),
        chunk.startLabel
      ),
    };
    if (ckpt) await ckpt.saveJson(ckptKey, rec);
    chunkRecords.push(rec);
    topicsSoFar.push(...rec.topicsCovered);
  }

  options.onProgress?.("Merging notes in original order and building glossary...");
  const mergedBody = chunkRecords
    .map((r) => r.markdownNotes)
    .join("\n\n")
    .trim();

  const glossary = await generateGlossaryFromNotes(mergedBody, llm, terms);
  const glossaryMd = formatGlossaryMarkdown(glossary);

  const visualNotice = options.hasMissingVisualCue
    ? "> **Visual Content Notice:** This lecture contains long pauses or references to slides/board work. Some visual content may be missing from audio—consider uploading the lecture slides as a document.\n\n"
    : "";

  const excludedMd = formatExcludedMarkdown(excludedSegments);
  const fullBody = [mergedBody, glossaryMd].join("\n\n").trim();

  const tocMd = buildTableOfContents(`${mergedBody}\n\n${glossaryMd}`);
  const finalMarkdown = sanitizeEnglishStudyText(
    `# ${title}\n\n${visualNotice}${tocMd}\n\n---\n\n${fullBody}\n`
  );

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
  };
}
