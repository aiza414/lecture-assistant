"""Semantic topic-boundary chunking for transcripts and plain/document text."""

from __future__ import annotations

import re
from dataclasses import asdict, dataclass

from lecture_assistant.transcribe import TranscriptUtterance, format_timestamp

_TOPIC_TRANSITION_RE = re.compile(
    r"^(?:now\s+(?:let'?s|we|let\s+us)|moving\s+on|next\s+(?:topic|section|part|concept)|"
    r"let'?s\s+talk\s+about|chapter\s+\d+|section\s+\d+|"
    r"ab\s+(?:baat|dekhte|padhte|aage)|agla\s+topic|next\s+we)\b",
    re.IGNORECASE,
)


@dataclass
class TextChunk:
    """One 1,500-3,000 word semantic chunk with boundary timestamps/labels."""

    index: int
    start_sec: float
    end_sec: float
    start_label: str
    end_label: str
    word_count: int
    text: str

    def to_dict(self) -> dict:
        return asdict(self)


def _word_count(text: str) -> int:
    return len(text.split())


def _group_utterances_into_blocks(utterances: list[TranscriptUtterance]) -> list[tuple[float, float, str]]:
    """Group adjacent utterances into paragraph-like topic blocks using pauses & cue phrases."""
    if not utterances:
        return []

    blocks: list[tuple[float, float, str]] = []
    buf_lines: list[str] = []
    block_start = utterances[0].start_sec
    prev_end = utterances[0].end_sec

    for idx, utt in enumerate(utterances):
        pause = utt.start_sec - prev_end if idx > 0 else 0.0
        is_cue = bool(_TOPIC_TRANSITION_RE.search(utt.text.strip()))
        line = f"[{format_timestamp(utt.start_sec)}] {utt.text.strip()}"

        if idx > 0 and buf_lines and (pause >= 1.8 or is_cue):
            blocks.append((block_start, prev_end, "\n".join(buf_lines)))
            buf_lines = [line]
            block_start = utt.start_sec
        else:
            buf_lines.append(line)
        prev_end = max(prev_end, utt.end_sec)

    if buf_lines:
        blocks.append((block_start, prev_end, "\n".join(buf_lines)))
    return blocks


def chunk_transcript(
    utterances: list[TranscriptUtterance],
    *,
    min_words: int = 1500,
    target_words: int = 2200,
    max_words: int = 3000,
) -> list[TextChunk]:
    """Split timestamped utterances into 1,500-3,000 word chunks at topic boundaries."""
    if not utterances:
        return []

    blocks = _group_utterances_into_blocks(utterances)
    return _pack_blocks_into_chunks(
        blocks,
        min_words=min_words,
        target_words=target_words,
        max_words=max_words,
    )


def chunk_plain_text(
    text: str,
    *,
    min_words: int = 1500,
    target_words: int = 2200,
    max_words: int = 3000,
) -> list[TextChunk]:
    """Split pasted transcript or document text into 1,500-3,000 word chunks at paragraph/heading boundaries."""
    cleaned = text.strip()
    if not cleaned:
        return []

    raw_paragraphs = [p.strip() for p in re.split(r"\n\s*\n+", cleaned) if p.strip()]
    if len(raw_paragraphs) == 1:
        # Single-newline separated lines (e.g. raw transcript paste)
        raw_paragraphs = [line.strip() for line in cleaned.splitlines() if line.strip()]

    blocks: list[tuple[float, float, str]] = []
    # Split oversized single paragraphs along sentence boundaries so chunks stay <= max_words
    for idx, para in enumerate(raw_paragraphs):
        if _word_count(para) <= max_words:
            blocks.append((float(idx), float(idx), para))
        else:
            sentences = re.split(r"(?<=[.!?।])\s+", para)
            curr: list[str] = []
            curr_wc = 0
            for sent in sentences:
                swc = _word_count(sent)
                if curr and curr_wc + swc > target_words:
                    blocks.append((float(idx), float(idx), " ".join(curr)))
                    curr = [sent]
                    curr_wc = swc
                else:
                    curr.append(sent)
                    curr_wc += swc
            if curr:
                blocks.append((float(idx), float(idx), " ".join(curr)))

    chunks = _pack_blocks_into_chunks(
        blocks,
        min_words=min_words,
        target_words=target_words,
        max_words=max_words,
        use_timestamps=False,
    )
    return chunks


def _extract_label_from_block(block_text: str, fallback: str) -> str:
    ts_match = re.search(r"\[(\d{2}:\d{2}:\d{2})\]", block_text)
    if ts_match:
        return ts_match.group(1)
    page_match = re.search(r"\b(Page\s+\d+|Slide\s+\d+)\b", block_text, re.IGNORECASE)
    if page_match:
        return page_match.group(1)
    return fallback


def _pack_blocks_into_chunks(
    blocks: list[tuple[float, float, str]],
    *,
    min_words: int,
    target_words: int,
    max_words: int,
    use_timestamps: bool = True,
) -> list[TextChunk]:
    chunks: list[TextChunk] = []
    buf_blocks: list[tuple[float, float, str]] = []
    buf_words = 0

    def flush() -> None:
        nonlocal buf_blocks, buf_words
        if not buf_blocks:
            return
        combined = "\n\n".join(b[2] for b in buf_blocks)
        start_sec = buf_blocks[0][0]
        end_sec = buf_blocks[-1][1]
        if use_timestamps:
            start_label = format_timestamp(start_sec)
            end_label = format_timestamp(end_sec)
        else:
            part_num = len(chunks) + 1
            start_label = _extract_label_from_block(buf_blocks[0][2], f"Section {part_num}")
            end_label = _extract_label_from_block(buf_blocks[-1][2], f"Section {part_num}")

        chunks.append(
            TextChunk(
                index=len(chunks),
                start_sec=start_sec,
                end_sec=end_sec,
                start_label=start_label,
                end_label=end_label,
                word_count=_word_count(combined),
                text=combined,
            )
        )
        buf_blocks = []
        buf_words = 0

    for block in blocks:
        bwc = _word_count(block[2])
        if buf_blocks and (buf_words + bwc > max_words or (buf_words >= min_words and buf_words >= target_words)):
            flush()
        buf_blocks.append(block)
        buf_words += bwc

    flush()
    return chunks
