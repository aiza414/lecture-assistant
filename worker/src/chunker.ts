import { formatTimestamp, type TranscriptSegment } from "@lecture-assistant/shared";

export interface TextChunk {
  index: number;
  startSec: number;
  endSec: number;
  startLabel: string;
  endLabel: string;
  wordCount: number;
  text: string;
}

const TOPIC_TRANSITION_RE =
  /^(?:now\s+(?:let'?s|we|let\s+us)|moving\s+on|next\s+(?:topic|section|part|concept)|let'?s\s+talk\s+about|chapter\s+\d+|section\s+\d+|ab\s+(?:baat|dekhte|padhte|aage)|agla\s+topic|next\s+we)\b/i;

function wordCount(text: string): number {
  return text.trim().split(/\s+/).filter(Boolean).length;
}

interface RawBlock {
  startSec: number;
  endSec: number;
  text: string;
}

function groupSegmentsIntoBlocks(segments: TranscriptSegment[]): RawBlock[] {
  if (segments.length === 0) return [];
  const blocks: RawBlock[] = [];
  let bufLines: string[] = [];
  let blockStart = segments[0].start_sec;
  let prevEnd = segments[0].end_sec;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.is_silence_gap) {
      if (bufLines.length > 0) {
        blocks.push({ startSec: blockStart, endSec: prevEnd, text: bufLines.join("\n") });
        bufLines = [];
      }
      blocks.push({ startSec: seg.start_sec, endSec: seg.end_sec, text: seg.text });
      blockStart = seg.end_sec;
      prevEnd = seg.end_sec;
      continue;
    }

    const pause = i > 0 ? seg.start_sec - prevEnd : 0;
    const isCue = TOPIC_TRANSITION_RE.test(seg.text.trim());
    const prefix = seg.is_important_callout ? "[IMPORTANT] " : "";
    const line = `[${formatTimestamp(seg.start_sec)}] ${prefix}${seg.text.trim()}`;

    if (bufLines.length > 0 && (pause >= 1.8 || isCue)) {
      blocks.push({ startSec: blockStart, endSec: prevEnd, text: bufLines.join("\n") });
      bufLines = [line];
      blockStart = seg.start_sec;
    } else {
      if (bufLines.length === 0) blockStart = seg.start_sec;
      bufLines.push(line);
    }
    prevEnd = Math.max(prevEnd, seg.end_sec);
  }

  if (bufLines.length > 0) {
    blocks.push({ startSec: blockStart, endSec: prevEnd, text: bufLines.join("\n") });
  }
  return blocks;
}

function extractLabelFromBlock(blockText: string, fallback: string): string {
  const tsMatch = blockText.match(/\[(\d{2}:\d{2}:\d{2})\]/);
  if (tsMatch) return tsMatch[1];
  const pageMatch = blockText.match(/\b(Page\s+\d+|Slide\s+\d+)\b/i);
  if (pageMatch) return pageMatch[1];
  return fallback;
}

function packBlocksIntoChunks(
  blocks: RawBlock[],
  opts: { minWords: number; targetWords: number; maxWords: number; useTimestamps: boolean }
): TextChunk[] {
  const chunks: TextChunk[] = [];
  let bufBlocks: RawBlock[] = [];
  let bufWords = 0;

  const flush = () => {
    if (bufBlocks.length === 0) return;
    const combined = bufBlocks.map((b) => b.text).join("\n\n");
    const startSec = bufBlocks[0].startSec;
    const endSec = bufBlocks[bufBlocks.length - 1].endSec;
    const partNum = chunks.length + 1;
    const startLabel = opts.useTimestamps
      ? formatTimestamp(startSec)
      : extractLabelFromBlock(bufBlocks[0].text, `Section ${partNum}`);
    const endLabel = opts.useTimestamps
      ? formatTimestamp(endSec)
      : extractLabelFromBlock(bufBlocks[bufBlocks.length - 1].text, `Section ${partNum}`);

    chunks.push({
      index: chunks.length,
      startSec,
      endSec,
      startLabel,
      endLabel,
      wordCount: wordCount(combined),
      text: combined,
    });
    bufBlocks = [];
    bufWords = 0;
  };

  for (const block of blocks) {
    const bwc = wordCount(block.text);
    if (
      bufBlocks.length > 0 &&
      (bufWords + bwc > opts.maxWords || (bufWords >= opts.minWords && bufWords >= opts.targetWords))
    ) {
      flush();
    }
    bufBlocks.push(block);
    bufWords += bwc;
  }
  flush();
  return chunks;
}

export function chunkTranscript(
  segments: TranscriptSegment[],
  options?: { minWords?: number; targetWords?: number; maxWords?: number }
): TextChunk[] {
  if (segments.length === 0) return [];
  const blocks = groupSegmentsIntoBlocks(segments);
  return packBlocksIntoChunks(blocks, {
    minWords: options?.minWords ?? 1500,
    targetWords: options?.targetWords ?? 2200,
    maxWords: options?.maxWords ?? 3000,
    useTimestamps: true,
  });
}

export function chunkPlainText(
  text: string,
  options?: { minWords?: number; targetWords?: number; maxWords?: number }
): TextChunk[] {
  const cleaned = text.trim();
  if (!cleaned) return [];
  const maxWords = options?.maxWords ?? 3000;
  const targetWords = options?.targetWords ?? 2200;
  const minWords = options?.minWords ?? 1500;

  let rawParagraphs = cleaned
    .split(/\n\s*\n+/)
    .map((p) => p.trim())
    .filter(Boolean);
  if (rawParagraphs.length === 1) {
    rawParagraphs = cleaned
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
  }

  const blocks: RawBlock[] = [];
  rawParagraphs.forEach((para, idx) => {
    if (wordCount(para) <= maxWords) {
      blocks.push({ startSec: idx, endSec: idx, text: para });
    } else {
      const sentences = para.split(/(?<=[.!?।])\s+/);
      let curr: string[] = [];
      let currWc = 0;
      for (const sent of sentences) {
        const swc = wordCount(sent);
        if (curr.length > 0 && currWc + swc > targetWords) {
          blocks.push({ startSec: idx, endSec: idx, text: curr.join(" ") });
          curr = [sent];
          currWc = swc;
        } else {
          curr.push(sent);
          currWc += swc;
        }
      }
      if (curr.length > 0) {
        blocks.push({ startSec: idx, endSec: idx, text: curr.join(" ") });
      }
    }
  });

  return packBlocksIntoChunks(blocks, {
    minWords,
    targetWords,
    maxWords,
    useTimestamps: false,
  });
}
