-- =============================================================================
-- Musafir's Kahani — Production Database & Storage Schema (PostgreSQL / Supabase)
-- Run in Supabase SQL Editor or via `supabase db push`.
-- Idempotent where practical so re-running does not corrupt existing data.
-- =============================================================================

create extension if not exists pgcrypto;

-- -----------------------------------------------------------------------------
-- Security helpers (SECURITY DEFINER with pinned search_path to avoid RLS
-- recursion and prevent spoofing via user-editable user_metadata).
-- -----------------------------------------------------------------------------

create or replace function public.current_verified_email()
returns text
language sql
stable
security definer
set search_path = public, auth
as $$
  select lower(u.email)
  from auth.users u
  where u.id = auth.uid()
    and u.email is not null
    and u.email_confirmed_at is not null
  limit 1;
$$;

revoke all on function public.current_verified_email() from public;
grant execute on function public.current_verified_email() to authenticated;

create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

-- -----------------------------------------------------------------------------
-- 1. memories — Private per-user travel memories with optimistic concurrency
-- -----------------------------------------------------------------------------

create table if not exists public.memories (
  id uuid primary key default gen_random_uuid(),
  owner uuid not null references auth.users(id) on delete cascade,
  entry jsonb not null,
  revision uuid not null default gen_random_uuid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint memories_entry_is_object check (jsonb_typeof(entry) = 'object')
);

create index if not exists idx_memories_owner_updated
  on public.memories (owner, updated_at desc);

create index if not exists idx_memories_owner_date
  on public.memories (owner, ((entry ->> 'date')) desc);

drop trigger if exists trg_memories_updated_at on public.memories;
create trigger trg_memories_updated_at
  before update on public.memories
  for each row execute function public.set_updated_at();

alter table public.memories enable row level security;
alter table public.memories force row level security;

drop policy if exists memories_select_own on public.memories;
create policy memories_select_own on public.memories
  for select to authenticated
  using (owner = auth.uid());

drop policy if exists memories_insert_own on public.memories;
create policy memories_insert_own on public.memories
  for insert to authenticated
  with check (owner = auth.uid());

drop policy if exists memories_update_own on public.memories;
create policy memories_update_own on public.memories
  for update to authenticated
  using (owner = auth.uid())
  with check (owner = auth.uid());

drop policy if exists memories_delete_own on public.memories;
create policy memories_delete_own on public.memories
  for delete to authenticated
  using (owner = auth.uid());

-- -----------------------------------------------------------------------------
-- 2. media_grants — Private friend-only photo/video sharing
-- -----------------------------------------------------------------------------

create table if not exists public.media_grants (
  id uuid primary key default gen_random_uuid(),
  owner uuid not null references auth.users(id) on delete cascade,
  source uuid not null,
  cloud_memory uuid null references public.memories(id) on delete cascade,
  recipient text not null,
  media text not null,
  created_at timestamptz not null default now(),
  constraint media_grants_recipient_normalized check (recipient = lower(btrim(recipient)) and position('@' in recipient) > 1),
  constraint media_grants_media_safe check (
    media ~ '^(data:(image/(jpeg|jpg|png|webp|gif|avif)|video/(mp4|webm|quicktime|ogg));base64,|https://|storage:)'
  ),
  constraint media_grants_unique_recipient unique (owner, source, recipient)
);

create index if not exists idx_media_grants_owner_source
  on public.media_grants (owner, source);

create index if not exists idx_media_grants_recipient
  on public.media_grants (recipient, created_at desc);

alter table public.media_grants enable row level security;
alter table public.media_grants force row level security;

drop policy if exists media_grants_select_authorized on public.media_grants;
create policy media_grants_select_authorized on public.media_grants
  for select to authenticated
  using (
    owner = auth.uid()
    or recipient = public.current_verified_email()
  );

drop policy if exists media_grants_insert_owner on public.media_grants;
create policy media_grants_insert_owner on public.media_grants
  for insert to authenticated
  with check (
    owner = auth.uid()
    and recipient <> coalesce(public.current_verified_email(), '')
    and (
      cloud_memory is null
      or exists (
        select 1 from public.memories m
        where m.id = cloud_memory and m.owner = auth.uid()
      )
    )
  );

