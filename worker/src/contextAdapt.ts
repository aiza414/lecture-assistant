import {
  ContextAdaptationTermsSchema,
  formatTimestamp,
  TranscriptCorrectionBatchSchema,
  type TranscriptCorrectionItem,
  type TranscriptSegment,
} from "@lecture-assistant/shared";
import type { CheckpointAdapter } from "./checkpoint.js";
import type { OpenRouterClient } from "./llmClient.js";

const PASS1_SYSTEM_PROMPT = [
  "You are building a domain vocabulary hint list for an academic lecture before transcription & note-taking.",
  "Given the lecture title, subject, user-supplied terms, and any reference text or slides, extract:",
  "- technical_terms: domain concepts, processes, entities",
  "- names: scientists, authors, historical figures, libraries",
  "- abbreviations: acronyms and symbols",
  "- formulas: key named equations or notation",
  "Return ONLY valid JSON matching `{ \"technical_terms\": string[], \"names\": string[], \"abbreviations\": string[], \"formulas\": string[] }`.",
].join("\n");

const PASS3_SYSTEM_PROMPT = [
  "You are a careful academic transcript editor performing context-adapted post-ASR correction.",
  "You receive a TARGET window of timestamped segments, NEIGHBORING context segments before/after, and the lecture's TECHNICAL TERMS list.",
  "Rules:",
  "1. Fix likely ASR mis-hearings (e.g. 'contraindication' vs 'condensation', mis-transcribed Hindi-English technical terms) ONLY when the surrounding context strongly supports the fix.",
  "2. Assign a confidence score between 0.0 and 1.0.",
  "3. NEVER guess or rewrite phrasing stylistically. If unsure, return confidence < 0.8 or leave the segment unchanged.",
  "4. Preserve exact meaning and never invent missing words.",
  "Return ONLY valid JSON matching `{ \"corrections\": [{ \"index\": number, \"corrected_text\": string, \"confidence\": number, \"reason\": string }] }`.",
].join("\n");

export function mergeUniqueTerms(...lists: Array<string[] | undefined>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of lists) {
    if (!list) continue;
    for (const raw of list) {
      const cleaned = raw.trim();
      const key = cleaned.toLowerCase();
      if (!cleaned || seen.has(key)) continue;
      seen.add(key);
      out.push(cleaned);
    }
  }
  return out;
}

/**
 * Pass 1: Extract technical terms, names, abbreviations, and formulas from title/subject/reference/slides.
 */
export async function extractLectureTermHints(params: {
  title?: string;
  subject?: string;
  referenceText?: string;
  userTerms?: string[];
  llm?: OpenRouterClient;
  checkpoint?: CheckpointAdapter;
}): Promise<string[]> {
  const ckpt = params.checkpoint;
  if (ckpt) {
    const cached = await ckpt.loadJson<string[]>("term_hints.json");
    if (cached) return cached;
  }

  const userTerms = params.userTerms ?? [];
  const hasContext =
    Boolean(params.title?.trim()) ||
    Boolean(params.subject?.trim()) ||
    Boolean(params.referenceText?.trim());

  if (!params.llm || !hasContext) {
    const merged = mergeUniqueTerms(userTerms);
    if (ckpt) await ckpt.saveJson("term_hints.json", merged);
    return merged;
  }

  try {
    const refExcerpt = (params.referenceText ?? "").slice(0, 14_000);
    const extracted = await params.llm.completeJson(
      [
        { role: "system", content: PASS1_SYSTEM_PROMPT },
        {
          role: "user",
          content: [
            `Title: ${params.title || "Untitled Lecture"}`,
            `Subject: ${params.subject || "General"}`,
            `User Terms: ${userTerms.join(", ") || "None"}`,
            refExcerpt ? `\nReference / Slides Excerpt:\n${refExcerpt}` : "",
          ].join("\n"),
        },
      ],
      ContextAdaptationTermsSchema,
      {
        schemaName: "ContextAdaptationTerms",
        schemaHint:
          '{ "technical_terms": ["..."], "names": ["..."], "abbreviations": ["..."], "formulas": ["..."] }',
        temperature: 0.1,
        maxTokens: 2048,
      }
    );

    const merged = mergeUniqueTerms(
      userTerms,
      extracted.technical_terms,
      extracted.names,
      extracted.abbreviations,
      extracted.formulas
    );
    if (ckpt) await ckpt.saveJson("term_hints.json", merged);
    return merged;
  } catch {
    const merged = mergeUniqueTerms(userTerms);
    if (ckpt) await ckpt.saveJson("term_hints.json", merged);
    return merged;
  }
}

/**
 * Pure decision gate: NEVER change text when confidence < threshold (default 0.8).
 * Always preserve `original_text`.
 */
