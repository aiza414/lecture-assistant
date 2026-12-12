import {
  ContextAdaptationTermsSchema,
  formatTimestamp,
  normalizeScriptPreference,
  SegmentClassifyAndCorrectBatchSchema,
  TranscriptCorrectionBatchSchema,
  type ScriptPreference,
  type SegmentClassificationItem,
  type TranscriptCorrectionItem,
  type TranscriptSegment,
} from "@lecture-assistant/shared";
import type { CheckpointAdapter } from "./checkpoint.js";
import type { ClassifiedSegmentsResult } from "./classify.js";
import type { OpenRouterClient } from "./llmClient.js";

const PASS1_SYSTEM_PROMPT = [
  "You are building a concise domain vocabulary hint list for an academic lecture before transcription & note-taking.",
  "Extract ONLY the most important, high-signal terms (at most 80 items total across all four arrays; skip generic words):",
  "- technical_terms: key domain concepts, processes, entities",
  "- names: key scientists, authors, historical figures, libraries",
  "- abbreviations: core acronyms and symbols",
  "- formulas: key named equations or notation",
  "Return ONLY JSON matching `{ \"technical_terms\": string[], \"names\": string[], \"abbreviations\": string[], \"formulas\": string[] }`.",
].join("\n");

const PASS3_SYSTEM_PROMPT = [
  "You are a careful academic transcript editor performing context-adapted post-ASR correction.",
  "You receive a TARGET window of timestamped segments, NEIGHBORING context segments before/after, and the lecture's TECHNICAL TERMS list.",
  "Rules:",
  "1. Fix likely ASR mis-hearings (e.g. 'contraindication' vs 'condensation', mis-transcribed Urdu-English technical terms) ONLY when the surrounding context strongly supports the fix.",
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

    const extractedUnique = mergeUniqueTerms(
      extracted.technical_terms,
      extracted.names,
      extracted.abbreviations,
      extracted.formulas
    );
    const merged = mergeUniqueTerms(userTerms, extractedUnique).slice(
      0,
      Math.max(80, userTerms.length)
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
                `Technical Terms: ${termHints.join(", ") || "None"}`,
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

const IMPORTANT_HINT_RE = /\b(exam|important|star mark|deadline|assignment|quiz|midterm|final|remember this|bahut important)\b/i;

const MERGED_CLASSIFY_CORRECT_SYSTEM_PROMPT = [
  "You are an expert academic transcript editor performing BOTH segment classification AND context-adapted post-ASR correction in ONE pass.",
  "You receive a TARGET window (~2000 words) of timestamped segments, optional NEIGHBORING context segments, and the lecture's TECHNICAL TERMS list.",
  "For EVERY target segment index, return an entry in `items`:",
  "- classification: 'lecture_content' (teaching, examples, formulas, definitions, Q&A about subject), 'administrative' (roll call, deadlines, syllabus logistics, mic checks, breaks), 'off_topic' (jokes, unrelated chatter), or 'unclear' (unintelligible/garbled speech).",
  "- is_important_callout: true if it is an exam hint, deadline, or 'this is important' / 'star mark' emphasis (even if administrative like an exam deadline!).",
  "- possible_misstatement: true ONLY if the statement clearly contradicts well-established basic facts without altering spoken words.",
  "For `corrections`, ONLY check segments NOT marked [HIGH_ASR_CONF]:",
  "1. Fix likely ASR mis-hearings ONLY when surrounding context and Technical Terms strongly support the fix.",
  "2. Assign confidence between 0.0 and 1.0. If unsure, return confidence < 0.8 or omit the segment.",
  "3. NEVER rewrite phrasing stylistically, NEVER guess unclear speech (mark classification='unclear' instead), and NEVER invent content for silence gaps.",
  "Return ONLY JSON matching `{ \"items\": [{ \"index\": number, \"classification\": string, \"is_important_callout\": boolean, \"possible_misstatement\": boolean, \"reason\": string }], \"corrections\": [{ \"index\": number, \"corrected_text\": string, \"confidence\": number, \"reason\": string }] }`.",
].join("\n");

export function isHighWhisperConfidence(seg: TranscriptSegment): boolean {
  if (typeof seg.whisper_avg_logprob !== "number") return false;
  if (seg.flags.includes("low_confidence_negation")) return false;
  const noSpeechOk =
    seg.whisper_no_speech_prob === undefined || seg.whisper_no_speech_prob <= 0.15;
  return seg.whisper_avg_logprob >= -0.35 && noSpeechOk;
}

function splitSpeechIndicesIntoWordWindows(
  segments: TranscriptSegment[],
  speechIndices: number[],
  targetWords: number
): number[][] {
  const windows: number[][] = [];
  let current: number[] = [];
  let currentWords = 0;

  for (const idx of speechIndices) {
    const wc = segments[idx].text.trim().split(/\s+/).filter(Boolean).length;
    if (current.length > 0 && currentWords + wc > targetWords) {
      windows.push(current);
      current = [idx];
      currentWords = wc;
    } else {
      current.push(idx);
      currentWords += wc;
    }
  }
  if (current.length > 0) {
    windows.push(current);
  }
  return windows;
}

/**
 * Merged single-pass classification and mis-hearing correction per ~2000-word window.
 * Skips correction for segments where Whisper confidence is already high.
 */
export async function classifyAndCorrectTranscriptWindows(
  segments: TranscriptSegment[],
  termHints: string[],
  llm: OpenRouterClient,
  options?: {
    checkpoint?: CheckpointAdapter;
    targetWindowWords?: number;
    neighborOverlap?: number;
    confidenceThreshold?: number;
    scriptPreference?: ScriptPreference;
    onProgress?: (msg: string) => void;
  }
): Promise<ClassifiedSegmentsResult> {
  const ckpt = options?.checkpoint;
  if (ckpt) {
    const cached = await ckpt.loadJson<ClassifiedSegmentsResult>("classified_segments.json");
    if (cached) return cached;
  }

  const targetWindowWords = options?.targetWindowWords ?? 2000;
  const neighborOverlap = options?.neighborOverlap ?? 3;
  const confidenceThreshold = options?.confidenceThreshold ?? 0.8;
  const normScript = normalizeScriptPreference(options?.scriptPreference);
  const englishCleanupMode = normScript === "english";

  const updated: TranscriptSegment[] = segments.map((s) => ({
    ...s,
    original_text: s.original_text ?? s.text,
  }));

  const speechIndices = updated
    .map((s, idx) => (s.is_silence_gap ? -1 : idx))
    .filter((idx) => idx !== -1);

  if (speechIndices.length > 0) {
    const windows = splitSpeechIndicesIntoWordWindows(updated, speechIndices, targetWindowWords);
    let speechCursor = 0;

    for (let winIdx = 0; winIdx < windows.length; winIdx++) {
      const targetIndices = windows[winIdx];
      const ckptKey = `classify_correct/win_${String(winIdx).padStart(4, "0")}.json`;
      let payload: {
        items: SegmentClassificationItem[];
        corrections: TranscriptCorrectionItem[];
      } | null = null;

      if (ckpt) {
        payload = await ckpt.loadJson(ckptKey);
      }

      if (!payload) {
        const prevIndices = speechIndices.slice(
          Math.max(0, speechCursor - neighborOverlap),
          speechCursor
        );
        const nextStart = speechCursor + targetIndices.length;
        const nextIndices = speechIndices.slice(nextStart, nextStart + neighborOverlap);

        const formatContext = (idxs: number[]) =>
          idxs
            .map((idx) => `[${idx}] (${formatTimestamp(updated[idx].start_sec)}) ${updated[idx].text}`)
            .join("\n");

        const formatTarget = (idxs: number[]) =>
          idxs
            .map((idx) => {
              const s = updated[idx];
              const highTag =
                !englishCleanupMode && isHighWhisperConfidence(s) ? " [HIGH_ASR_CONF]" : "";
              return `[${idx}] (${formatTimestamp(s.start_sec)})${highTag} ${s.text}`;
            })
            .join("\n");

        const systemContent = englishCleanupMode
          ? [
              MERGED_CLASSIFY_CORRECT_SYSTEM_PROMPT,
              "SCRIPT MODE = ENGLISH ONLY: For every intelligible segment containing Urdu script or Roman Urdu, provide a correction in `corrections` that translates the Urdu parts into natural English (NEVER Roman Urdu), keeps English technical terms as spoken, and NEVER uses translation to fix or guess unclear audio (`[unclear at hh:mm:ss]` or garbled segments stay `classification='unclear'` and `[unclear at hh:mm:ss]`).",
            ].join("\n")
          : MERGED_CLASSIFY_CORRECT_SYSTEM_PROMPT;

        const resp = await llm.completeJson(
          [
            { role: "system", content: systemContent },
            {
              role: "user",
              content: [
                `Technical Terms: ${termHints.join(", ") || "None"}`,
                prevIndices.length > 0 ? `\nPREVIOUS CONTEXT:\n${formatContext(prevIndices)}` : "",
                `\nTARGET SEGMENTS:\n${formatTarget(targetIndices)}`,
                nextIndices.length > 0 ? `\nFOLLOWING CONTEXT:\n${formatContext(nextIndices)}` : "",
              ].join("\n"),
            },
          ],
          SegmentClassifyAndCorrectBatchSchema,
          {
            schemaName: "SegmentClassifyAndCorrectBatch",
            schemaHint:
              '{ "items": [{ "index": 0, "classification": "lecture_content", "is_important_callout": false, "possible_misstatement": false, "reason": "" }], "corrections": [{ "index": 0, "corrected_text": "...", "confidence": 0.92, "reason": "..." }] }',
            temperature: 0.0,
            maxTokens: 4000,
          }
        );

        payload = { items: resp.items, corrections: resp.corrections };
        if (ckpt) await ckpt.saveJson(ckptKey, payload);
      }

      speechCursor += targetIndices.length;

      const corrByIndex = new Map(payload.corrections.map((c) => [c.index, c]));
      const classByIndex = new Map(payload.items.map((it) => [it.index, it]));

      for (const idx of targetIndices) {
        let seg = updated[idx];
        const alreadyUnclear = seg.text.includes("[unclear at ");
        // Skip correction when Whisper confidence is high (unless english mode needs Urdu->English translation), and never overwrite [unclear at ...]
        const skipCorrection =
          alreadyUnclear || (!englishCleanupMode && isHighWhisperConfidence(seg));
        if (!skipCorrection) {
          seg = applyCorrectionIfConfident(seg, corrByIndex.get(idx), confidenceThreshold);
        }

        const match = classByIndex.get(idx);
        if (match) {
          seg.classification = match.classification;
          seg.is_important_callout =
            match.is_important_callout || IMPORTANT_HINT_RE.test(seg.text);
          if (match.possible_misstatement) {
            if (!seg.flags.includes("possible_misstatement")) {
              seg.flags.push("possible_misstatement");
            }
            if (!seg.text.includes("(possible misstatement or transcription error)")) {
              seg.text = `${seg.text} (possible misstatement or transcription error)`;
            }
          }
          if (match.classification === "unclear" && !seg.text.includes("[unclear at ")) {
            seg.text = `[unclear at ${formatTimestamp(seg.start_sec)}]`;
          }
        } else if (IMPORTANT_HINT_RE.test(seg.text)) {
          seg.is_important_callout = true;
        }

        if (
          seg.flags.includes("low_confidence_negation") &&
          !seg.text.includes("[low-confidence negation]")
        ) {
          seg.text = `${seg.text} [low-confidence negation]`;
        }
        updated[idx] = seg;
      }
    }
  }

  const includedSegments: TranscriptSegment[] = [];
  const excludedSegments: TranscriptSegment[] = [];
  for (const seg of updated) {
    if (seg.is_silence_gap) {
      includedSegments.push(seg);
      continue;
    }
    const isAdminOrOffTopic =
      seg.classification === "administrative" || seg.classification === "off_topic";
    if (isAdminOrOffTopic && !seg.is_important_callout) {
      excludedSegments.push(seg);
    } else {
      includedSegments.push(seg);
    }
  }

  const result: ClassifiedSegmentsResult = {
    includedSegments,
    excludedSegments,
    allSegments: updated,
  };

  if (ckpt) {
    await ckpt.saveJson("corrected_segments.json", updated);
    await ckpt.saveJson("classified_segments.json", result);
  }
  return result;
}
