-- Supabase grants anon and authenticated every right on new tables. On links
-- they kept TRUNCATE, REFERENCES and TRIGGER, which the app never uses:
-- browsers only read their own links and delete them (delete_own_links).
-- TRUNCATE ignores row-level security, so it would empty the table for
-- everyone; Supabase's API never sends it, but nothing should be able to.
-- 20261101120000 dropped the same rights on click_events.

revoke truncate, references, trigger on public.links from anon, authenticated;
