-- Who can read, edit and delete links, checked against the real schema
-- (supabase/migrations) and its row-level security policies.
--
-- Run with: supabase start && supabase test db
--
-- Each request to Supabase's API runs as the role anon (no login) or
-- authenticated (a signed-in user, whose id is the "sub" claim of their
-- JWT). These tests switch to those roles and set the claims the same way.
-- The server's secret key runs as service_role, which skips RLS; the app
-- uses it only after its own checks (createLink, updateLink, record_click).
--
-- Everything happens in one transaction that is rolled back at the end.

begin;
create extension if not exists pgtap with schema extensions;
select plan(40);

-- ── Test data ─────────────────────────────────────────────────────────────
-- Alice and Bob each own a link; one link was made without an account.

insert into auth.users (id, email) values
  ('00000000-0000-4000-8000-00000000a11c', 'alice@example.com'),
  ('00000000-0000-4000-8000-000000000b0b', 'bob@example.com');

insert into public.links (id, slug, url, user_id, click_count) values
  ('10000000-0000-4000-8000-00000000a11c', 'alice-1', 'https://alice.example/',
   '00000000-0000-4000-8000-00000000a11c', 0),
  ('10000000-0000-4000-8000-000000000b0b', 'bob-1', 'https://bob.example/',
   '00000000-0000-4000-8000-000000000b0b', 0),
  ('10000000-0000-4000-8000-0000000a0000', 'anon-1', 'https://anon.example/',
   null, 0);

insert into public.click_events (link_id, referrer_host, country, device)
values ('10000000-0000-4000-8000-00000000a11c', 'news.example', 'CA', 'phone'),
       ('10000000-0000-4000-8000-000000000b0b', null, 'US', 'computer');

-- ── What the API roles may do at all ──────────────────────────────────────
-- Row-level security then narrows these to the rows each user owns. No
-- INSERT or UPDATE (only the server writes links), and no TRUNCATE, which
-- would ignore RLS.

select table_privs_are('public', 'links', 'anon', array['SELECT', 'DELETE'],
  'anon may only read and delete links (RLS leaves it nothing to delete)');
select table_privs_are('public', 'links', 'authenticated', array['SELECT', 'DELETE'],
  'signed-in users may only read and delete links');
select table_privs_are('public', 'click_events', 'anon', array['SELECT'],
  'anon may only read clicks');
select table_privs_are('public', 'click_events', 'authenticated', array['SELECT'],
  'signed-in users may only read clicks');

-- ── Anonymous visitors (the public anon key, no login) ────────────────────

set local role anon;
select set_config('request.jwt.claims', '{"role": "anon"}', true);

select is(public.current_user_uuid(), null, 'anon: current_user_uuid() is null');
select is_empty($$ select * from public.links $$,
  'anon: sees no links, not even ones made without an account');
select is_empty($$ select * from public.click_events $$,
  'anon: sees no clicks');
select throws_ok($$ insert into public.links (slug, url) values ('x1', 'https://x.example/') $$,
  '42501', null, 'anon: cannot create links directly (only createLink can)');
select throws_ok($$ update public.links set url = 'https://evil.example/' $$,
  '42501', null, 'anon: cannot edit links');
select results_eq(
  $$ with gone as (delete from public.links returning 1) select count(*)::int from gone $$,
  $$ values (0) $$,
  'anon: deletes nothing');
select results_eq(
  $$ select url, blocked from public.resolve_link('alice-1') $$,
  $$ values ('https://alice.example/'::text, false) $$,
  'anon: resolve_link gives the destination of any slug (what the proxy uses)');
select is(public.slug_exists('bob-1'), true, 'anon: slug_exists sees taken slugs');
select throws_ok($$ select public.record_click('alice-1') $$,
  '42501', null, 'anon: cannot count clicks (only the server can)');
select throws_ok($$ select public.link_stats('alice-1') $$,
  '42501', null, 'anon: cannot read link stats');

-- ── Alice, signed in, owns alice-1 ────────────────────────────────────────

reset role;
set local role authenticated;
select set_config('request.jwt.claims',
  '{"sub": "00000000-0000-4000-8000-00000000a11c", "role": "authenticated"}', true);

select is(public.current_user_uuid(), '00000000-0000-4000-8000-00000000a11c'::uuid,
  'alice: current_user_uuid() is her id');
select results_eq($$ select slug from public.links order by slug $$,
  $$ values ('alice-1'::text) $$,
  'alice: lists only her own link (what getUserLinks shows)');
select results_eq(
  $$ select slug, url from public.links where id = '10000000-0000-4000-8000-00000000a11c' $$,
  $$ values ('alice-1'::text, 'https://alice.example/'::text) $$,
  'alice: can read her link by id (updateLink''s ownership check)');
select is_empty(
  $$ select * from public.links where id = '10000000-0000-4000-8000-000000000b0b' $$,
  'alice: cannot read Bob''s link by id');
select results_eq($$ select country from public.click_events $$,
  $$ values ('CA'::text) $$,
  'alice: sees the clicks on her link only');
