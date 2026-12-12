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
- **Part A (Complete)**: Free-tier storage rules, media retention (`deleteCompletedLectureBucketFile`), and `worker:cleanup` (`worker/src/cleanup.ts`).
- **Part B (Complete)**: Groq quota pacing (`worker/src/quota.ts`), `waiting_quota` job status, and UI fallback (`JobProgressPanel`, `/library`).
- **Part C (Complete)**: Added `supabase/migrations/002_free_tier_and_quota.sql` (`media_path`, `media_deleted_at`, `waiting_quota` status, Urdu/English `lectures` constraints) and `waiting_quota` schema status.
- **Part D (Complete)**: Switched language/script support from Hindi/Devanagari to Urdu/English (`ur`, `en`, `mixed`; `mixed`, `english`, `urdu`) with legacy normalization (`normalizeLanguageHint`, `normalizeScriptPreference`), updated Whisper/LLM prompts, Web UI selectors, and tests.
- **Part E (Complete)**: Added `tests/freeTierAndQuota.test.ts` (quota pacing, cleanup, Urdu/English schema & normalization) and updated `.env.example` and `README.md` with migration 002, `MEDIA_RETENTION`, `GROQ_HOURLY_AUDIO_SEC`, `worker:cleanup`, and Urdu/English options.
- **LLM Reliability & Partial Recovery (Complete)**:
  - Fixed empty/reasoning responses (`finish_reason="length"` single `max_tokens` doubling retry, default `4000` / `8000` for notes, never using reasoning text), capped retries at 3 (`1s, 3s, 8s` backoff), and added a 10-minute in-memory circuit breaker persisted to `job_events` (`llm_health`).
  - Added Groq chat (`GROQ_LLM_MODEL`, default `openai/gpt-oss-120b`, secondary `openai/gpt-oss-20b`, `reasoning_effort: "low"`) as default fallback (`OPENROUTER_MODEL` -> Groq -> `OPENROUTER_FALLBACK_MODEL`) with 429 `retry-after` waiting, `404 model_not_found` skip-for-job handling, and job-start model health check.
  - Capped Whisper prompt at 800 chars (top 60 whole terms; Pass 1 capped at 80 terms; full term list retained for correction) with `invalid_prompt` fallback (400-char prompt -> no prompt, never falling back to turbo).
  - Merged segment classification + correction into one ~2000-word window call (skipping correction on high-confidence Whisper segments), defaulted verification OFF for lectures > 60 minutes (`VERIFY_LONG=true` to enable), and enforced `"Return ONLY JSON"` + zod/local/LLM repair.
  - Added `partial` job status (`shared/`, `supabase/migrations/003_partial_status.sql`), saved transcript + `failed_step` on LLM failure, added `"Retry notes"` in the Web UI, and logged per-step `duration_ms` timings to `job_events`.

## Unfinished
- **Job `e0d693f9-3d7b-47ee-bdce-4edd41ee8f28` (`lecture_id: b8c7f95d-e151-4a66-8cfd-6b497d141f57`)**: Checkpoints `term_hints.json` and `prepared_audio.json` are saved in Supabase, but a pre-existing stale worker process on the host claimed the re-queued job before the updated worker could process it, leaving status `failed` (old 1044-char prompt error).

## Next
1. Stop any pre-existing `worker.ts` Node process running on the host, then set job `e0d693f9-3d7b-47ee-bdce-4edd41ee8f28` back to `queued` and run `npm run worker` to resume from saved checkpoints.
2. **User Action**: Run `supabase/migrations/003_partial_status.sql` in the Supabase SQL Editor (and `002_free_tier_and_quota.sql` / `schema.sql` if not already applied).

## Run Notes (Step Timing)
- Every pipeline step (`llm_health_check`, `term_hints`, `prepare_audio`, `transcribe`, `classify_and_correct`, `chunk`, `notes`, `quiz`, `verify`) logs a `timing:<step>` event to `job_events` with `metadata: { step_name, duration_ms, step_status }` and a final `llm_health` summary event.
- CLI runs also print `stepTimings` in the JSON summary output.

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
