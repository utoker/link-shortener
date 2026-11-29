// Where short links lead, cached for the proxy in Vercel's Runtime Cache, so
// a popular link is answered without a round trip to Supabase.
//
// The Runtime Cache is per region: the proxy runs near the visitor and reads
// the copy in its own region. A copy is dropped in every region (within about
// 300 ms) when the link changes: edited (updateLink), deleted (deleteLink),
// blocked or unblocked (the weekly link check). Each copy also expires after
// TTL_SECONDS, which bounds how long a missed drop can matter. Missing links
// aren't cached, so a new link needs nothing dropped.
//
// Every call here swallows its errors (and Vercel's client only logs them):
// the database is the truth and the cache only a shortcut. Outside Vercel
// (local development, tests) @vercel/functions keeps the cache in memory.
import { getCache } from '@vercel/functions';

export type CachedLink = { url: string; blocked: boolean };

export const TTL_SECONDS = 60 * 60;

// On Vercel's Hobby plan every project on the team shares one Runtime Cache,
// keys and tags alike, so both carry this project's name.
const cache = getCache({ namespace: 'reqq' });
const tagFor = (slug: string) => `reqq:link:${slug}`;

function isCachedLink(value: unknown): value is CachedLink {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as CachedLink).url === 'string' &&
    typeof (value as CachedLink).blocked === 'boolean'
  );
}

/** The cached destination of a slug, or null (not cached, or unreadable). */
export async function getCachedLink(slug: string): Promise<CachedLink | null> {
  try {
    const value = await cache.get(slug);
    return isCachedLink(value) ? value : null;
  } catch (err) {
    console.error('link cache read failed:', err);
    return null;
  }
}

export async function cacheLink(slug: string, link: CachedLink): Promise<void> {
  try {
    await cache.set(
      slug,
      { url: link.url, blocked: link.blocked },
      { ttl: TTL_SECONDS, tags: [tagFor(slug)], name: 'short link' },
    );
  } catch (err) {
    console.error('link cache write failed:', err);
  }
}

/** Drops a slug's cached destination in every region. Call after the change is saved. */
export async function forgetLink(slug: string): Promise<void> {
  try {
    await cache.expireTag(tagFor(slug));
  } catch (err) {
    console.error('link cache invalidation failed:', slug, err);
  }
}
