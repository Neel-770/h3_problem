-- LowCast Supabase Schema & Row-Level Security Policies
-- Run this once in your Supabase SQL Editor (https://supabase.com/dashboard -> SQL Editor)

-- 1. User Profiles (mirrors auth.users metadata)
create table if not exists public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  name text not null,
  email text not null,
  role text not null check (role in ('teacher', 'student')) default 'student',
  room_code text not null default 'room-101',
  subject text,
  created_at timestamptz not null default now()
);

alter table public.profiles enable row level security;

create policy "Users can read own profile"
  on public.profiles for select
  to authenticated
  using (auth.uid() = id);

create policy "Users can upsert own profile"
  on public.profiles for insert
  to authenticated
  with check (auth.uid() = id);

create policy "Users can update own profile"
  on public.profiles for update
  to authenticated
  using (auth.uid() = id);

-- 2. Lecture Rooms (rolling state metadata)
create table if not exists public.rooms (
  code text primary key,
  teacher_id uuid references auth.users(id) on delete set null,
  title text not null default 'Live Lecture',
  active_slide_index integer not null default 0,
  total_slides integer not null default 1,
  bandwidth_cap_kbps integer not null default 64,
  updated_at timestamptz not null default now()
);

alter table public.rooms enable row level security;

create policy "Authenticated users can view rooms"
  on public.rooms for select
  to authenticated
  using (true);

-- 3. Lecture Event Archive (optional persistent event-log replay)
create table if not exists public.lecture_events (
  id bigint generated always as identity primary key,
  room_code text not null references public.rooms(code) on delete cascade,
  seq integer not null,
  event_type smallint not null,
  teacher_ts integer not null,
  payload_b64 text not null,
  created_at timestamptz not null default now()
);

create index if not exists idx_lecture_events_room_seq
  on public.lecture_events (room_code, seq);

alter table public.lecture_events enable row level security;

create policy "Authenticated users can read lecture events"
  on public.lecture_events for select
  to authenticated
  using (true);

-- 4. Storage bucket for persistent WebP slide decks
insert into storage.buckets (id, name, public)
values ('slides', 'slides', false)
on conflict (id) do nothing;

create policy "Authenticated users can read slides"
  on storage.objects for select
  to authenticated
  using (bucket_id = 'slides');

create policy "Authenticated teachers can upload slides"
  on storage.objects for insert
  to authenticated
  with check (bucket_id = 'slides');

create policy "Authenticated teachers can update slides"
  on storage.objects for update
  to authenticated
  using (bucket_id = 'slides')
  with check (bucket_id = 'slides');
