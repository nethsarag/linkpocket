-- ============================================================================
-- LinkPocket — Supabase PostgreSQL Schema & Zero-Trust Row Level Security (RLS)
-- Paste and run this entire script in: Supabase Dashboard -> SQL Editor -> Run
-- ============================================================================

-- 1. Tables
create table if not exists public.folders (
  id text primary key check (id ~ '^[A-Za-z0-9_-]{1,64}$'),
  name text not null check (char_length(trim(name)) > 0 and char_length(name) <= 60),
  owner_uid uuid not null references auth.users(id) on delete cascade,
  owner_email text not null check (owner_email = lower(owner_email)),
  member_emails text[] not null default '{}',
  editor_emails text[] not null default '{}',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint folders_owner_in_members check (owner_email = any(member_emails)),
  constraint folders_editors_subset_members check (editor_emails <@ member_emails)
);

create table if not exists public.notes (
  id text primary key check (id ~ '^[A-Za-z0-9_-]{1,64}$'),
  folder_id text not null references public.folders(id) on delete cascade,
  title text not null default '' check (char_length(title) <= 120),
  text text not null default '' check (char_length(text) <= 5000),
  updated_by text not null check (updated_by = lower(updated_by)),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- 2. Indexes for fast member lookups and folder cascades
create index if not exists idx_folders_member_emails on public.folders using gin (member_emails);
create index if not exists idx_folders_owner_uid on public.folders (owner_uid);
create index if not exists idx_notes_folder_id on public.notes (folder_id);

-- 3. Helper function for current authenticated user's lowercase email
create or replace function public.lp_auth_email()
returns text
language sql
stable
as $$
  select lower(coalesce(auth.jwt() ->> 'email', ''));
$$;

-- 4. Immutability & non-owner self-removal guard triggers
create or replace function public.lp_enforce_folder_rules()
returns trigger
language plpgsql
as $$
declare
  me text := public.lp_auth_email();
begin
  new.owner_email := lower(new.owner_email);
  new.member_emails := coalesce(
    array(select distinct lower(e) from unnest(new.member_emails) as e where trim(e) <> ''),
    '{}'::text[]
  );
  new.editor_emails := coalesce(
    array(select distinct lower(e) from unnest(new.editor_emails) as e where trim(e) <> ''),
    '{}'::text[]
  );

  if tg_op = 'UPDATE' then
    if new.id <> old.id or new.owner_uid <> old.owner_uid or new.owner_email <> old.owner_email or new.created_at <> old.created_at then
      raise exception 'Folder owner and identity fields cannot be modified.';
    end if;

    -- Non-owner member may only remove themselves from member_emails / editor_emails
    if auth.uid() is not null and old.owner_uid <> auth.uid() then
      if not (me = any(old.member_emails)) then
        raise exception 'Not a member of this folder.';
      end if;
      if new.name <> old.name
         or new.member_emails <> array_remove(old.member_emails, me)
         or new.editor_emails <> array_remove(old.editor_emails, me) then
        raise exception 'Only the folder owner can modify folder name or other members.';
      end if;
    end if;
  end if;

  return new;
end;
$$;

drop trigger if exists trg_lp_enforce_folder_rules on public.folders;
create trigger trg_lp_enforce_folder_rules
before insert or update on public.folders
for each row execute function public.lp_enforce_folder_rules();

create or replace function public.lp_enforce_note_rules()
returns trigger
language plpgsql
as $$
begin
  new.updated_by := lower(new.updated_by);
  if tg_op = 'UPDATE' then
    if new.id <> old.id or new.folder_id <> old.folder_id or new.created_at <> old.created_at then
      raise exception 'Note ID, folder, and creation timestamp cannot be modified.';
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_lp_enforce_note_rules on public.notes;
create trigger trg_lp_enforce_note_rules
before insert or update on public.notes
for each row execute function public.lp_enforce_note_rules();

-- 5. Enable Row Level Security (Default Deny)
alter table public.folders enable row level security;
alter table public.notes enable row level security;

revoke all on public.folders, public.notes from anon, public;
grant usage on schema public to authenticated;
grant select, insert, update, delete on public.folders, public.notes to authenticated;

-- 6. RLS Policies: folders
drop policy if exists "folders_select_member" on public.folders;
create policy "folders_select_member"
on public.folders for select
to authenticated
using (
  auth.uid() is not null
  and public.lp_auth_email() <> ''
  and public.lp_auth_email() = any(member_emails)
);

drop policy if exists "folders_insert_owner" on public.folders;
create policy "folders_insert_owner"
on public.folders for insert
to authenticated
with check (
  auth.uid() is not null
  and public.lp_auth_email() <> ''
  and owner_uid = auth.uid()
  and owner_email = public.lp_auth_email()
  and member_emails = array[public.lp_auth_email()]
  and editor_emails = '{}'::text[]
);

drop policy if exists "folders_update_owner" on public.folders;
create policy "folders_update_owner"
on public.folders for update
to authenticated
using (
  auth.uid() is not null
  and owner_uid = auth.uid()
)
with check (
  owner_uid = auth.uid()
  and owner_email = public.lp_auth_email()
  and owner_email = any(member_emails)
  and editor_emails <@ member_emails
);

drop policy if exists "folders_update_member_leave" on public.folders;
create policy "folders_update_member_leave"
on public.folders for update
to authenticated
using (
  auth.uid() is not null
  and owner_uid <> auth.uid()
  and public.lp_auth_email() <> ''
  and public.lp_auth_email() = any(member_emails)
)
with check (
  not (public.lp_auth_email() = any(member_emails))
  and not (public.lp_auth_email() = any(editor_emails))
);

drop policy if exists "folders_delete_owner" on public.folders;
create policy "folders_delete_owner"
on public.folders for delete
to authenticated
using (
  auth.uid() is not null
  and owner_uid = auth.uid()
);

-- 7. RLS Policies: notes
drop policy if exists "notes_select_member" on public.notes;
create policy "notes_select_member"
on public.notes for select
to authenticated
using (
  auth.uid() is not null
  and public.lp_auth_email() <> ''
  and exists (
    select 1 from public.folders f
    where f.id = notes.folder_id
      and public.lp_auth_email() = any(f.member_emails)
  )
);

drop policy if exists "notes_insert_editor" on public.notes;
create policy "notes_insert_editor"
on public.notes for insert
to authenticated
with check (
  auth.uid() is not null
  and public.lp_auth_email() <> ''
  and updated_by = public.lp_auth_email()
  and exists (
    select 1 from public.folders f
    where f.id = notes.folder_id
      and (
        f.owner_email = public.lp_auth_email()
        or public.lp_auth_email() = any(f.editor_emails)
      )
  )
);

drop policy if exists "notes_update_editor" on public.notes;
create policy "notes_update_editor"
on public.notes for update
to authenticated
using (
  auth.uid() is not null
  and public.lp_auth_email() <> ''
  and exists (
    select 1 from public.folders f
    where f.id = notes.folder_id
      and (
        f.owner_email = public.lp_auth_email()
        or public.lp_auth_email() = any(f.editor_emails)
      )
  )
)
with check (
  updated_by = public.lp_auth_email()
  and exists (
    select 1 from public.folders f
    where f.id = notes.folder_id
      and (
        f.owner_email = public.lp_auth_email()
        or public.lp_auth_email() = any(f.editor_emails)
      )
  )
);

drop policy if exists "notes_delete_editor" on public.notes;
create policy "notes_delete_editor"
on public.notes for delete
to authenticated
using (
  auth.uid() is not null
  and public.lp_auth_email() <> ''
  and exists (
    select 1 from public.folders f
    where f.id = notes.folder_id
      and (
        f.owner_email = public.lp_auth_email()
        or public.lp_auth_email() = any(f.editor_emails)
      )
  )
);
