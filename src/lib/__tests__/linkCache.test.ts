import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// How Vercel hands a function its Runtime Cache: a request context on this
// global symbol. Without one, @vercel/functions keeps the cache in memory.
const CONTEXT = Symbol.for('@vercel/request-context');
type Global = Record<symbol, unknown>;

const load = async () => {
  vi.resetModules(); // a fresh in-memory cache each time
  return import('../linkCache');
};

describe('link cache', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {}); // "Runtime Cache unavailable"
  });

  afterEach(() => {
    delete (globalThis as Global)[CONTEXT];
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('should hand back a cached link', async () => {
    const { cacheLink, getCachedLink } = await load();

    expect(await getCachedLink('abc123')).toBeNull();
    await cacheLink('abc123', { url: 'https://example.com/', blocked: false });

    expect(await getCachedLink('abc123')).toEqual({
      url: 'https://example.com/',
      blocked: false,
    });
    expect(await getCachedLink('ABC123')).toBeNull(); // slugs are case-sensitive
  });

  it('should drop only the forgotten link', async () => {
    const { cacheLink, forgetLink, getCachedLink } = await load();
    await cacheLink('abc123', { url: 'https://example.com/', blocked: false });
    await cacheLink('other', { url: 'https://example.org/', blocked: true });

    await forgetLink('abc123');

    expect(await getCachedLink('abc123')).toBeNull();
    expect(await getCachedLink('other')).toEqual({
      url: 'https://example.org/',
      blocked: true,
    });
  });

  it('should let a cached link expire after an hour', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-30T12:00:00Z'));
    const { cacheLink, getCachedLink, TTL_SECONDS } = await load();
    expect(TTL_SECONDS).toBe(3600);
    await cacheLink('abc123', { url: 'https://example.com/', blocked: false });

    vi.setSystemTime(new Date('2026-11-30T12:59:59Z'));
    expect(await getCachedLink('abc123')).not.toBeNull();
    vi.setSystemTime(new Date('2026-11-30T13:00:01Z'));
    expect(await getCachedLink('abc123')).toBeNull();
  });

  it('should name its keys and tags after this project (Hobby teams share one cache)', async () => {
    const runtimeCache = {
      get: vi.fn().mockResolvedValue(null),
      set: vi.fn().mockResolvedValue(undefined),
      delete: vi.fn(),
      expireTag: vi.fn().mockResolvedValue(undefined),
    };
    (globalThis as Global)[CONTEXT] = { get: () => ({ cache: runtimeCache }) };
    const { cacheLink, forgetLink } = await load();

    await cacheLink('abc123', { url: 'https://example.com/', blocked: false });
    await forgetLink('abc123');

    const [key, , options] = runtimeCache.set.mock.calls[0];
    expect(key).toMatch(/^reqq\$/);
    expect(options).toMatchObject({ ttl: 3600, tags: ['reqq:link:abc123'] });
    expect(runtimeCache.expireTag).toHaveBeenCalledWith('reqq:link:abc123');
  });

  it('should treat anything but a link as not cached', async () => {
    const runtimeCache = {
      get: vi.fn().mockResolvedValue({ url: 42 }),
      set: vi.fn(),
      delete: vi.fn(),
      expireTag: vi.fn(),
    };
    (globalThis as Global)[CONTEXT] = { get: () => ({ cache: runtimeCache }) };
    const { getCachedLink } = await load();

    expect(await getCachedLink('abc123')).toBeNull();
  });

  it('should log cache failures instead of throwing', async () => {
    const down = () => Promise.reject(new Error('cache down'));
    (globalThis as Global)[CONTEXT] = {
      get: () => ({
        cache: { get: down, set: down, delete: down, expireTag: down },
      }),
    };
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { cacheLink, forgetLink, getCachedLink } = await load();

    expect(await getCachedLink('abc123')).toBeNull();
    await expect(
      cacheLink('abc123', { url: 'https://example.com/', blocked: false }),
    ).resolves.toBeUndefined();
    await expect(forgetLink('abc123')).resolves.toBeUndefined();

    expect(error).toHaveBeenCalledWith(
      'link cache invalidation failed:',
      'abc123',
      expect.any(Error),
    );
    expect(error).toHaveBeenCalledTimes(3);
  });
});
