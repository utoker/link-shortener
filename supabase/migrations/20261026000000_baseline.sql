-- Baseline: the schema as it was before the first tracked change
-- (20261027130000_add_link_lookup_functions.sql), so that the migrations
-- after it build the whole schema from an empty database.
--
-- How it was made (2026-11-29): the production database's catalog (tables,
-- columns, constraints, indexes, policies, functions and grants) was read,
-- then wound back through every later migration. Running this file and then
-- the later migrations gives the same schema as production; the one
-- difference is 20261116120000_click_count_not_null, which production
-- hasn't had applied.
--
-- Objects marked RECONSTRUCTED were dropped or replaced by a later migration
-- before anyone saved their definitions. They are rebuilt from what those
-- migrations say about them, only so that the migrations apply; none of them
-- survives to the end.
--
-- Production runs on Supabase, which already has the anon, authenticated and
-- service_role roles, the auth schema, and default privileges that grant
-- those three roles everything on new tables and functions in public. The
-- grants below rely on that, as production did; later migrations take
-- rights away.

-- ── Who is asking ───────────────────────────────────────────────────────────
-- The signed-in user's id: the "sub" claim of the JWT that Supabase's API
-- puts in request.jwt.claims, or null without a login.

create function public.current_user_uuid()
returns uuid
language sql
stable
set search_path = ''
as $$
  SELECT (current_setting('request.jwt.claims', true)::json ->> 'sub')::uuid;
$$;

-- ── Links ───────────────────────────────────────────────────────────────────

create table public.links (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique,
  url text not null,
  -- null for links made without an account
  user_id uuid references auth.users (id) on delete cascade,
  created_at timestamp default now(), -- UTC, without a time zone
  click_count integer default 0
);

create index idx_links_user_id on public.links (user_id);

alter table public.links enable row level security;

-- RECONSTRUCTED: 20261027130100 says it allowed `slug is not null OR owner`,
-- which showed every row to everyone, and narrows it to the owner.
create policy select_links on public.links
  for select
  using (slug is not null or public.current_user_uuid() = user_id);

-- RECONSTRUCTED: 20261027130100 says it let anonymous requests set any
-- user_id; 20261031160000 drops it.
create policy insert_links on public.links
  for insert
  with check (true);

-- RECONSTRUCTED: 20261031160000 says it let owners change a link's URL, and
-- drops it.
create policy update_own_links on public.links
  for update
  using (public.current_user_uuid() = user_id);

-- Owners may delete their own links (deleteLink relies on this).
create policy delete_own_links on public.links
  for delete
  using (public.current_user_uuid() = user_id);

-- RECONSTRUCTED: the click counter the middleware used until
-- 20261101120100 dropped it for record_click.
create function public.increment_click(p_slug text)
returns void
language sql
security definer
set search_path = ''
as $$
  update public.links set click_count = click_count + 1 where slug = p_slug;
$$;

-- ── Clicks ──────────────────────────────────────────────────────────────────
-- Unused until 20261101120000 turned it into per-click details for stats.

create table public.click_events (
  id uuid primary key default gen_random_uuid(),
  link_id uuid references public.links (id) on delete cascade,
  clicked_at timestamp default now(),
  -- RECONSTRUCTED: both dropped by 20261101120000; the generated types
  -- (src/lib/types/database.types.ts in July 2025) show them as strings.
  ip_address text,
  user_agent text
);

create index idx_click_events_link_id on public.click_events (link_id);

alter table public.click_events enable row level security;

create policy select_click_events_by_owner on public.click_events
  for select
  using (
    exists (
      select 1
      from public.links l
      where l.id = click_events.link_id
        and l.user_id = public.current_user_uuid()
    )
  );

-- RECONSTRUCTED: 20261031160000 says it was `with check (true)`, and drops it.
create policy insert_click_events on public.click_events
  for insert
  with check (true);
