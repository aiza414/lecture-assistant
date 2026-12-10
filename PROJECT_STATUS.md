# Lecture Assistant — Project Status

## Done
- **Milestone 1 (Complete)**: Pure Node.js + TypeScript npm workspaces monorepo (`shared/`, `worker/`, `web/`), `test-keys.mjs`, ffmpeg silence-aware audio pipeline, Groq Whisper fallback, map-reduce notes + glossary, quiz, batched verification, tested on `samples/Recording.m4a` and `tests/fixtures/sample_lecture.txt`.
- **Milestone 2 (Complete)**: Context adaptation (3-pass term hints, Whisper prompt, confidence-gated windowed correction), SSRF-safe URL router (direct media, HTML Readability/Cheerio, `@distube/ytdl-core` interface), and PDF/DOCX/PPTX document extraction.
- **Milestone 3 (Complete)**:
  - Created `supabase/schema.sql` with all tables (`lectures`, `jobs`, `transcript_segments`, `notes`, `quizzes`, `job_events`, `lecture_checkpoints`), RLS enabled on every table, and storage RLS policies for private bucket `lectures`.
  - Created `worker/src/supabaseCheckpoint.ts` (dual local + Supabase `lecture_checkpoints` adapter) and `worker/src/worker.ts` (polling loop, storage download, `local_path` support, job events, per-step/segment/chunk resume).
  - Added `tests/milestone3.test.ts` verifying Supabase checkpoint persistence and recovery.
- **Milestone 4 (Complete)**:
  - Built Next.js 15 App Router Web UI in `web/` (`/` input page with URL, browser-compressed upload, pasted text, and local worker path; `/library` search/filter/retry/delete; `/lectures/[id]` live job polling, KaTeX/GFM Notes Viewer with TOC/Glossary/Verification/Markdown export, interactive gradable Quiz + Practice Flashcards, and searchable Transcript viewer).
- **Milestone 5 (Complete)**:
  - Added root `vercel.json`, `web/.env.example`, updated `.env.example` and root `package.json` scripts (`build:web`, full workspace `build` and `typecheck`), and wrote `README.md`.

## Next
1. **User Action**: Paste `supabase/schema.sql` into the Supabase SQL Editor, create private storage bucket `lectures`, set `web/.env.local` / Vercel env vars (`NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`), and run `npm run worker`.

## Run Commands
- `node test-keys.mjs`
- `npm test`
- `npm run typecheck`
- `npm run build`
- `npm run worker`
- `npm run dev:web`
- `npm run cli -- --audio samples/Recording.m4a --title "States of Matter" --subject Science --language mixed`

## Decisions
- **Supabase checkpointing**: `lecture_checkpoints` stores every intermediate piece/chunk JSON in Supabase alongside local disk so failed jobs resume cleanly even across restarts.
- **RLS policies**: `lectures`, `jobs`, `transcript_segments`, `notes`, `quizzes`, `job_events` and private bucket `lectures` allow `anon` Web UI access with `NEXT_PUBLIC_SUPABASE_ANON_KEY`, while `lecture_checkpoints` is restricted to `service_role`.
