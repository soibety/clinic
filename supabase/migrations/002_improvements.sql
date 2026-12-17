-- 002: queue numbers, richer visit statuses, accent-insensitive search,
-- rate limiting, staff attribution in audit and transactional RPCs.
-- Safe to run once after 001_init.sql. Run in Supabase SQL Editor.

create schema if not exists extensions;
create extension if not exists unaccent with schema extensions;

-- Visits: local clinic day + daily queue number + richer status.
alter table public.visits add column if not exists visit_day date;
alter table public.visits add column if not exists queue_number int;
alter table public.visits add column if not exists started_at timestamptz;

update public.visits
   set visit_day = (checkin_time at time zone 'Asia/Ho_Chi_Minh')::date
 where visit_day is null;

with numbered as (
  select id, row_number() over (partition by visit_day order by checkin_time, id) as n
    from public.visits
)
update public.visits v
   set queue_number = numbered.n
  from numbered
 where v.id = numbered.id and v.queue_number is null;

alter table public.visits alter column visit_day set default (now() at time zone 'Asia/Ho_Chi_Minh')::date;
alter table public.visits alter column visit_day set not null;
alter table public.visits alter column queue_number set not null;

create unique index if not exists visits_day_queue on public.visits(visit_day, queue_number);

alter table public.visits drop constraint if exists visits_status_check;
alter table public.visits add constraint visits_status_check
  check (status in ('waiting', 'in_progress', 'done', 'cancelled', 'no_show'));

-- Patients: accent-insensitive search key maintained by trigger.
alter table public.patients add column if not exists search_name text not null default '';

create or replace function public.patients_set_search_name() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.search_name := lower(extensions.unaccent(new.full_name));
  return new;
end $$;

drop trigger if exists patients_search_name on public.patients;
create trigger patients_search_name before insert or update of full_name on public.patients
  for each row execute function public.patients_set_search_name();

update public.patients set search_name = lower(extensions.unaccent(full_name));

-- Follow-up lookups.
create index if not exists medical_records_followup on public.medical_records(followup_date)
  where followup_date is not null;

-- Audit: who changed the record (staff name entered at unlock).
alter table public.record_audit add column if not exists changed_by text not null default '';

-- Rate limiting events (PIN failures, registrations).
create table if not exists public.rate_events (
  id bigint generated always as identity primary key,
  bucket text not null,
  created_at timestamptz not null default now()
);
create index if not exists rate_events_bucket_time on public.rate_events(bucket, created_at desc);
alter table public.rate_events enable row level security;
revoke all on public.rate_events from anon, authenticated;

-- Creates (or returns the existing active) visit for today with a queue number.
-- A per-day advisory lock makes queue numbers gap-free and race-free.
create or replace function public.create_visit(p_patient_id uuid, p_reason text default '')
returns jsonb language plpgsql set search_path = '' as $$
declare
  v_day date := (now() at time zone 'Asia/Ho_Chi_Minh')::date;
  v_id uuid;
  v_queue int;
begin
  perform pg_advisory_xact_lock(hashtext('clinic_queue'), hashtext(v_day::text));

  select v.id, v.queue_number into v_id, v_queue
    from public.visits v
   where v.patient_id = p_patient_id and v.visit_day = v_day
     and v.status in ('waiting', 'in_progress')
   limit 1;
  if found then
    return jsonb_build_object('visit_id', v_id, 'queue_number', v_queue, 'already_waiting', true);
  end if;

  select coalesce(max(v.queue_number), 0) + 1 into v_queue
    from public.visits v where v.visit_day = v_day;

  insert into public.visits (patient_id, reason, visit_day, queue_number)
  values (p_patient_id, coalesce(p_reason, ''), v_day, v_queue)
  returning id into v_id;

  return jsonb_build_object('visit_id', v_id, 'queue_number', v_queue, 'already_waiting', false);
end $$;

-- Finds or creates the patient and today's visit in one transaction.
-- Returns {conflict:true} when the identity is ambiguous (needs reception check).
create or replace function public.register_patient(
  p_full_name text, p_phone text, p_dob date, p_gender text, p_address text, p_reason text
) returns jsonb language plpgsql set search_path = '' as $$
declare
  v_total int;
  v_exact uuid[];
  v_id uuid;
