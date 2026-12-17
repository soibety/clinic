-- All patient data is private. The public frontend must NEVER access tables directly.
create extension if not exists pgcrypto;
create table if not exists public.patients (
 id uuid primary key default gen_random_uuid(), full_name text not null,
 date_of_birth date not null, phone text not null, gender text not null,
 address text not null default '', created_at timestamptz not null default now()
);
create index if not exists patients_lookup on public.patients(phone,date_of_birth);
create table if not exists public.visits (
 id uuid primary key default gen_random_uuid(),patient_id uuid not null references public.patients(id),
 checkin_time timestamptz not null default now(),reason text not null default '',
 status text not null default 'waiting' check(status in ('waiting','done')),
 completed_at timestamptz
);
create index if not exists visits_patient_date on public.visits(patient_id,checkin_time desc);
create table if not exists public.medical_records (
 id uuid primary key default gen_random_uuid(),visit_id uuid not null unique references public.visits(id),
 symptoms text not null default '',diagnosis text not null default '',treatment text not null default '',
 medication text not null default '',notes text not null default '',followup_date date,
 updated_at timestamptz not null default now()
);
create table if not exists public.record_audit (
 id uuid primary key default gen_random_uuid(),visit_id uuid not null references public.visits(id),
 previous_record jsonb, new_record jsonb not null, changed_at timestamptz not null default now()
);
alter table public.patients enable row level security;
alter table public.visits enable row level security;
alter table public.medical_records enable row level security;
alter table public.record_audit enable row level security;
-- No policies: anon/authenticated cannot read or write. Edge Function uses service role.
revoke all on public.patients,public.visits,public.medical_records,public.record_audit from anon,authenticated;
