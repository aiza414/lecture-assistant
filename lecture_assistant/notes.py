"""Map-reduce structured study notes and key-terms glossary generation."""

from __future__ import annotations

import re
from dataclasses import asdict, dataclass
from typing import Callable

from pydantic import BaseModel, Field

from lecture_assistant.checkpoint import CheckpointStore
from lecture_assistant.chunker import TextChunk
from lecture_assistant.llm_client import OpenRouterClient


class ChunkNotesOutput(BaseModel):
    """Structured map-step response for a single chunk."""

    topics_covered: list[str] = Field(default_factory=list, description="Short topic titles covered in this chunk.")
    markdown_notes: str = Field(
        ...,
        min_length=20,
        description="Detailed hierarchical Markdown study notes using ## and ### headings with timestamps/locations.",
    )


class GlossaryTerm(BaseModel):
    """Single key term entry in the glossary."""

    term: str
    definition: str
    location: str = Field(..., description="Timestamp (hh:mm:ss) or Page/Slide reference.")


class GlossaryOutput(BaseModel):
    """Key-terms glossary generated from the finished notes."""

    terms: list[GlossaryTerm] = Field(default_factory=list)


@dataclass
class NoteChunkRecord:
    """Persisted map-step output for one chunk."""

    chunk_index: int
    start_label: str
    end_label: str
    topics_covered: list[str]
    markdown_notes: str

    def to_dict(self) -> dict:
        return asdict(self)


@dataclass
class NotesBundle:
    """Reduced hierarchical Markdown notes document plus key-terms glossary."""

    title: str
    notes_markdown: str
    glossary: list[GlossaryTerm]
    chunk_records: list[NoteChunkRecord]

    def to_dict(self) -> dict:
        return {
            "title": self.title,
            "notes_markdown": self.notes_markdown,
            "glossary": [g.model_dump() for g in self.glossary],
            "chunk_records": [c.to_dict() for c in self.chunk_records],
        }


def _slugify_heading(text: str) -> str:
    slug = text.strip().lower()
    slug = re.sub(r"[^\w\s-]", "", slug)
    slug = re.sub(r"[\s_]+", "-", slug).strip("-")
    return slug or "section"


def _normalize_chunk_headings(md: str) -> str:
    """Ensure chunk notes only use H2 (##) and H3 (###) so H1 is reserved for document title."""
    out_lines: list[str] = []
    for line in md.splitlines():
        m = re.match(r"^(#{1,6})\s+(.*)$", line)
        if m:
            hashes, title = m.group(1), m.group(2).strip()
            level = len(hashes)
            if level == 1:
                level = 2
            elif level > 3:
                level = 3
            out_lines.append(f"{'#' * level} {title}")
        else:
            out_lines.append(line)
    return "\n".join(out_lines).strip()


def build_table_of_contents(markdown_body: str) -> str:
    """Build a Markdown Table of Contents from ## and ### headings."""
    toc_lines: list[str] = ["## Table of Contents", ""]
    seen_slugs: dict[str, int] = {}

    for line in markdown_body.splitlines():
        m = re.match(r"^(#{2,3})\s+(.*)$", line)
        if not m:
            continue
        level = len(m.group(1))
        heading_text = m.group(2).strip()
        base_slug = _slugify_heading(heading_text)
        count = seen_slugs.get(base_slug, 0)
        seen_slugs[base_slug] = count + 1
        slug = base_slug if count == 0 else f"{base_slug}-{count}"
        indent = "" if level == 2 else "  "
        toc_lines.append(f"{indent}- [{heading_text}](#{slug})")

    if len(toc_lines) == 2:
        toc_lines.append("- *(No sections detected)*")
    return "\n".join(toc_lines)


