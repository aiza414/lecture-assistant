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

function splitTextToMaxWords(text: string, maxWords: number, targetWords: number): string[] {
  if (wordCount(text) <= maxWords) return [text];

  const pieces: string[] = [];
  const sentences = text.split(/(?<=[.!?।])\s+/).filter(Boolean);
  let curr: string[] = [];
  let currWc = 0;

  const pushWordSlices = (longSentence: string) => {
    const words = longSentence.trim().split(/\s+/).filter(Boolean);
    for (let i = 0; i < words.length; i += targetWords) {
      const slice = words.slice(i, Math.min(i + maxWords, i + targetWords)).join(" ");
      if (slice) pieces.push(slice);
    }
  };

  for (const sent of sentences) {
    const swc = wordCount(sent);
    if (swc > maxWords) {
      if (curr.length > 0) {
        pieces.push(curr.join(" "));
        curr = [];
        currWc = 0;
      }
      pushWordSlices(sent);
      continue;
    }
    if (curr.length > 0 && currWc + swc > Math.min(maxWords, targetWords)) {
      pieces.push(curr.join(" "));
      curr = [sent];
      currWc = swc;
    } else {
      curr.push(sent);
      currWc += swc;
    }
  }
  if (curr.length > 0) {
    pieces.push(curr.join(" "));
  }
  return pieces;
}

function splitOversizedBlock(block: RawBlock, maxWords: number, targetWords: number): RawBlock[] {
  if (wordCount(block.text) <= maxWords) return [block];
  const lines = block.text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const subParts: string[] = [];
  let currLines: string[] = [];
  let currWc = 0;

  for (const line of lines) {
    const lwc = wordCount(line);
    if (lwc > maxWords) {
      if (currLines.length > 0) {
        subParts.push(currLines.join("\n"));
        currLines = [];
        currWc = 0;
      }
      subParts.push(...splitTextToMaxWords(line, maxWords, targetWords));
      continue;
    }
    if (currLines.length > 0 && currWc + lwc > Math.min(maxWords, targetWords)) {
      subParts.push(currLines.join("\n"));
      currLines = [line];
      currWc = lwc;
    } else {
      currLines.push(line);
      currWc += lwc;
    }
  }
  if (currLines.length > 0) {
    subParts.push(currLines.join("\n"));
  }

  return subParts.map((part) => ({
    startSec: block.startSec,
    endSec: block.endSec,
    text: part,
  }));
}

function packBlocksIntoChunks(
  rawBlocks: RawBlock[],
  opts: { minWords: number; targetWords: number; maxWords: number; useTimestamps: boolean }
): TextChunk[] {
  const blocks = rawBlocks.flatMap((b) =>
    splitOversizedBlock(b, opts.maxWords, Math.min(opts.maxWords, opts.targetWords))
  );
  const chunks: TextChunk[] = [];
  let bufBlocks: RawBlock[] = [];
  let bufWords = 0;

  const flush = () => {
    if (bufBlocks.length === 0) return;
    const combined = bufBlocks.map((b) => b.text).join("\n\n");
    const wc = wordCount(combined);
    if (wc > opts.maxWords) {
      throw new Error(`Chunk ${chunks.length} exceeded maxWords (${wc} > ${opts.maxWords}).`);
    }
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
      wordCount: wc,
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

  // Split on page/slide markers and Markdown headings first, then paragraphs
  const sectionParts = cleaned
    .split(/(?=\[(?:Page|Slide)\s+\d+\])|(?=^#{1,6}\s+)/m)
    .map((s) => s.trim())
    .filter(Boolean);

  const rawParagraphs: string[] = [];
  for (const part of sectionParts) {
    let paras = part
      .split(/\n\s*\n+/)
      .map((p) => p.trim())
      .filter(Boolean);
    if (paras.length === 1 && wordCount(paras[0]) > maxWords) {
      paras = part
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
    }
    rawParagraphs.push(...paras);
  }

  const blocks: RawBlock[] = [];
  rawParagraphs.forEach((para, idx) => {
    if (wordCount(para) <= maxWords) {
      blocks.push({ startSec: idx, endSec: idx, text: para });
    } else {
      for (const piece of splitTextToMaxWords(para, maxWords, targetWords)) {
        blocks.push({ startSec: idx, endSec: idx, text: piece });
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
