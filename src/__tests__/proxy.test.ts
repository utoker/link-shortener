import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest, type NextFetchEvent } from 'next/server';
import { unstable_doesMiddlewareMatch } from 'next/experimental/testing/server';
import { config, proxy } from '../proxy';
import { createSupabaseAdminClient } from '../lib/supabase/admin';
import { APP_ROUTES } from '../lib/appRoutes';
import { cacheLink, getCachedLink } from '../lib/linkCache';

vi.mock('../lib/rateLimit', () => ({
  redirectRateLimit: {
    limit: vi.fn(),
  },
}));

vi.mock('../lib/supabase/public', () => ({
  createSupabasePublicClient: vi.fn(),
}));

vi.mock('../lib/supabase/admin', () => ({
  createSupabaseAdminClient: vi.fn(),
}));

// nothing cached unless a test says so
vi.mock('../lib/linkCache', () => ({
  getCachedLink: vi.fn().mockResolvedValue(null),
  cacheLink: vi.fn().mockResolvedValue(undefined),
}));

// Stand-in for the event whose waitUntil keeps the click count running.
const fakeEvent = () => ({ waitUntil: vi.fn() }) as unknown as NextFetchEvent;

// Waits for the work the proxy left running after its response.
const settle = (event: NextFetchEvent) =>
  Promise.all(vi.mocked(event.waitUntil).mock.calls.map(([work]) => work));

const IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';

const TEST_URL = 'http://localhost:3000/test-slug';

// A click on that URL from a phone browser, unless headers say otherwise.
const click = (headers: Record<string, string> = {}, method = 'GET') =>
  new NextRequest(TEST_URL, {
    method,
    headers: { 'user-agent': IPHONE, ...headers },
  });

// The rate limit lets the request through, the slug leads to example.com
// (blocked or not) and record_click answers with recordError.
async function mockRedirect(
  recordError: { message: string } | null = null,
  blocked = false,
) {
  const { redirectRateLimit } = await import('../lib/rateLimit');
  const { createSupabasePublicClient } = await import(
    '../lib/supabase/public'
  );

  vi.mocked(redirectRateLimit.limit).mockResolvedValue({
    success: true,
    limit: 100,
    remaining: 50,
    reset: Date.now() + 60000,
    pending: Promise.resolve(),
  });

  const resolved = {
    data: [{ url: 'https://example.com', blocked }],
    error: null,
  };
  const recorded = { data: null, error: recordError };
  const rpc = vi.fn().mockResolvedValue(resolved);
  const adminRpc = vi.fn().mockResolvedValue(recorded);

  vi.mocked(createSupabasePublicClient).mockReturnValue({ rpc } as any);
  vi.mocked(createSupabaseAdminClient).mockReturnValue({
    rpc: adminRpc,
  } as any);

  return { rpc, adminRpc };
}

