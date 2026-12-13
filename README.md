# Lecture Assistant

Pure Node.js + TypeScript monorepo that converts lecture URLs, audio/video recordings, and documents (PDF, DOCX, PPTX, TXT/MD) into structured Markdown study notes, glossaries, timestamped transcripts, and gradable quizzes.

## Architecture

- **`shared/` (`@lecture-assistant/shared`)**: Zod schemas, TypeScript types, Markdown Table of Contents builder, and quiz grading utilities.
- **`worker/` (`@lecture-assistant/worker`)**: Local Node.js pipeline & Supabase polling worker (`ffmpeg` silence-aware chunking, Groq Whisper ASR, OpenRouter LLM map-reduce notes + glossary + quiz + verification, context adaptation, SSRF-safe URL router, document extraction, and dual local + Supabase checkpointing).
- **`web/` (`@lecture-assistant/web`)**: Next.js 15 App Router + Tailwind CSS Web UI for submitting lectures (URL, file upload with optional 16 kHz mono WAV browser compression, pasted text, or local worker path), browsing a per-user library via Supabase Auth + RLS, viewing notes/glossary/transcripts with KaTeX math rendering, taking gradable quizzes, and exporting Markdown. Video platform links are best-effort; upload/local path are primary.
- **`supabase/schema.sql`**: PostgreSQL schema (`lectures`, `jobs`, `transcript_segments`, `notes`, `quizzes`, `job_events`, `lecture_checkpoints`) with per-user library via Supabase Auth + RLS policies and private `lectures` storage bucket policies.
- **`supabase/migrations/002_free_tier_and_quota.sql`**: Additive migration adding `media_path`/`media_deleted_at` retention columns, `waiting_quota` job status, and Urdu/English `language`/`script_preference` constraints.
- **`supabase/migrations/003_partial_status.sql`**: Additive migration adding `partial` to `jobs.status`.

## Prerequisites

- **Node.js 20+** and npm
- **`ffmpeg`** installed and available on `PATH` (for audio/video silence detection & chunking in `worker/`)
- **Supabase** project (Database + private Storage bucket named `lectures`)
- **OpenRouter API key** and **Groq API key**

## Setup

1. **Install dependencies**:
   ```bash
   npm install
   ```

2. **Configure environment variables**:
   - Copy `.env.example` to `.env` and fill in `OPENROUTER_API_KEY`, `GROQ_API_KEY`, `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, and `SUPABASE_BUCKET` (`lectures`).
   - Groq LLM defaults: `GROQ_LLM_MODEL=openai/gpt-oss-120b` (default fallback after `OPENROUTER_MODEL`), with secondary Groq model `openai/gpt-oss-20b` (used if `120b` hits 429 or fails).
   - Copy `web/.env.example` to `web/.env.local` and set:
     ```env
     NEXT_PUBLIC_SUPABASE_URL=your-supabase-url
     NEXT_PUBLIC_SUPABASE_ANON_KEY=your-supabase-anon-key
     ```

3. **Initialize Supabase database & storage**:
   - Create a **private** Storage bucket named `lectures` in Supabase Storage.
   - Paste `supabase/schema.sql` into the Supabase SQL Editor and run it once.
   - If upgrading an existing database, run `supabase/migrations/002_free_tier_and_quota.sql` once in the Supabase SQL Editor.

## Running Locally

- **Start the background worker** (polls Supabase `jobs` table, paces Groq Whisper calls under `GROQ_HOURLY_AUDIO_SEC` with `waiting_quota` resume, deletes completed bucket media when `MEDIA_RETENTION=delete`, and resumes checkpoints on retry):
  ```bash
  npm run worker
  ```

- **Clean up completed bucket files & old temp runs (> 7 days)**:
  ```bash
  npm run worker:cleanup
  ```

- **Start the Next.js Web UI**:
  ```bash
  npm run dev:web
  ```

- **Run the CLI pipeline directly** (no Supabase required; `--language mixed|en|ur`, `--script mixed|english|urdu`):
  ```bash
  npm run cli -- --audio samples/Recording.m4a --title "States of Matter" --subject Science --language mixed --script mixed
  ```

## Verification

```bash
npm test
npm run typecheck
npm run build
```

## Deploying `web/` to Vercel

In your Vercel project settings:
1. Import the GitHub repository and set **Root Directory** to `web`.
2. Add **only** these Environment Variables:
   - `NEXT_PUBLIC_SUPABASE_URL`
   - `NEXT_PUBLIC_SUPABASE_ANON_KEY`
3. In your Supabase project's **Authentication -> URL Configuration**, make sure **Site URL** and **Redirect URLs** include both your Vercel domain (e.g., `https://your-app.vercel.app`) and `http://localhost:3000`.
4. Deploy. Keep `npm run worker` running on your local machine (or a persistent server with `ffmpeg`) to process queued jobs. Video platform links are best-effort; upload/local path are primary.

   