drop policy if exists media_grants_delete_owner on public.media_grants;
create policy media_grants_delete_owner on public.media_grants
  for delete to authenticated
  using (owner = auth.uid());

-- -----------------------------------------------------------------------------
-- 3. circles — Private travel circles
-- -----------------------------------------------------------------------------

create table if not exists public.circles (
  id uuid primary key default gen_random_uuid(),
  owner uuid not null default auth.uid() references auth.users(id) on delete cascade,
  name text not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint circles_name_length check (char_length(btrim(name)) between 1 and 80)
);

create index if not exists idx_circles_owner on public.circles (owner);

drop trigger if exists trg_circles_updated_at on public.circles;
create trigger trg_circles_updated_at
  before update on public.circles
  for each row execute function public.set_updated_at();

-- -----------------------------------------------------------------------------
-- 4. circle_members — Circle membership & RBAC roles
-- -----------------------------------------------------------------------------

create table if not exists public.circle_members (
  circle uuid not null references public.circles(id) on delete cascade,
  email text not null,
  role text not null default 'viewer',
  created_at timestamptz not null default now(),
  primary key (circle, email),
  constraint circle_members_email_normalized check (email = lower(btrim(email)) and position('@' in email) > 1),
  constraint circle_members_role_valid check (role in ('viewer', 'contributor'))
);

create index if not exists idx_circle_members_email on public.circle_members (email);

-- RLS helper functions (after tables exist)
create or replace function public.is_circle_owner(target_circle uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.circles c
    where c.id = target_circle and c.owner = auth.uid()
  );
$$;

create or replace function public.is_circle_member(target_circle uuid)
returns boolean
language sql
stable
security definer
set search_path = public, auth
as $$
  select exists (
    select 1 from public.circle_members cm
    where cm.circle = target_circle
      and cm.email = public.current_verified_email()
  );
$$;

create or replace function public.can_post_to_circle(target_circle uuid)
returns boolean
language sql
stable
security definer
set search_path = public, auth
as $$
  select public.is_circle_owner(target_circle)
    or exists (
      select 1 from public.circle_members cm
      where cm.circle = target_circle
        and cm.email = public.current_verified_email()
        and cm.role = 'contributor'
    );
$$;

revoke all on function public.is_circle_owner(uuid) from public;
revoke all on function public.is_circle_member(uuid) from public;
revoke all on function public.can_post_to_circle(uuid) from public;
grant execute on function public.is_circle_owner(uuid) to authenticated;
grant execute on function public.is_circle_member(uuid) to authenticated;
grant execute on function public.can_post_to_circle(uuid) to authenticated;

alter table public.circles enable row level security;
alter table public.circles force row level security;

drop policy if exists circles_select_access on public.circles;
create policy circles_select_access on public.circles
  for select to authenticated
  using (owner = auth.uid() or public.is_circle_member(id));

drop policy if exists circles_insert_owner on public.circles;
create policy circles_insert_owner on public.circles
  for insert to authenticated
  with check (owner = auth.uid());

drop policy if exists circles_update_owner on public.circles;
create policy circles_update_owner on public.circles
  for update to authenticated
  using (owner = auth.uid())
  with check (owner = auth.uid());

drop policy if exists circles_delete_owner on public.circles;
create policy circles_delete_owner on public.circles
  for delete to authenticated
  using (owner = auth.uid());

alter table public.circle_members enable row level security;
alter table public.circle_members force row level security;

-- Owners see all members; members see only their own membership row (prevents email enumeration!)
drop policy if exists circle_members_select_access on public.circle_members;
create policy circle_members_select_access on public.circle_members
  for select to authenticated
  using (
    public.is_circle_owner(circle)
    or email = public.current_verified_email()
  );

drop policy if exists circle_members_insert_owner on public.circle_members;
create policy circle_members_insert_owner on public.circle_members
  for insert to authenticated
  with check (
    public.is_circle_owner(circle)
    and email <> coalesce(public.current_verified_email(), '')
  );

