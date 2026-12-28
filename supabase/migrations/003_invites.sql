-- =============================================================================
-- Musafir's Kahani — Migration 003: Persisted Invite & Access Control Records
-- Stores listen-only friend invites with exact scope (all | trips | media).
-- =============================================================================

create table if not exists public.invites (
  id uuid primary key default gen_random_uuid(),
  owner uuid not null references auth.users(id) on delete cascade,
  email text not null,
  display_name text not null default '',
  scope text not null default 'all',
  trips jsonb not null default '[]'::jsonb,
  media_ids jsonb not null default '[]'::jsonb,
  message text not null default '',
  permission text not null default 'listen-only',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint invites_email_normalized check (email = lower(btrim(email)) and position('@' in email) > 1),
  constraint invites_scope_valid check (scope in ('all', 'trips', 'media')),
  constraint invites_permission_valid check (permission in ('listen-only')),
  constraint invites_unique_owner_email unique (owner, email)
);

create index if not exists idx_invites_email on public.invites (email);

drop trigger if exists trg_invites_updated_at on public.invites;
create trigger trg_invites_updated_at
  before update on public.invites
  for each row execute function public.set_updated_at();

alter table public.invites enable row level security;
alter table public.invites force row level security;

drop policy if exists invites_select_access on public.invites;
create policy invites_select_access on public.invites
  for select to authenticated
  using (owner = auth.uid() or email = public.current_verified_email());

drop policy if exists invites_insert_owner on public.invites;
create policy invites_insert_owner on public.invites
  for insert to authenticated
  with check (owner = auth.uid());

drop policy if exists invites_update_owner on public.invites;
create policy invites_update_owner on public.invites
  for update to authenticated
  using (owner = auth.uid())
  with check (owner = auth.uid());

drop policy if exists invites_delete_owner on public.invites;
create policy invites_delete_owner on public.invites
  for delete to authenticated
  using (owner = auth.uid());
