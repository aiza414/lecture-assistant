# Lecture Assistant — Project Status

## Done
- **Milestone 1 (Complete)**:
  - Removed legacy Python prototype (`lecture_assistant/`, `cli.py`, `test_key.py`, `requirements.txt`, `tests/test_pipeline_unit.py`, `tmp/`).
  - Created pure Node.js + TypeScript npm workspaces monorepo (`shared/`, `worker/`, `web/`).
  - Replaced `test_key.py` with `test-keys.mjs` (verified OpenRouter + Groq access).
  - Implemented `shared` Zod schemas & deterministic helpers (`formatTimestamp`, `buildTableOfContents`, `normalizeChunkHeadings`, `gradeQuiz`).
  - Implemented `worker` pipeline + CLI tested on `tests/fixtures/sample_lecture.txt` and `samples/Recording.m4a`.
- **Milestone 2 (Complete)**:
  - Context adaptation (`worker/src/contextAdapt.ts`): Pass 1 extracts term hints from title/subject/reference/slides; Pass 2 passes hints as Whisper prompt; Pass 3 performs windowed context correction keeping `original_text` and only modifying text when `confidence >= 0.8`.
  - URL input & SSRF safety (`worker/src/urlSafety.ts`, `worker/src/inputRouter.ts`): blocks non-HTTP(S), localhost, private/metadata IPs, DNS-resolved private IPs, and re-checks redirects; stream-downloads direct media; extracts HTML articles via `cheerio` + `@mozilla/readability`; wraps `@distube/ytdl-core` behind `VideoExtractor` with clean upload fallback error on protected links.
  - Document extraction (`worker/src/documents.ts`): PDF (`pdf-parse`), DOCX (`mammoth`), PPTX (`officeparser`), TXT/MD.
  - Added Vitest suite (`tests/milestone2.test.ts`) covering SSRF, redirects, Readability, restricted video error, and low-confidence correction gating.

## Next
1. **Milestone 3**: `supabase/schema.sql` with RLS + worker polling Supabase with per-step/segment/chunk checkpoints.
2. **Milestone 4**: Next.js App Router Web UI (`web/`).
3. **Milestone 5**: Vercel deployment config + `README.md`.

## Run Commands
- `node test-keys.mjs`
- `npm test`
- `npm run typecheck`
- `npm run cli -- --audio samples/Recording.m4a --title "States of Matter" --subject Science --language mixed`
- `npm run cli -- --url https://example.com/article --title "Article Notes"`
- `npm run cli -- --doc slides.pdf --title "Lecture Slides"`

## Decisions
- **Pure Node.js/TypeScript**: `shared/` holds Zod schemas and deterministic markdown/quiz utilities consumed by both `worker/` and `web/`.
- **SSRF protection**: Manual redirect loop validates every hop URL and resolved DNS IP against private/reserved CIDRs before connecting.
- **Context correction threshold**: Corrections with confidence `< 0.8` never alter transcript text; `original_text` is always retained.