drop policy if exists circle_members_update_owner on public.circle_members;
create policy circle_members_update_owner on public.circle_members
  for update to authenticated
  using (public.is_circle_owner(circle))
  with check (public.is_circle_owner(circle));

drop policy if exists circle_members_delete_owner_or_self on public.circle_members;
create policy circle_members_delete_owner_or_self on public.circle_members
  for delete to authenticated
  using (
    public.is_circle_owner(circle)
    or email = public.current_verified_email()
  );

-- -----------------------------------------------------------------------------
-- 5. circle_posts — Shared media posts inside a circle
-- -----------------------------------------------------------------------------

create table if not exists public.circle_posts (
  id uuid primary key default gen_random_uuid(),
  circle uuid not null references public.circles(id) on delete cascade,
  source uuid not null,
  author uuid not null default auth.uid() references auth.users(id) on delete cascade,
  kind text not null,
  content text not null,
  created_at timestamptz not null default now(),
  constraint circle_posts_kind_valid check (kind in ('photo', 'video', 'voice')),
  constraint circle_posts_content_safe check (
    content ~ '^(data:(image/(jpeg|jpg|png|webp|gif|avif)|video/(mp4|webm|quicktime|ogg)|audio/(mpeg|mp3|wav|webm|ogg|mp4|aac|x-m4a|flac));base64,|https://|storage:)'
  )
);

create index if not exists idx_circle_posts_circle_created
  on public.circle_posts (circle, created_at desc);

create index if not exists idx_circle_posts_source_kind
  on public.circle_posts (source, kind, created_at desc);

alter table public.circle_posts enable row level security;
alter table public.circle_posts force row level security;

drop policy if exists circle_posts_select_access on public.circle_posts;
create policy circle_posts_select_access on public.circle_posts
  for select to authenticated
  using (public.is_circle_owner(circle) or public.is_circle_member(circle));

drop policy if exists circle_posts_insert_contributor on public.circle_posts;
create policy circle_posts_insert_contributor on public.circle_posts
  for insert to authenticated
  with check (
    author = auth.uid()
    and public.can_post_to_circle(circle)
  );

drop policy if exists circle_posts_delete_owner_or_author on public.circle_posts;
create policy circle_posts_delete_owner_or_author on public.circle_posts
  for delete to authenticated
  using (
    author = auth.uid()
    or public.is_circle_owner(circle)
  );

-- -----------------------------------------------------------------------------
-- 6. Private Storage bucket for large photos, videos & voice notes
--    (Bypasses Vercel 4.5 MB serverless body limit and keeps Postgres lean)
-- -----------------------------------------------------------------------------

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'musafir-media',
  'musafir-media',
  false,
  52428800, -- 50 MB max per object
  array[
    'image/jpeg', 'image/png', 'image/webp', 'image/gif', 'image/avif',
    'video/mp4', 'video/webm', 'video/quicktime', 'video/ogg',
    'audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/webm', 'audio/ogg',
    'audio/mp4', 'audio/aac', 'audio/x-m4a', 'audio/flac'
  ]
)
on conflict (id) do update set
  public = false,
  file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists musafir_storage_select_own on storage.objects;
create policy musafir_storage_select_own on storage.objects
  for select to authenticated
  using (
    bucket_id = 'musafir-media'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

drop policy if exists musafir_storage_insert_own on storage.objects;
create policy musafir_storage_insert_own on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'musafir-media'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

drop policy if exists musafir_storage_update_own on storage.objects;
create policy musafir_storage_update_own on storage.objects
  for update to authenticated
  using (
    bucket_id = 'musafir-media'
    and (storage.foldername(name))[1] = auth.uid()::text
  )
  with check (
    bucket_id = 'musafir-media'
    and (storage.foldername(name))[1] = auth.uid()::text
  );

drop policy if exists musafir_storage_delete_own on storage.objects;
create policy musafir_storage_delete_own on storage.objects
  for delete to authenticated
  using (
    bucket_id = 'musafir-media'
    and (storage.foldername(name))[1] = auth.uid()::text
  );
