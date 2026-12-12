-- Migration 003: Add 'partial' to jobs.status allowed values.
-- Run this once in the Supabase SQL Editor (do not edit supabase/schema.sql in place).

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
    execute format('alter type public.%I add value if not exists %L', col_type_name, 'partial');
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
        check (status in ('queued', 'running', 'waiting_quota', 'partial', 'completed', 'failed'));
    end if;
    -- If jobs.status has no CHECK constraint (plain text), no-op.
  end if;
end $$;
