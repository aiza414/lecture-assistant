-- Migration 002: Free-tier media retention columns, quota status, and Urdu/English script values.
-- Run this once in the Supabase SQL Editor (do not edit supabase/schema.sql in place).

-- 1. Add media tracking columns to lectures
alter table public.lectures
  add column if not exists media_path text,
  add column if not exists media_deleted_at timestamptz;

-- 2. Add 'waiting_quota' to jobs.status allowed values (if constrained; no-op if plain text)
do $$
declare
  c record;
  found_constraint boolean := false;
  col_type_name text;
begin
  select t.typname
    into col_type_name
    from pg_attribute a
    join pg_class cl on cl.oid = a.attrelid
    join pg_namespace n on n.oid = cl.relnamespace
    join pg_type t on t.oid = a.atttypid
   where n.nspname = 'public'
     and cl.relname = 'jobs'
     and a.attname = 'status'
     and t.typtype = 'e';

  if col_type_name is not null then
    execute format('alter type public.%I add value if not exists %L', col_type_name, 'waiting_quota');
  else
    for c in
      select conname
        from pg_constraint
       where conrelid = 'public.jobs'::regclass
         and contype = 'c'
         and pg_get_constraintdef(oid) ~* '\mstatus\M'
    loop
      found_constraint := true;
      execute format('alter table public.jobs drop constraint %I', c.conname);
    end loop;

    if found_constraint then
      alter table public.jobs
        add constraint jobs_status_check
        check (status in ('queued', 'running', 'waiting_quota', 'completed', 'failed'));
    end if;
    -- If status is plain text with no constraint, no-op.
  end if;
end $$;

-- 3. Update lectures language & script_preference CHECK constraints if present (otherwise no-op)
do $$
declare
  c record;
  found_lang boolean := false;
  found_script boolean := false;
begin
  for c in
    select conname
      from pg_constraint
     where conrelid = 'public.lectures'::regclass
       and contype = 'c'
       and pg_get_constraintdef(oid) ~* '\mlanguage\M'
  loop
    found_lang := true;
    execute format('alter table public.lectures drop constraint %I', c.conname);
  end loop;

  if found_lang then
    alter table public.lectures
      add constraint lectures_language_check
      check (language in ('ur', 'en', 'mixed', 'hi'));
  end if;

  for c in
    select conname
      from pg_constraint
     where conrelid = 'public.lectures'::regclass
       and contype = 'c'
       and pg_get_constraintdef(oid) ~* '\mscript_preference\M'
  loop
    found_script := true;
    execute format('alter table public.lectures drop constraint %I', c.conname);
  end loop;

  if found_script then
    alter table public.lectures
      add constraint lectures_script_preference_check
      check (script_preference in ('mixed', 'english', 'urdu', 'auto', 'roman', 'devanagari'));
    alter table public.lectures
      alter column script_preference set default 'mixed';
  end if;
  -- If lectures has no language/script CHECK constraint, no-op.
end $$;