def generate_notes_map_reduce(
    chunks: list[TextChunk],
    llm: OpenRouterClient,
    *,
    checkpoint: CheckpointStore | None = None,
    lecture_title: str = "Lecture Study Notes",
    subject: str = "",
    language: str = "mixed",
    technical_terms: list[str] | None = None,
    source_kind: str = "audio",
    on_progress: Callable[[str], None] | None = None,
) -> NotesBundle:
    """Run map step across all chunks (resumable) and reduce into one hierarchical Markdown document."""
    if not chunks:
        raise ValueError("Cannot generate notes from empty chunks.")

    if checkpoint:
        cached_notes = checkpoint.load_text("notes.md")
        cached_glossary = checkpoint.load_json("glossary.json")
        cached_chunks = []
        for ch in chunks:
            rec = checkpoint.load_json(f"chunk_notes/{ch.index:04d}.json")
            if rec:
                cached_chunks.append(NoteChunkRecord(**rec))
        if cached_notes and cached_glossary is not None and len(cached_chunks) == len(chunks):
            glossary_items = [GlossaryTerm(**g) for g in cached_glossary]
            return NotesBundle(
                title=lecture_title,
                notes_markdown=cached_notes,
                glossary=glossary_items,
                chunk_records=cached_chunks,
            )

    location_rule = (
        "Add a timestamp in parentheses `(hh:mm:ss)` to EVERY `##` and `###` section heading."
        if source_kind in {"audio", "video", "transcript"}
        else "Add a page/slide/section reference (e.g. `(Page 3)` or `(Slide 5)` or `(Section N)`) to EVERY `##` and `###` section heading."
    )
    vocab_line = ", ".join(technical_terms or []) or "None provided"

    topics_so_far: list[str] = []
    chunk_records: list[NoteChunkRecord] = []

    for chunk in chunks:
        ckpt_key = f"chunk_notes/{chunk.index:04d}.json"
        if checkpoint:
            cached = checkpoint.load_json(ckpt_key)
            if cached is not None:
                rec = NoteChunkRecord(**cached)
                chunk_records.append(rec)
                topics_so_far.extend(rec.topics_covered)
                if on_progress:
                    on_progress(f"Resumed notes for chunk {chunk.index + 1}/{len(chunks)} ({chunk.start_label}-{chunk.end_label}).")
                continue

        if on_progress:
            on_progress(f"Generating study notes for chunk {chunk.index + 1}/{len(chunks)} ({chunk.start_label}-{chunk.end_label})...")

        rolling_context = ", ".join(topics_so_far[-15:]) if topics_so_far else "Start of lecture"

        system_prompt = (
            "You are an expert academic note-taker producing comprehensive, detailed STUDY NOTES (NOT a summary). "
            "Strictly follow every rule:\n"
            "1. Keep EVERY definition, formula, worked example, date, name, number, and step-by-step process.\n"
            "2. Follow the source's exact original order.\n"
            "3. Remove ONLY filler: repetition, jokes, administrative chatter, disfluencies.\n"
            "4. Never merge several distinct ideas into a single line—use separate bullets/lines.\n"
            "5. Mark points the lecturer emphasizes or repeats as important using callouts: `> **Important:** ...`.\n"
            f"6. {location_rule}\n"
            "7. Use Markdown (`##` for major topics, `###` for subtopics), Markdown tables for comparisons, and LaTeX (`$...$` / `$$...$$`) for mathematical formulas.\n"
            "8. If any part of the source is unclear or garbled, write `[unclear at hh:mm:ss]` instead of guessing.\n"
            "9. Do NOT invent facts outside the provided chunk. Keep technical terminology accurate even in Hindi-English code-mixed text.\n"
            "10. Return ONLY valid JSON matching ChunkNotesOutput."
        )

        user_prompt = (
            f"Lecture Title: {lecture_title}\n"
            f"Subject: {subject or 'General'}\n"
            f"Language: {language}\n"
            f"Technical Terms: {vocab_line}\n"
            f"Chunk {chunk.index + 1} of {len(chunks)} ({chunk.start_label} to {chunk.end_label})\n"
            f"Topics covered so far: {rolling_context}\n\n"
            f"Source Content:\n{chunk.text}"
        )

        parsed = llm.complete_json(
            [
                {"role": "system", "content": system_prompt},
                {"role": "user", "content": user_prompt},
            ],
            ChunkNotesOutput,
            temperature=0.15,
            max_tokens=4000,
        )

        rec = NoteChunkRecord(
            chunk_index=chunk.index,
            start_label=chunk.start_label,
            end_label=chunk.end_label,
            topics_covered=parsed.topics_covered,
            markdown_notes=_normalize_chunk_headings(parsed.markdown_notes),
        )
        if checkpoint:
            checkpoint.save_json(ckpt_key, rec.to_dict())
        chunk_records.append(rec)
        topics_so_far.extend(rec.topics_covered)

    # Reduce step: combine all detailed chunk notes in exact order without lossy re-summarization.
    if on_progress:
        on_progress("Reducing chunk notes into hierarchical Markdown document and building glossary...")

    body_sections = [rec.markdown_notes for rec in chunk_records]
    merged_body = "\n\n".join(body_sections).strip()

    # Generate key-terms glossary from the finished notes.
    glossary = _generate_glossary(merged_body, llm, technical_terms=technical_terms)
    glossary_md = _format_glossary_markdown(glossary)

    full_body_with_glossary = f"{merged_body}\n\n{glossary_md}".strip()
    toc_md = build_table_of_contents(full_body_with_glossary)

    final_markdown = f"# {lecture_title}\n\n{toc_md}\n\n---\n\n{full_body_with_glossary}\n"

    if checkpoint:
        checkpoint.save_text("notes.md", final_markdown)
        checkpoint.save_json("glossary.json", [g.model_dump() for g in glossary])

    return NotesBundle(
        title=lecture_title,
        notes_markdown=final_markdown,
        glossary=glossary,
        chunk_records=chunk_records,
    )


def _generate_glossary(
    notes_body: str,
    llm: OpenRouterClient,
    *,
    technical_terms: list[str] | None = None,
) -> list[GlossaryTerm]:
    # Keep prompt compact even for 3-hour lectures by sending up to ~25k chars of finished notes in slices if needed.
    excerpt = notes_body[:24000]
    terms_hint = ", ".join(technical_terms or []) or "None"
    parsed = llm.complete_json(
        [
            {
                "role": "system",
                "content": (
                    "Extract a comprehensive Key-Terms Glossary strictly from the provided finished study notes. "
                    "Include every key concept, technical term, formula name, and named entity defined or explained in the notes, "
                    "with an accurate concise definition and its source timestamp/page/slide location. "
                    "Return ONLY valid JSON matching GlossaryOutput."
                ),
            },
            {
                "role": "user",
                "content": f"Custom vocabulary hints: {terms_hint}\n\nFinished Study Notes:\n{excerpt}",
            },
        ],
        GlossaryOutput,
        temperature=0.1,
        max_tokens=2500,
    )
    return parsed.terms


def _format_glossary_markdown(glossary: list[GlossaryTerm]) -> str:
    lines = ["## Key-Terms Glossary", ""]
    if not glossary:
        lines.append("*No glossary terms extracted.*")
        return "\n".join(lines)
    lines.append("| Term | Definition | Source |")
    lines.append("| --- | --- | --- |")
    for item in glossary:
        term = item.term.replace("|", "\\|").strip()
        defn = item.definition.replace("|", "\\|").strip()
        loc = item.location.replace("|", "\\|").strip()
        lines.append(f"| **{term}** | {defn} | {loc} |")
    return "\n".join(lines)
