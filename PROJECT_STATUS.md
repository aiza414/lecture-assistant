# Lecture Assistant — Project Status

## Done
- **Milestone 1 (Complete)**:
  - Removed legacy Python prototype (`lecture_assistant/`, `cli.py`, `test_key.py`, `requirements.txt`, `tests/test_pipeline_unit.py`, `tmp/`).
  - Created pure Node.js + TypeScript npm workspaces monorepo (`shared/`, `worker/`, `web/`).
  - Replaced `test_key.py` with `test-keys.mjs` (verified OpenRouter + Groq access).
  - Implemented `shared` Zod schemas & deterministic helpers (`formatTimestamp`, `buildTableOfContents`, `normalizeChunkHeadings`, `gradeQuiz`).
  - Implemented `worker` pipeline: `ffprobe` validation, 16 kHz mono WAV extraction, `silencedetect` speech region slicing (<= 30s pieces, > 20s `[No speech]` markers), Groq `whisper-large-v3` -> `whisper-large-v3-turbo` fallback, quality/hallucination/loop filtering, Devanagari/Roman script normalization, segment classification, semantic chunking, map-reduce notes + glossary, practice questions + strict JSON quiz, batched verification with `"skipped"` fallback, and local file checkpoints.
  - Verified with `npm test` (10 Vitest unit tests passing), CLI run on `tests/fixtures/sample_lecture.txt`, and CLI run on `samples/Recording.m4a` (22 speech pieces, 66 segments, 11 glossary terms, 6 quiz questions, grounding score 0.943).

## Next
1. **Milestone 2**: Context adaptation (Pass 1 term extraction, Pass 2 Whisper prompt, Pass 3 windowed context correction with confidence) + URL input (SSRF-safe downloader, HTML readability/cheerio, `@distube/ytdl-core` interface) + PDF/DOCX/PPTX document extraction.
2. **Milestone 3**: `supabase/schema.sql` with RLS + worker polling Supabase with per-step/segment/chunk checkpoints.
3. **Milestone 4**: Next.js App Router Web UI (`web/`).
4. **Milestone 5**: Vercel deployment config + `README.md`.

## Run Commands
- `node test-keys.mjs`
- `npm test`
- `npm run typecheck`
- `npm run cli -- --text-file tests/fixtures/sample_lecture.txt --title "Supervised Learning" --language mixed`
- `npm run cli -- --audio samples/Recording.m4a --title "Matter and States of Matter" --language mixed`

## Decisions
- **Pure Node.js/TypeScript**: `shared/` holds Zod schemas and deterministic markdown/quiz utilities consumed by both `worker/` and `web/`.
- **Audio silence handling**: Extract 16 kHz mono WAV once, detect silence with ffmpeg `silencedetect`, slice only speech regions into <= 30s MP3 pieces so silence is never sent to Whisper and original offsets are preserved.
- **Verification & classification resilience**: Use generous `maxTokens` (4096-6000) for reasoning free models; verify notes, glossary, and quiz in 3 separate small batches with `"skipped"` fallback.
