-- Lecture Assistant Supabase Schema (PostgreSQL + RLS)
-- Paste this into the Supabase SQL Editor and run once.

create extension if not exists "pgcrypto";

-- 1. Lectures metadata & input descriptors
create table if not exists public.lectures (
  id uuid primary key default gen_random_uuid(),
  title text not null default 'Untitled Lecture',
  subject text not null default '',
  language text not null default 'mixed' check (language in ('hi', 'en', 'mixed')),
  script_preference text not null default 'auto' check (script_preference in ('auto', 'roman', 'devanagari')),
  input_type text not null check (input_type in ('url', 'upload', 'text', 'document', 'local_path')),
  source_url text,
  storage_path text,
  local_path text,
  raw_text text,
  technical_terms jsonb not null default '[]'::jsonb,
  term_hints jsonb not null default '[]'::jsonb,
  reference_url text,
  reference_text text,
  source_kind text,
  whisper_models jsonb not null default '[]'::jsonb,
  has_missing_visual_cue boolean not null default false,
  notices jsonb not null default '[]'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- 2. Background processing jobs polled by the local Node worker
create table if not exists public.jobs (
  id uuid primary key default gen_random_uuid(),
  lecture_id uuid not null references public.lectures(id) on delete cascade,
  status text not null default 'queued' check (status in ('queued', 'running', 'completed', 'failed')),
  current_step text not null default 'queued',
  progress_pct int not null default 0 check (progress_pct >= 0 and progress_pct <= 100),
  options jsonb not null default '{}'::jsonb,
  checkpoint_state jsonb not null default '{}'::jsonb,
  error_message text,
  attempts int not null default 0,
  started_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index if not exists idx_jobs_status_created on public.jobs(status, created_at asc);
create index if not exists idx_jobs_lecture_id on public.jobs(lecture_id);

-- 3. Timestamped transcript segments (with original + context-corrected text & flags)
create table if not exists public.transcript_segments (
  id uuid primary key default gen_random_uuid(),
  lecture_id uuid not null references public.lectures(id) on delete cascade,
  segment_index int not null,
  start_sec double precision not null,
  end_sec double precision not null,
  text text not null,
  original_text text,
  correction_confidence double precision,
  classification text not null default 'lecture_content',
  is_important_callout boolean not null default false,
  flags jsonb not null default '[]'::jsonb,
  is_silence_gap boolean not null default false,
  whisper_model text,
  created_at timestamptz not null default now(),
  unique (lecture_id, segment_index)
);

create index if not exists idx_transcript_segments_lecture on public.transcript_segments(lecture_id, segment_index asc);

-- 4. Finished notes, glossary, and verification report
create table if not exists public.notes (
  id uuid primary key default gen_random_uuid(),
  lecture_id uuid not null unique references public.lectures(id) on delete cascade,
  notes_markdown text not null,
  toc_markdown text not null default '',
  excluded_markdown text not null default '',
  glossary jsonb not null default '[]'::jsonb,
  chunk_records jsonb not null default '[]'::jsonb,
  verification_report jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- 5. Practice questions & gradable interactive quizzes
create table if not exists public.quizzes (
  id uuid primary key default gen_random_uuid(),
  lecture_id uuid not null references public.lectures(id) on delete cascade,
  title text not null,
  difficulty_filter text not null default 'mixed',
  topic_filter text,
  practice_questions jsonb not null default '[]'::jsonb,
  quiz_payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists idx_quizzes_lecture on public.quizzes(lecture_id, created_at desc);

-- 6. Real-time / polling step events per job
create table if not exists public.job_events (
  id uuid primary key default gen_random_uuid(),
  job_id uuid not null references public.jobs(id) on delete cascade,
  lecture_id uuid not null references public.lectures(id) on delete cascade,
  step text not null,
  level text not null default 'info' check (level in ('info', 'notice', 'error')),
  message text not null,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists idx_job_events_job on public.job_events(job_id, created_at asc);

-- 7. Per-step / segment / chunk checkpoints for resumable long-lecture processing
create table if not exists public.lecture_checkpoints (
  lecture_id uuid not null references public.lectures(id) on delete cascade,
  ckpt_key text not null,
  payload jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (lecture_id, ckpt_key)
);

-- Enable Row-Level Security (RLS) on all tables
alter table public.lectures enable row level security;
alter table public.jobs enable row level security;
alter table public.transcript_segments enable row level security;
alter table public.notes enable row level security;
alter table public.quizzes enable row level security;
alter table public.job_events enable row level security;
alter table public.lecture_checkpoints enable row level security;

-- Policies for Web App (uses NEXT_PUBLIC_SUPABASE_ANON_KEY; Worker uses SUPABASE_SERVICE_ROLE_KEY which bypasses RLS)
drop policy if exists "lectures_web_select" on public.lectures;
create policy "lectures_web_select" on public.lectures for select to anon, authenticated using (true);
drop policy if exists "lectures_web_insert" on public.lectures;
create policy "lectures_web_insert" on public.lectures for insert to anon, authenticated with check (true);
drop policy if exists "lectures_web_delete" on public.lectures;
create policy "lectures_web_delete" on public.lectures for delete to anon, authenticated using (true);

drop policy if exists "jobs_web_select" on public.jobs;
create policy "jobs_web_select" on public.jobs for select to anon, authenticated using (true);
drop policy if exists "jobs_web_insert" on public.jobs;
create policy "jobs_web_insert" on public.jobs for insert to anon, authenticated with check (true);
drop policy if exists "jobs_web_update_requeue" on public.jobs;
create policy "jobs_web_update_requeue" on public.jobs for update to anon, authenticated
  using (true) with check (status in ('queued'));

drop policy if exists "segments_web_select" on public.transcript_segments;
create policy "segments_web_select" on public.transcript_segments for select to anon, authenticated using (true);

drop policy if exists "notes_web_select" on public.notes;
create policy "notes_web_select" on public.notes for select to anon, authenticated using (true);

drop policy if exists "quizzes_web_select" on public.quizzes;
create policy "quizzes_web_select" on public.quizzes for select to anon, authenticated using (true);

drop policy if exists "job_events_web_select" on public.job_events;
create policy "job_events_web_select" on public.job_events for select to anon, authenticated using (true);

-- Storage RLS for private bucket "lectures" (direct browser upload via Supabase client)
drop policy if exists "lectures_bucket_upload" on storage.objects;
create policy "lectures_bucket_upload" on storage.objects
  for insert to anon, authenticated
  with check (bucket_id = 'lectures');

drop policy if exists "lectures_bucket_update" on storage.objects;
create policy "lectures_bucket_update" on storage.objects
  for update to anon, authenticated
  using (bucket_id = 'lectures')
  with check (bucket_id = 'lectures');

drop policy if exists "lectures_bucket_read" on storage.objects;
create policy "lectures_bucket_read" on storage.objects
  for select to anon, authenticated
  using (bucket_id = 'lectures');
