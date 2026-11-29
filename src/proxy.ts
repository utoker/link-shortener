// Resolves reqq.cc/<slug> and redirects, before any page is involved.
// (Next 16 calls this file "proxy"; it was "middleware" before, and it now
// runs on the Node.js runtime instead of the Edge runtime.) Each answer
// carries a Server-Timing header with how long the rate limit (rl), the
// cache and the database (db) took.
import {
  NextResponse,
  type NextFetchEvent,
  type NextRequest,
} from 'next/server';
import { createSupabasePublicClient } from './lib/supabase/public';
import { createSupabaseAdminClient } from './lib/supabase/admin';
import { redirectRateLimit } from './lib/rateLimit';
import { getClientIP } from './lib/clientIp';
import { clickDetails, isCountedClick } from './lib/clickDetails';
import { APP_ROUTES } from './lib/appRoutes';
import { cacheLink, getCachedLink, type CachedLink } from './lib/linkCache';
import { ServerTiming } from './lib/serverTiming';

// Run only for single-segment paths without a dot, i.e. /slug. Slugs are
// [A-Za-z0-9_-], so this skips "/", files like /manifest.webmanifest and nested routes.
// (Next also matches an optional ".json" suffix, so avoid *.json public files.)
export const config = {
  matcher: '/:slug([^/.]+)',
};

export async function proxy(req: NextRequest, event: NextFetchEvent) {
  const slug = req.nextUrl.pathname.slice(1); // "/yxzh5x" → "yxzh5x"

  // If no slug is present, we assume it's the home page
  if (!slug) return NextResponse.next(); // home page → normal routing

  // The site's own pages share the /slug shape (they are reserved slugs, so
  // no short link can take them): no rate limit, no lookup. Nested paths like
  // /auth/callback never match the matcher, but are skipped here too.
  if (APP_ROUTES.includes(slug.split('/')[0])) return NextResponse.next();

  // 1️⃣  The rate limit (Upstash) and the lookup (cache, then Supabase) run at
  //     the same time, so a redirect waits for the slower of the two rather
  //     than both. A request over the limit still costs a lookup, but it gets
  //     a 429, not the link.
  const timing = new ServerTiming();
  const [limit, lookup] = await Promise.all([
    timing.measure('rl', redirectRateLimit.limit(getClientIP(req.headers))),
    lookUp(slug, event, timing),
  ]);
  const respond = (response: NextResponse) => {
    response.headers.set('Server-Timing', timing.header());
    return response;
  };

  if (!limit.success) {
    const response = new NextResponse('Too many requests', { status: 429 });
    response.headers.set(
      'Retry-After',
      Math.round((limit.reset - Date.now()) / 1000).toString(),
    );
    response.headers.set('X-RateLimit-Remaining', limit.remaining.toString());
    return respond(response);
  }

  // The link may well exist, so don't say "not found": ask to come back.
  if ('error' in lookup) {
    console.error('slug lookup failed:', lookup.error);
    return respond(
      new NextResponse('Something went wrong. Please try again in a moment.', {
        status: 503,
        headers: { 'Retry-After': '30' },
      }),
    );
  }
  const { link } = lookup;
  if (!link) return respond(NextResponse.rewrite(new URL('/404', req.url)));

  // Google Safe Browsing flagged the destination (weekly link check): show a
  // warning instead of redirecting, and don't count it as a click.
  if (link.blocked) {
    return respond(NextResponse.rewrite(new URL('/blocked', req.url)));
  }

  // 2️⃣  Click counter (people only, not preview bots): doesn’t block the
  //     redirect, and waitUntil keeps the function running until it’s stored.
  //     record_click only accepts the server’s secret key.
  if (isCountedClick(req)) {
    event.waitUntil(
      (async () => {
        const { referrerHost, country, device } = clickDetails(req);
        const admin = createSupabaseAdminClient();
        // unknown values are left out, so the database stores null
        const { error } = await admin.rpc('record_click', {
          p_slug: slug,
          p_referrer_host: referrerHost ?? undefined,
          p_country: country ?? undefined,
          p_device: device,
        });

        if (error) console.error('record_click failed:', error);
      })(),
    );
  }

  // 3️⃣  Lean 302 redirect (0-byte body)
  return respond(NextResponse.redirect(link.url, { status: 302 }));
}

type Lookup = { link: CachedLink | null } | { error: unknown };

/**
 * Where a slug leads: from this region's cache, or else from Supabase, which
 * is then cached once the response is on its way. Never throws.
 */
async function lookUp(
  slug: string,
  event: NextFetchEvent,
  timing: ServerTiming,
): Promise<Lookup> {
  const cached = await timing.measure('cache', getCachedLink(slug));
  if (cached) return { link: cached };

  // resolve_link is an RPC because links rows are owner-only under RLS.
  // Anyone may call it, so the client leaves the visitor's login alone.
  try {
    const { data, error } = await timing.measure(
      'db',
      createSupabasePublicClient().rpc('resolve_link', { p_slug: slug }),
    );
    if (error) return { error };
    const row = data?.[0];
    if (!row) return { link: null }; // not cached: it may be created later

    const link = { url: row.url, blocked: Boolean(row.blocked) };
    event.waitUntil(cacheLink(slug, link));
    return { link };
  } catch (error) {
    return { error };
  }
}
