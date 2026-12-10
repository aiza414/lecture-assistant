import {
  formatTimestamp,
  SegmentClassificationBatchSchema,
  type TranscriptSegment,
} from "@lecture-assistant/shared";
import type { CheckpointAdapter } from "./checkpoint.js";
import type { OpenRouterClient } from "./llmClient.js";
import { SEGMENT_CLASSIFICATION_SYSTEM_PROMPT } from "./prompts.js";

export interface ClassifiedSegmentsResult {
  includedSegments: TranscriptSegment[];
  excludedSegments: TranscriptSegment[];
  allSegments: TranscriptSegment[];
}

const IMPORTANT_HINT_RE = /\b(exam|important|star mark|deadline|assignment|quiz|midterm|final|remember this|bahut important)\b/i;

/**
 * Classify segments into lecture_content, administrative, off_topic, or unclear.
 * Administrative and off_topic items are excluded unless they contain an exam/deadline/important callout.
 */
export async function classifySegments(
  segments: TranscriptSegment[],
  llm: OpenRouterClient,
  options?: {
    checkpoint?: CheckpointAdapter;
    onProgress?: (msg: string) => void;
    batchSize?: number;
  }
): Promise<ClassifiedSegmentsResult> {
  const ckpt = options?.checkpoint;
  if (ckpt) {
    const cached = await ckpt.loadJson<ClassifiedSegmentsResult>("classified_segments.json");
    if (cached) return cached;
  }

  const batchSize = options?.batchSize ?? 40;
  const updated: TranscriptSegment[] = segments.map((s) => ({ ...s }));
  const nonGapIndices = updated
    .map((s, idx) => (s.is_silence_gap ? -1 : idx))
    .filter((idx) => idx !== -1);

  for (let start = 0; start < nonGapIndices.length; start += batchSize) {
    const batchIdxs = nonGapIndices.slice(start, start + batchSize);
    const ckptKey = `classification/batch_${String(start).padStart(4, "0")}.json`;
    let items: Array<{
      index: number;
      classification: "lecture_content" | "administrative" | "off_topic" | "unclear";
      is_important_callout: boolean;
      possible_misstatement: boolean;
      reason: string;
    }> | null = null;

    if (ckpt) {
      items = await ckpt.loadJson(ckptKey);
    }

    if (!items) {
      const payloadLines = batchIdxs.map((idx) => {
        const s = updated[idx];
        return `[${idx}] (${formatTimestamp(s.start_sec)}) ${s.text}`;
      });
      try {
        const resp = await llm.completeJson(
          [
            { role: "system", content: SEGMENT_CLASSIFICATION_SYSTEM_PROMPT },
            { role: "user", content: payloadLines.join("\n") },
          ],
          SegmentClassificationBatchSchema,
          {
            schemaName: "SegmentClassificationBatch",
            schemaHint:
              '{ "items": [{ "index": 0, "classification": "lecture_content", "is_important_callout": false, "possible_misstatement": false, "reason": "" }] }',
            temperature: 0.0,
            maxTokens: 6000,
          }
        );
        items = resp.items;
        if (ckpt) await ckpt.saveJson(ckptKey, items);
      } catch (err) {
        options?.onProgress?.(
          `[NOTICE] Segment classification batch failed (${err instanceof Error ? err.message : String(err)}); keeping segments as lecture_content.`
        );
        items = [];
      }
    }

    const resolvedItems = items ?? [];
    const byIndex = new Map(resolvedItems.map((it) => [it.index, it]));
    for (const idx of batchIdxs) {
      const seg = updated[idx];
      const match = byIndex.get(idx);
      if (match) {
        seg.classification = match.classification;
        seg.is_important_callout = match.is_important_callout || IMPORTANT_HINT_RE.test(seg.text);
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

      if (seg.flags.includes("low_confidence_negation") && !seg.text.includes("[low-confidence negation]")) {
        seg.text = `${seg.text} [low-confidence negation]`;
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
    const isAdminOrOffTopic = seg.classification === "administrative" || seg.classification === "off_topic";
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
    await ckpt.saveJson("classified_segments.json", result);
  }
  return result;
}
