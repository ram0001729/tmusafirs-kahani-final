-- =============================================================================
-- Musafir's Kahani — Migration 002: Google Drive File Storage
-- Adds encrypted server-side Google Drive connections, file ownership index,
-- and extends media_grants / circle_posts CHECK constraints to accept gdrive: refs.
-- Run after 001_production_schema.sql in Supabase SQL Editor.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. drive_connections — Encrypted OAuth tokens (SERVER-ONLY via service role)
--    Zero policies granted to anon or authenticated clients so tokens can never
--    be read directly through PostgREST from any browser session.
-- -----------------------------------------------------------------------------

create table if not exists public.drive_connections (
  user_id uuid primary key references auth.users(id) on delete cascade,
  google_email text not null,
  folder_id text not null,
  access_token_enc text not null,
  refresh_token_enc text not null,
  token_expires_at timestamptz not null,
  scope text not null default 'https://www.googleapis.com/auth/drive.file',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

drop trigger if exists trg_drive_connections_updated_at on public.drive_connections;
create trigger trg_drive_connections_updated_at
  before update on public.drive_connections
  for each row execute function public.set_updated_at();

alter table public.drive_connections enable row level security;
alter table public.drive_connections force row level security;

revoke all on table public.drive_connections from public, anon, authenticated;
grant all on table public.drive_connections to service_role;

-- -----------------------------------------------------------------------------
-- 2. drive_files — Ownership & metadata index for files stored in Google Drive
-- -----------------------------------------------------------------------------

create table if not exists public.drive_files (
  file_id text primary key,
  owner uuid not null references auth.users(id) on delete cascade,
  name text not null,
  mime_type text not null,
  size_bytes bigint not null default 0,
  created_at timestamptz not null default now(),
  constraint drive_files_id_safe check (file_id ~ '^[a-zA-Z0-9_-]{8,128}$'),
  constraint drive_files_size_valid check (size_bytes >= 0 and size_bytes <= 524288000)
);

create index if not exists idx_drive_files_owner_created
  on public.drive_files (owner, created_at desc);

alter table public.drive_files enable row level security;
alter table public.drive_files force row level security;

drop policy if exists drive_files_select_own on public.drive_files;
create policy drive_files_select_own on public.drive_files
  for select to authenticated
  using (owner = auth.uid());

drop policy if exists drive_files_insert_own on public.drive_files;
create policy drive_files_insert_own on public.drive_files
  for insert to authenticated
  with check (owner = auth.uid());

drop policy if exists drive_files_delete_own on public.drive_files;
create policy drive_files_delete_own on public.drive_files
  for delete to authenticated
  using (owner = auth.uid());

-- -----------------------------------------------------------------------------
-- 3. Extend safe media URL CHECK constraints to allow gdrive:<fileId> refs
-- -----------------------------------------------------------------------------

alter table public.media_grants
  drop constraint if exists media_grants_media_safe;

alter table public.media_grants
  add constraint media_grants_media_safe check (
    media ~ '^(data:(image/(jpeg|jpg|png|webp|gif|avif)|video/(mp4|webm|quicktime|ogg));base64,|https://|storage:|gdrive:[a-zA-Z0-9_-]{8,128}$)'
  );

alter table public.circle_posts
  drop constraint if exists circle_posts_content_safe;

alter table public.circle_posts
  add constraint circle_posts_content_safe check (
    content ~ '^(data:(image/(jpeg|jpg|png|webp|gif|avif)|video/(mp4|webm|quicktime|ogg)|audio/(mpeg|mp3|wav|webm|ogg|mp4|aac|x-m4a|flac));base64,|https://|storage:|gdrive:[a-zA-Z0-9_-]{8,128}$)'
  );