export function applyCorrectionIfConfident(
  segment: TranscriptSegment,
  correction: TranscriptCorrectionItem | undefined,
  confidenceThreshold = 0.8
): TranscriptSegment {
  const original = segment.original_text ?? segment.text;
  if (!correction) {
    return { ...segment, original_text: original };
  }

  const conf = Math.max(0, Math.min(1, correction.confidence));
  const candidate = correction.corrected_text.trim();

  if (conf < confidenceThreshold || !candidate || candidate === segment.text.trim()) {
    return {
      ...segment,
      original_text: original,
      text: segment.text, // unchanged!
      correction_confidence: conf,
    };
  }

  const flags = [...segment.flags];
  if (!flags.includes("context_corrected")) {
    flags.push("context_corrected");
  }

  return {
    ...segment,
    original_text: original,
    text: candidate,
    correction_confidence: conf,
    flags,
  };
}

/**
 * Pass 3: Windowed transcript correction using term hints + neighboring context.
 * Only replaces text when LLM confidence >= confidenceThreshold (default 0.8).
 */
export async function correctTranscriptWindows(
  segments: TranscriptSegment[],
  termHints: string[],
  llm: OpenRouterClient,
  options?: {
    checkpoint?: CheckpointAdapter;
    windowSize?: number;
    neighborOverlap?: number;
    confidenceThreshold?: number;
    onProgress?: (msg: string) => void;
  }
): Promise<TranscriptSegment[]> {
  const ckpt = options?.checkpoint;
  if (ckpt) {
    const cached = await ckpt.loadJson<TranscriptSegment[]>("corrected_segments.json");
    if (cached) return cached;
  }

  const windowSize = options?.windowSize ?? 15;
  const neighborOverlap = options?.neighborOverlap ?? 3;
  const confidenceThreshold = options?.confidenceThreshold ?? 0.8;

  const speechIndices = segments
    .map((s, idx) => (s.is_silence_gap ? -1 : idx))
    .filter((idx) => idx !== -1);

  if (speechIndices.length === 0) {
    return segments;
  }

  const result: TranscriptSegment[] = segments.map((s) => ({
    ...s,
    original_text: s.original_text ?? s.text,
  }));

  for (let start = 0; start < speechIndices.length; start += windowSize) {
    const targetIndices = speechIndices.slice(start, start + windowSize);
    const ckptKey = `corrections/win_${String(start).padStart(4, "0")}.json`;
    let corrections: TranscriptCorrectionItem[] | null = null;

    if (ckpt) {
      corrections = await ckpt.loadJson<TranscriptCorrectionItem[]>(ckptKey);
    }

    if (!corrections) {
      const prevIndices = speechIndices.slice(Math.max(0, start - neighborOverlap), start);
      const nextIndices = speechIndices.slice(
        start + windowSize,
        start + windowSize + neighborOverlap
      );

      const formatLines = (idxs: number[]) =>
        idxs
          .map((idx) => `[${idx}] (${formatTimestamp(result[idx].start_sec)}) ${result[idx].text}`)
          .join("\n");

      try {
        const resp = await llm.completeJson(
          [
            { role: "system", content: PASS3_SYSTEM_PROMPT },
            {
              role: "user",
              content: [
                `Technical Terms: ${termHints.slice(0, 60).join(", ") || "None"}`,
                prevIndices.length > 0 ? `\nPREVIOUS CONTEXT:\n${formatLines(prevIndices)}` : "",
                `\nTARGET SEGMENTS TO CHECK:\n${formatLines(targetIndices)}`,
                nextIndices.length > 0 ? `\nFOLLOWING CONTEXT:\n${formatLines(nextIndices)}` : "",
              ].join("\n"),
            },
          ],
          TranscriptCorrectionBatchSchema,
          {
            schemaName: "TranscriptCorrectionBatch",
            schemaHint:
              '{ "corrections": [{ "index": 0, "corrected_text": "...", "confidence": 0.92, "reason": "..." }] }',
            temperature: 0.0,
            maxTokens: 4096,
          }
        );
        corrections = resp.corrections;
        if (ckpt) await ckpt.saveJson(ckptKey, corrections);
      } catch (err) {
        options?.onProgress?.(
          `[NOTICE] Context correction window ${start} skipped (${
            err instanceof Error ? err.message : String(err)
          }); keeping original ASR text.`
        );
        corrections = [];
      }
    }

    const byIndex = new Map(corrections.map((c) => [c.index, c]));
    for (const idx of targetIndices) {
      result[idx] = applyCorrectionIfConfident(result[idx], byIndex.get(idx), confidenceThreshold);
    }
  }

  if (ckpt) {
    await ckpt.saveJson("corrected_segments.json", result);
  }
  return result;
}
