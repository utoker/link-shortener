import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// These tests run the real rateLimit.ts, @upstash/ratelimit and
// @upstash/redis. Only the network is faked: fetch answers like Upstash's
// REST API would, from counts kept in memory.

type Command = (string | number)[];

/**
 * Upstash's REST API, in memory. It answers the sliding-window script that
 * @upstash/ratelimit sends (EVALSHA) the way that script does in Redis:
 * requests in this window plus a share of the last one, refused at the limit.
 */
function fakeUpstash() {
  const counts = new Map<string, number>();
  const answer = (command: Command): unknown => {
    if (String(command[0]).toLowerCase() !== 'evalsha') return 'OK';
    const keyCount = Number(command[2]);
    const [currentKey, previousKey] = command
      .slice(3, 3 + keyCount)
      .map(String);
    const [tokens, now, window, incrementBy] = command
      .slice(3 + keyCount)
      .map(Number);

    const current = counts.get(currentKey) ?? 0;
    const previous = Math.floor(
      (1 - (now % window) / window) * (counts.get(previousKey) ?? 0),
    );
    if (incrementBy > 0 && current + previous >= tokens) return [-1, tokens];
    counts.set(currentKey, current + incrementBy);
    return [tokens - (current + incrementBy + previous), tokens];
  };

  return vi.fn(async (url: string | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    // analytics batches its writes through /pipeline
    const result = String(url).endsWith('/pipeline')
      ? (body as Command[]).map((command) => ({ result: answer(command) }))
      : { result: answer(body as Command) };
    return Response.json(result);
  });
}

// a fresh module each time, so no counts or cached blocks carry over
const load = async () => {
  vi.resetModules();
  return import('../rateLimit');
};

const IP = '203.0.113.7';

describe('rate limits', () => {
  beforeEach(() => {
    vi.stubGlobal('fetch', fakeUpstash());
    // all in one window, so a minute boundary can't reset the counts mid-test
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-30T12:00:30Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('should refuse the 11th new link in a minute from one address', async () => {
    const { linkCreationRateLimit } = await load();

    for (let i = 0; i < 10; i++) {
      expect((await linkCreationRateLimit.limit(IP)).success).toBe(true);
    }
    const eleventh = await linkCreationRateLimit.limit(IP);
    expect(eleventh.success).toBe(false);
    expect(eleventh.remaining).toBe(0);

    // someone else is unaffected
    expect((await linkCreationRateLimit.limit('198.51.100.1')).success).toBe(
      true,
    );

    // and two minutes on, the window has moved past all ten
    vi.setSystemTime(new Date('2026-11-30T12:02:30Z'));
    expect((await linkCreationRateLimit.limit(IP)).success).toBe(true);
  });

  it('should count each kind of request separately', async () => {
    // They once shared one counter per address, so opening 10 short links
    // in a minute blocked creating a link, and 5 blocked signing in.
    const { redirectRateLimit, linkCreationRateLimit, authRateLimit } =
      await load();

    for (let i = 0; i < 10; i++) await redirectRateLimit.limit(IP);

    expect((await linkCreationRateLimit.limit(IP)).success).toBe(true);
    for (let i = 0; i < 5; i++) {
      expect((await authRateLimit.limit(IP)).success).toBe(true);
    }
    expect((await authRateLimit.limit(IP)).success).toBe(false);
    // the redirect limit still has room for 90 more (100 a minute)
    for (let i = 0; i < 90; i++) {
      expect((await redirectRateLimit.limit(IP)).success).toBe(true);
    }
    expect((await redirectRateLimit.limit(IP)).success).toBe(false);
  });

  it("should give a redirect one second, other checks five, when Upstash doesn't answer", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'fetch',
      vi.fn(() => new Promise<Response>(() => {})),
    );
    const { redirectRateLimit, linkCreationRateLimit } = await load();

    const done: string[] = [];
    const redirect = redirectRateLimit.limit(IP).then((result) => {
      done.push('redirect');
      return result;
    });
    const create = linkCreationRateLimit.limit(IP).then((result) => {
      done.push('create');
      return result;
    });

    await vi.advanceTimersByTimeAsync(999);
    expect(done).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toEqual(['redirect']);
    // let through: a visitor is waiting for their redirect
    expect(await redirect).toMatchObject({ success: true, reason: 'timeout' });

    await vi.advanceTimersByTimeAsync(4000);
    expect(done).toEqual(['redirect', 'create']);
    expect(await create).toMatchObject({ success: true, reason: 'timeout' });
  });

  it('should let requests through when Upstash fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json(
          { error: 'ERR max requests limit exceeded' },
          { status: 400 },
        ),
      ),
    );
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { redirectRateLimit } = await load();

    const result = await redirectRateLimit.limit(IP);

    expect(result.success).toBe(true);
    expect(error).toHaveBeenCalledWith(
      'rate limit redirect failed, letting it through:',
      expect.objectContaining({
        message: expect.stringContaining('max requests limit exceeded'),
      }),
    );
    error.mockRestore();
  });
});