begin
  perform pg_advisory_xact_lock(hashtext('clinic_patient'), hashtext(p_phone || '|' || p_dob::text));

  select count(*) into v_total
    from public.patients p where p.phone = p_phone and p.date_of_birth = p_dob;

  if v_total = 0 then
    insert into public.patients (full_name, phone, date_of_birth, gender, address)
    values (p_full_name, p_phone, p_dob, p_gender, coalesce(p_address, ''))
    returning id into v_id;
  else
    select array_agg(p.id) into v_exact
      from public.patients p
     where p.phone = p_phone and p.date_of_birth = p_dob
       and lower(regexp_replace(btrim(p.full_name), '\s+', ' ', 'g'))
         = lower(regexp_replace(btrim(p_full_name), '\s+', ' ', 'g'));
    if v_total <> 1 or coalesce(cardinality(v_exact), 0) <> 1 then
      return jsonb_build_object('conflict', true);
    end if;
    v_id := v_exact[1];
  end if;

  return public.create_visit(v_id, p_reason) || jsonb_build_object('patient_id', v_id);
end $$;

-- Upserts the medical record, writes the audit row and updates visit status atomically.
create or replace function public.save_medical_record(
  p_visit_id uuid, p_record jsonb, p_complete boolean, p_changed_by text
) returns jsonb language plpgsql set search_path = '' as $$
declare
  v_status text;
  v_old jsonb;
  v_new jsonb;
begin
  select v.status into v_status from public.visits v where v.id = p_visit_id for update;
  if not found then
    raise exception 'visit_not_found' using errcode = 'P0002';
  end if;

  select to_jsonb(m) into v_old from public.medical_records m where m.visit_id = p_visit_id;

  v_new := jsonb_build_object(
    'symptoms', coalesce(p_record->>'symptoms', ''),
    'diagnosis', coalesce(p_record->>'diagnosis', ''),
    'treatment', coalesce(p_record->>'treatment', ''),
    'medication', coalesce(p_record->>'medication', ''),
    'notes', coalesce(p_record->>'notes', ''),
    'followup_date', nullif(p_record->>'followup_date', '')
  );

  insert into public.medical_records as m
    (visit_id, symptoms, diagnosis, treatment, medication, notes, followup_date, updated_at)
  values (p_visit_id, v_new->>'symptoms', v_new->>'diagnosis', v_new->>'treatment',
          v_new->>'medication', v_new->>'notes', (v_new->>'followup_date')::date, now())
  on conflict (visit_id) do update set
    symptoms = excluded.symptoms, diagnosis = excluded.diagnosis, treatment = excluded.treatment,
    medication = excluded.medication, notes = excluded.notes,
    followup_date = excluded.followup_date, updated_at = now();

  insert into public.record_audit (visit_id, previous_record, new_record, changed_by)
  values (p_visit_id, v_old, v_new, coalesce(p_changed_by, ''));

  if p_complete then
    update public.visits set status = 'done', completed_at = now(),
           started_at = coalesce(started_at, now())
     where id = p_visit_id;
    v_status := 'done';
  elsif v_status = 'waiting' then
    update public.visits set status = 'in_progress', started_at = coalesce(started_at, now())
     where id = p_visit_id;
    v_status := 'in_progress';
  end if;

  return jsonb_build_object('status', v_status);
end $$;

-- Only the Edge Function (service_role) may call these.
revoke all on function public.create_visit(uuid, text) from public, anon, authenticated;
revoke all on function public.register_patient(text, text, date, text, text, text) from public, anon, authenticated;
revoke all on function public.save_medical_record(uuid, jsonb, boolean, text) from public, anon, authenticated;
revoke all on function public.patients_set_search_name() from public, anon, authenticated;
grant execute on function public.create_visit(uuid, text) to service_role;
grant execute on function public.register_patient(text, text, date, text, text, text) to service_role;
grant execute on function public.save_medical_record(uuid, jsonb, boolean, text) to service_role;