select is(public.link_stats('alice-1') ->> 'slug', 'alice-1',
  'alice: gets the stats of her link');
select ok(public.link_stats('bob-1') is null,
  'alice: Bob''s link stats look like a missing link');
select throws_ok(
  $$ update public.links set url = 'https://elsewhere.example/'
     where id = '10000000-0000-4000-8000-00000000a11c' $$,
  '42501', null,
  'alice: cannot edit even her own link directly (updateLink checks the new URL first)');
select throws_ok(
  $$ insert into public.links (slug, url, user_id)
     values ('alice-2', 'https://x.example/', '00000000-0000-4000-8000-00000000a11c') $$,
  '42501', null, 'alice: cannot create links directly');
select results_eq(
  $$ with gone as (delete from public.links
                   where id = '10000000-0000-4000-8000-000000000b0b' returning 1)
     select count(*)::int from gone $$,
  $$ values (0) $$,
  'alice: cannot delete Bob''s link');
select results_eq(
  $$ with gone as (delete from public.links
                   where id = '10000000-0000-4000-8000-0000000a0000' returning 1)
     select count(*)::int from gone $$,
  $$ values (0) $$,
  'alice: cannot delete a link made without an account');
select throws_ok($$ select public.record_click('bob-1') $$,
  '42501', null, 'alice: cannot count clicks');

-- ── Bob, signed in, owns bob-1 ────────────────────────────────────────────

select set_config('request.jwt.claims',
  '{"sub": "00000000-0000-4000-8000-000000000b0b", "role": "authenticated"}', true);

select results_eq($$ select slug from public.links $$,
  $$ values ('bob-1'::text) $$, 'bob: lists only his own link');
select results_eq(
  $$ with gone as (delete from public.links
                   where id = '10000000-0000-4000-8000-00000000a11c' returning 1)
     select count(*)::int from gone $$,
  $$ values (0) $$,
  'bob: cannot delete Alice''s link');

-- ── Alice deletes her link, the way deleteLink does ───────────────────────

select set_config('request.jwt.claims',
  '{"sub": "00000000-0000-4000-8000-00000000a11c", "role": "authenticated"}', true);

select results_eq(
  $$ delete from public.links where id = '10000000-0000-4000-8000-00000000a11c'
     returning slug $$,
  $$ values ('alice-1'::text) $$,
  'alice: deletes her own link and gets its slug back');

reset role;
select set_config('request.jwt.claims', '{}', true);

select is_empty($$ select * from public.links where slug = 'alice-1' $$,
  'the deleted link is gone');
select is_empty(
  $$ select * from public.click_events
     where link_id = '10000000-0000-4000-8000-00000000a11c' $$,
  'its clicks went with it');
select results_eq($$ select slug from public.links order by slug $$,
  $$ values ('anon-1'::text), ('bob-1'::text) $$,
  'every other link is still there');

-- ── The server (secret key = service_role) ────────────────────────────────

set local role service_role;

-- updateLink's write: it only matches when the signed-in user owns the link
select results_eq(
  $$ with changed as (
       update public.links set url = 'https://bob.example/new'
       where id = '10000000-0000-4000-8000-000000000b0b'
         and user_id = '00000000-0000-4000-8000-00000000a11c'
       returning 1)
     select count(*)::int from changed $$,
  $$ values (0) $$,
  'server: an edit on behalf of someone who doesn''t own the link changes nothing');
select results_eq(
  $$ with changed as (
       update public.links set url = 'https://bob.example/new'
       where id = '10000000-0000-4000-8000-000000000b0b'
         and user_id = '00000000-0000-4000-8000-000000000b0b'
       returning 1)
     select count(*)::int from changed $$,
  $$ values (1) $$,
  'server: an edit on behalf of the owner goes through');
select lives_ok(
  $$ insert into public.links (slug, url, user_id)
     values ('bob-2', 'https://bob.example/2', '00000000-0000-4000-8000-000000000b0b') $$,
  'server: creates links (createLink)');
select lives_ok($$ select public.record_click('bob-1', 'news.example', 'GB', 'tablet') $$,
  'server: counts a click on an owned link');
select lives_ok($$ select public.record_click('anon-1') $$,
  'server: counts a click on a link without an account');
select throws_ok($$ select public.record_click('no-such-slug') $$,
  'P0001', 'slug no-such-slug not found', 'server: record_click refuses unknown slugs');

reset role;

select results_eq(
  $$ select slug, click_count from public.links
     where slug in ('anon-1', 'bob-1') order by slug $$,
  $$ values ('anon-1'::text, 1), ('bob-1'::text, 1) $$,
  'record_click added one to each count');
select results_eq(
  $$ select l.slug, count(*)::int from public.click_events e
     join public.links l on l.id = e.link_id
     group by l.slug order by l.slug $$,
  $$ values ('bob-1'::text, 2) $$,
  'details are kept only for links with an owner (who has a stats page)');

select * from finish();
rollback;