describe('Proxy Rate Limiting', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getCachedLink).mockResolvedValue(null);
  });

  it('should allow requests when rate limit is not exceeded', async () => {
    const { rpc, adminRpc } = await mockRedirect();

    const request = click({
      referer: 'https://www.linkedin.com/feed/',
      'x-vercel-ip-country': 'TR',
    });
    const event = fakeEvent();
    const response = await proxy(request, event);

    expect(rpc).toHaveBeenCalledWith('resolve_link', { p_slug: 'test-slug' });
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('https://example.com/');

    // the click is recorded after the redirect, kept alive by waitUntil
    expect(event.waitUntil).toHaveBeenCalled();
    await settle(event);
    expect(adminRpc).toHaveBeenCalledWith('record_click', {
      p_slug: 'test-slug',
      p_referrer_host: 'linkedin.com',
      p_country: 'TR',
      p_device: 'phone',
    });
  });

  it('should record a QR code scan with the QR source', async () => {
    const { adminRpc } = await mockRedirect();

    const event = fakeEvent();
    const response = await proxy(
      new NextRequest(`${TEST_URL}?qr`, { headers: { 'user-agent': IPHONE } }),
      event,
    );
    await settle(event);

    expect(response.headers.get('location')).toBe('https://example.com/');
    expect(adminRpc).toHaveBeenCalledWith('record_click', {
      p_slug: 'test-slug',
      p_referrer_host: 'qr',
      p_country: undefined,
      p_device: 'phone',
    });
  });

  it('should leave unknown click details out of the record', async () => {
    const { adminRpc } = await mockRedirect();

    const event = fakeEvent();
    await proxy(click(), event);
    await settle(event);

    expect(adminRpc).toHaveBeenCalledWith('record_click', {
      p_slug: 'test-slug',
      p_referrer_host: undefined,
      p_country: undefined,
      p_device: 'phone',
    });
  });

  it.each([
    ['a link-preview bot', click({ 'user-agent': 'facebookexternalhit/1.1' })],
    ['a request without a user-agent', new NextRequest(TEST_URL)],
    ['a HEAD request', click({}, 'HEAD')],
  ])('should redirect %s without counting it', async (_name, request) => {
    await mockRedirect();

    const event = fakeEvent();
    const response = await proxy(request, event);

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('https://example.com/');
    await settle(event);
    expect(createSupabaseAdminClient).not.toHaveBeenCalled();
  });

  it('should log a failed click count without affecting the redirect', async () => {
    await mockRedirect({ message: 'boom' });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    const event = fakeEvent();
    const response = await proxy(click(), event);
    await settle(event);

    expect(response.status).toBe(302);
    expect(error).toHaveBeenCalledWith('record_click failed:', {
      message: 'boom',
    });
    error.mockRestore();
  });

  it('should show the warning page instead of redirecting a blocked link', async () => {
    await mockRedirect(null, true);

    const event = fakeEvent();
    const response = await proxy(click(), event);

    expect(response.status).not.toBe(302);
    expect(response.headers.get('location')).toBeNull();
    expect(response.headers.get('x-middleware-rewrite')).toBe(
      'http://localhost:3000/blocked',
    );
    // not a click: nobody went to the destination
    await settle(event);
    expect(createSupabaseAdminClient).not.toHaveBeenCalled();
  });

  it('should rewrite to 404 when the slug does not exist', async () => {
    const { redirectRateLimit } = await import('../lib/rateLimit');
    const { createSupabasePublicClient } = await import('../lib/supabase/public');

    vi.mocked(redirectRateLimit.limit).mockResolvedValue({
      success: true,
      limit: 100,
      remaining: 50,
      reset: Date.now() + 60000,
      pending: Promise.resolve(),
    });

    const rpc = vi.fn().mockResolvedValue({ data: [], error: null });

    vi.mocked(createSupabasePublicClient).mockReturnValue({ rpc } as any);

    const request = new NextRequest('http://localhost:3000/missing-slug', {
      headers: { 'user-agent': IPHONE },
    });
    const event = fakeEvent();
    const response = await proxy(request, event);

    expect(response.headers.get('x-middleware-rewrite')).toBe('http://localhost:3000/404');
    expect(event.waitUntil).not.toHaveBeenCalled();
    expect(createSupabaseAdminClient).not.toHaveBeenCalled();
  });

  it('should ask to try again when the lookup fails', async () => {
    const { rpc } = await mockRedirect();
    rpc.mockResolvedValue({ data: null, error: { message: 'timeout' } });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const event = fakeEvent();

    const response = await proxy(click(), event);

    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('30');
    expect(await response.text()).toMatch(/try again/);
    expect(event.waitUntil).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it('should redirect from the cache without asking Supabase', async () => {
    const { rpc, adminRpc } = await mockRedirect();
    vi.mocked(getCachedLink).mockResolvedValue({
      url: 'https://cached.example/',
      blocked: false,
    });

    const event = fakeEvent();
    const response = await proxy(click(), event);
    await settle(event);

    expect(getCachedLink).toHaveBeenCalledWith('test-slug');
    expect(rpc).not.toHaveBeenCalled();
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('https://cached.example/');
    // still a click
    expect(adminRpc).toHaveBeenCalledWith(
      'record_click',
      expect.objectContaining({ p_slug: 'test-slug' }),
    );
    expect(cacheLink).not.toHaveBeenCalled();
  });

  it('should cache a link it had to look up, after responding', async () => {
    await mockRedirect();

    const event = fakeEvent();
    await proxy(click(), event);

    expect(cacheLink).toHaveBeenCalledWith('test-slug', {
      url: 'https://example.com',
      blocked: false,
    });
    expect(event.waitUntil).toHaveBeenCalledWith(
      vi.mocked(cacheLink).mock.results[0].value,
    );
  });

  it('should not cache a slug that does not exist', async () => {
    const { rpc } = await mockRedirect();
    rpc.mockResolvedValue({ data: [], error: null });

    const event = fakeEvent();
    const response = await proxy(click(), event);

    expect(response.headers.get('x-middleware-rewrite')).toBe(
      'http://localhost:3000/404',
    );
    expect(cacheLink).not.toHaveBeenCalled();
  });

  it('should show the warning page for a blocked link from the cache', async () => {
    const { rpc } = await mockRedirect();
    vi.mocked(getCachedLink).mockResolvedValue({
      url: 'https://bad.example/',
      blocked: true,
    });

    const event = fakeEvent();
    const response = await proxy(click(), event);
    await settle(event);

    expect(rpc).not.toHaveBeenCalled();
    expect(response.headers.get('x-middleware-rewrite')).toBe(
      'http://localhost:3000/blocked',
    );
    expect(createSupabaseAdminClient).not.toHaveBeenCalled();
  });

  it('should refuse a request over the limit even when the link is cached', async () => {
    const { redirectRateLimit } = await import('../lib/rateLimit');
    vi.mocked(redirectRateLimit.limit).mockResolvedValue({
      success: false,
      limit: 100,
      remaining: 0,
      reset: Date.now() + 30000,
      pending: Promise.resolve(),
    });
    vi.mocked(getCachedLink).mockResolvedValue({
      url: 'https://cached.example/',
      blocked: false,
    });

    const event = fakeEvent();
    const response = await proxy(click(), event);
    await settle(event);

    expect(response.status).toBe(429);
    expect(response.headers.get('location')).toBeNull();
    expect(createSupabaseAdminClient).not.toHaveBeenCalled();
  });

  it('should look the link up while the rate limit is still being checked', async () => {
    const { rpc } = await mockRedirect();
    const { redirectRateLimit } = await import('../lib/rateLimit');
    let allow!: () => void;
    vi.mocked(redirectRateLimit.limit).mockReturnValue(
      new Promise((resolve) => {
        allow = () =>
          resolve({
            success: true,
            limit: 100,
            remaining: 99,
            reset: Date.now() + 60000,
            pending: Promise.resolve(),
          });
      }),
    );

    const answer = proxy(click(), fakeEvent());
    await vi.waitFor(() => expect(rpc).toHaveBeenCalled());

    allow();
    expect((await answer).status).toBe(302);
  });

  it('should ask to try again when the lookup throws', async () => {
    const { rpc } = await mockRedirect();
    rpc.mockRejectedValue(new TypeError('fetch failed'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    const response = await proxy(click(), fakeEvent());

    expect(response.status).toBe(503);
    expect(error).toHaveBeenCalledWith(
      'slug lookup failed:',
      expect.any(TypeError),
    );
    error.mockRestore();
  });

  it('should say how long each step took in Server-Timing', async () => {
    await mockRedirect();
    vi.stubEnv('VERCEL_REGION', 'iad1');

    const response = await proxy(click(), fakeEvent());
    const timing = response.headers.get('server-timing') ?? '';

    for (const step of ['rl', 'cache', 'db', 'total']) {
      expect(timing).toMatch(new RegExp(`(^|, )${step};dur=\\d+\\.\\d(,|$)`));
    }
    expect(timing).toMatch(/region;desc=iad1$/);
    vi.unstubAllEnvs();
  });

  it('should return 429 when rate limit is exceeded', async () => {
    const { redirectRateLimit } = await import('../lib/rateLimit');

    vi.mocked(redirectRateLimit.limit).mockResolvedValue({
      success: false,
      limit: 100,
      remaining: 0,
      reset: Date.now() + 30000,
      pending: Promise.resolve(),
    });

    const request = new NextRequest('http://localhost:3000/test-slug');
    const response = await proxy(request, fakeEvent());

    expect(response.status).toBe(429);
    expect(response.headers.get('Retry-After')).toBeDefined();
    expect(response.headers.get('X-RateLimit-Remaining')).toBe('0');
  });

  it('should skip rate limiting for protected routes', async () => {
    const request = new NextRequest('http://localhost:3000/protected/about');
    const response = await proxy(request, fakeEvent());

    expect(response.status).toBe(200);
  });

  it('should skip rate limiting for auth routes', async () => {
    const request = new NextRequest('http://localhost:3000/auth/callback');
    const response = await proxy(request, fakeEvent());

    expect(response.status).toBe(200);
  });

  // APP_ROUTES itself is checked against src/app in appRoutes.test.ts
  it.each([...APP_ROUTES].map((route) => `/${route}`))(
    'should let the %s page through without a slug lookup',
    async (path) => {
      const { redirectRateLimit } = await import('../lib/rateLimit');
      const { createSupabasePublicClient } = await import('../lib/supabase/public');

      const response = await proxy(
        new NextRequest(`http://localhost:3000${path}`),
        fakeEvent(),
      );

      expect(response.status).toBe(200);
      expect(response.headers.get('x-middleware-next')).toBe('1');
      expect(redirectRateLimit.limit).not.toHaveBeenCalled();
      expect(createSupabasePublicClient).not.toHaveBeenCalled();
    },
  );

  it('should skip rate limiting for home page', async () => {
    const request = new NextRequest('http://localhost:3000/');
    const response = await proxy(request, fakeEvent());

    expect(response.status).toBe(200);
  });
});
describe('Proxy matcher', () => {
  it.each(['/abc123', '/My-link_1'])('should run for slug path %s', (url) => {
    expect(unstable_doesMiddlewareMatch({ config, url })).toBe(true);
  });

  it.each([
    '/',
    '/manifest.webmanifest',
    '/favicon.ico',
    '/robots.txt',
    '/sitemap.xml',
    '/apple-icon.png',
    '/Images/logo.svg',
    '/_next/static/chunks/main.js',
    '/protected/about',
    '/auth/callback',
  ])('should skip %s', (url) => {
    expect(unstable_doesMiddlewareMatch({ config, url })).toBe(false);
  });
});
