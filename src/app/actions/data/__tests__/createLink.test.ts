import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createLink } from '../createLink';

vi.mock('@/lib/rateLimit', () => ({
  linkCreationRateLimit: {
    limit: vi.fn(),
  },
}));

vi.mock('@/lib/supabase/server', () => ({
  createSupabaseServerClient: vi.fn(),
}));

vi.mock('@/lib/supabase/admin', () => ({
  createSupabaseAdminClient: vi.fn(),
}));

vi.mock('@/lib/safeBrowsing', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/safeBrowsing')>()),
  checkUrlSafety: vi.fn(),
}));

vi.mock('next/headers', () => ({
  headers: vi.fn(),
}));

describe('createLink Action', () => {
  beforeEach(async () => {
    vi.clearAllMocks();
    const { checkUrlSafety } = await import('@/lib/safeBrowsing');
    vi.mocked(checkUrlSafety).mockResolvedValue({ verdict: 'safe' });
  });

  it('should return rate limit error when limit exceeded', async () => {
    const { linkCreationRateLimit } = await import('@/lib/rateLimit');
    const { headers } = await import('next/headers');

    vi.mocked(headers).mockResolvedValue({
      get: vi.fn().mockReturnValue('192.168.1.1'),
    } as any);

    vi.mocked(linkCreationRateLimit.limit).mockResolvedValue({
      success: false,
      limit: 10,
      remaining: 0,
      reset: Date.now() + 60000,
      pending: Promise.resolve(),
    });

    const formData = new FormData();
    formData.append('url', 'https://example.com');

    const result = await createLink({ success: false }, formData);

    expect(result.success).toBe(false);
    expect(result.formError).toBe('Too many link creation attempts. Please wait a minute before trying again.');
  });

  it('should proceed with link creation when rate limit allows', async () => {
    const { linkCreationRateLimit } = await import('@/lib/rateLimit');
    const { createSupabaseServerClient } = await import('@/lib/supabase/server');
    const { createSupabaseAdminClient } = await import('@/lib/supabase/admin');
    const { headers } = await import('next/headers');

    vi.mocked(headers).mockResolvedValue({
      get: vi.fn().mockReturnValue('192.168.1.1'),
    } as any);

    vi.mocked(linkCreationRateLimit.limit).mockResolvedValue({
      success: true,
      limit: 10,
      remaining: 9,
      reset: Date.now() + 60000,
      pending: Promise.resolve(),
    });

    const mockSupabase = {
      auth: {
        getUser: vi.fn().mockResolvedValue({
          data: { user: { id: 'user-123' } },
        }),
      },
      rpc: vi.fn().mockResolvedValue({ data: false, error: null }),
      from: vi.fn(),
    };

    vi.mocked(createSupabaseServerClient).mockResolvedValue(mockSupabase as any);

    const insert = vi.fn().mockResolvedValue({ error: null });
    const mockAdmin = { from: vi.fn().mockReturnValue({ insert }) };
    vi.mocked(createSupabaseAdminClient).mockReturnValue(mockAdmin as any);

    const formData = new FormData();
    formData.append('url', 'https://example.com');

    const result = await createLink({ success: false }, formData);

    expect(linkCreationRateLimit.limit).toHaveBeenCalledWith('192.168.1.1');
    expect(mockSupabase.rpc).toHaveBeenCalledWith('slug_exists', {
      p_slug: result.slug,
    });
    expect(result.success).toBe(true);
    expect(result.slug).toBeDefined();
    // the insert goes through the secret-key client, owned by the signed-in user
    expect(mockSupabase.from).not.toHaveBeenCalled();
    expect(mockAdmin.from).toHaveBeenCalledWith('links');
    expect(insert).toHaveBeenCalledWith({
      url: 'https://example.com',
      slug: result.slug,
      user_id: 'user-123',
      click_count: 0,
      // Google vouched for it just now
      safety_checked_at: expect.any(String),
    });
  });

  it('should reject a custom slug that is already taken', async () => {
    const { linkCreationRateLimit } = await import('@/lib/rateLimit');
    const { createSupabaseServerClient } = await import('@/lib/supabase/server');
    const { headers } = await import('next/headers');

    vi.mocked(headers).mockResolvedValue({
      get: vi.fn().mockReturnValue('192.168.1.1'),
    } as any);

    vi.mocked(linkCreationRateLimit.limit).mockResolvedValue({
      success: true,
      limit: 10,
      remaining: 9,
      reset: Date.now() + 60000,
      pending: Promise.resolve(),
    });

    const insert = vi.fn();
    const mockSupabase = {
      auth: {
        getUser: vi.fn().mockResolvedValue({ data: { user: null } }),
      },
      rpc: vi.fn().mockResolvedValue({ data: true, error: null }),
      from: vi.fn().mockReturnValue({ insert }),
    };

    vi.mocked(createSupabaseServerClient).mockResolvedValue(mockSupabase as any);
    const { createSupabaseAdminClient } = await import('@/lib/supabase/admin');

    const formData = new FormData();
    formData.append('url', 'https://example.com');
    formData.append('slug', 'taken');

    const result = await createLink({ success: false }, formData);

    expect(mockSupabase.rpc).toHaveBeenCalledWith('slug_exists', { p_slug: 'taken' });
    expect(result.success).toBe(false);
    expect(result.fieldErrors?.slug).toEqual(['This slug is already taken.']);
    expect(insert).not.toHaveBeenCalled();
    expect(createSupabaseAdminClient).not.toHaveBeenCalled();
  });

  // shared setup for the tests below: a visitor under the rate limit, a slug
  // lookup answering `rpcResult`, and an insert answering `insertResult`
  async function setUp(rpcResult: unknown, insertResult: unknown = { error: null }) {
    const { linkCreationRateLimit } = await import('@/lib/rateLimit');
    const { createSupabaseServerClient } = await import('@/lib/supabase/server');
    const { createSupabaseAdminClient } = await import('@/lib/supabase/admin');
    const { headers } = await import('next/headers');

    vi.mocked(headers).mockResolvedValue({
      get: vi.fn().mockReturnValue('192.168.1.1'),
    } as any);
    vi.mocked(linkCreationRateLimit.limit).mockResolvedValue({
      success: true,
      limit: 10,
      remaining: 9,
      reset: Date.now() + 60000,
      pending: Promise.resolve(),
    });

    const rpc = vi.fn().mockResolvedValue(rpcResult);
    vi.mocked(createSupabaseServerClient).mockResolvedValue({
      auth: { getUser: vi.fn().mockResolvedValue({ data: { user: null } }) },
      rpc,
    } as any);
    const insert = vi.fn().mockResolvedValue(insertResult);
    vi.mocked(createSupabaseAdminClient).mockReturnValue({
      from: vi.fn().mockReturnValue({ insert }),
    } as any);
    return { rpc, insert };
  }

  it('should trim spaces around a custom slug', async () => {
    const { rpc, insert } = await setUp({ data: false, error: null });

    const formData = new FormData();
    formData.append('url', 'https://example.com');
    formData.append('slug', ' my-link ');

    const result = await createLink({ success: false }, formData);

    expect(result).toEqual({ success: true, slug: 'my-link' });
    expect(rpc).toHaveBeenCalledWith('slug_exists', { p_slug: 'my-link' });
    expect(insert).toHaveBeenCalledWith(
      expect.objectContaining({ slug: 'my-link' }),
    );
  });

  it('should reject a URL with a user name in front of the host', async () => {
    const { insert } = await setUp({ data: false, error: null });

    const formData = new FormData();
    formData.append('url', 'https://google.com@evil.example/login');

    const result = await createLink({ success: false }, formData);

    expect(result.success).toBe(false);
    expect(result.fieldErrors?.url).toEqual([
      'Links with a user name or password in them are not allowed.',
    ]);
    expect(insert).not.toHaveBeenCalled();
  });

  it('should reject a link to a private network address', async () => {
    const { insert } = await setUp({ data: false, error: null });

    const formData = new FormData();
    formData.append('url', '192.168.1.1/admin'); // the protocol is added

    const result = await createLink({ success: false }, formData);

    expect(result.success).toBe(false);
    expect(result.fieldErrors?.url).toEqual([
      'Links to local or private network addresses are not allowed.',
    ]);
    expect(insert).not.toHaveBeenCalled();
  });

  it('should not create a link when the slug lookup fails', async () => {
    const { insert } = await setUp({ data: null, error: { message: 'down' } });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    const formData = new FormData();
    formData.append('url', 'https://example.com');
    formData.append('slug', 'my-link');

    const result = await createLink({ success: false }, formData);

    expect(result).toEqual({ success: false, formError: 'Failed to create link.' });
    expect(insert).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it('should say the slug is taken when someone else got it first', async () => {
    await setUp(
      { data: false, error: null },
      { error: { code: '23505', message: 'duplicate key' } },
    );

    const formData = new FormData();
    formData.append('url', 'https://example.com');
    formData.append('slug', 'my-link');

    const result = await createLink({ success: false }, formData);

    expect(result.success).toBe(false);
    expect(result.fieldErrors?.slug).toEqual(['This slug is already taken.']);
  });

  it('should reject a reserved custom slug before touching the database', async () => {
    const { linkCreationRateLimit } = await import('@/lib/rateLimit');
    const { createSupabaseServerClient } = await import('@/lib/supabase/server');
    const { createSupabaseAdminClient } = await import('@/lib/supabase/admin');
    const { headers } = await import('next/headers');

    vi.mocked(headers).mockResolvedValue({
      get: vi.fn().mockReturnValue('192.168.1.1'),
    } as any);

    vi.mocked(linkCreationRateLimit.limit).mockResolvedValue({
      success: true,
      limit: 10,
      remaining: 9,
      reset: Date.now() + 60000,
      pending: Promise.resolve(),
    });

    const formData = new FormData();
    formData.append('url', 'https://example.com');
    formData.append('slug', 'Admin');

    const result = await createLink({ success: false }, formData);

    expect(result.success).toBe(false);
    expect(result.fieldErrors?.slug).toEqual(['This slug is reserved.']);
    expect(createSupabaseServerClient).not.toHaveBeenCalled();
    expect(createSupabaseAdminClient).not.toHaveBeenCalled();
  });

  it('should reject a link to another shortener before touching the database', async () => {
    const { linkCreationRateLimit } = await import('@/lib/rateLimit');
    const { createSupabaseServerClient } = await import('@/lib/supabase/server');
    const { createSupabaseAdminClient } = await import('@/lib/supabase/admin');
    const { headers } = await import('next/headers');

    vi.mocked(headers).mockResolvedValue({
      get: vi.fn().mockReturnValue('192.168.1.1'),
    } as any);

    vi.mocked(linkCreationRateLimit.limit).mockResolvedValue({
      success: true,
      limit: 10,
      remaining: 9,
      reset: Date.now() + 60000,
      pending: Promise.resolve(),
    });

    const formData = new FormData();
    formData.append('url', 'bit.ly/abc');

    const result = await createLink({ success: false }, formData);

    expect(result.success).toBe(false);
    expect(result.fieldErrors?.url).toEqual([
      'Links to other URL shorteners are not allowed. Use the full destination link.',
    ]);
    expect(createSupabaseServerClient).not.toHaveBeenCalled();
    expect(createSupabaseAdminClient).not.toHaveBeenCalled();
  });

  it('should refuse a URL that Google Safe Browsing reports as unsafe', async () => {
    const { linkCreationRateLimit } = await import('@/lib/rateLimit');
    const { createSupabaseServerClient } = await import('@/lib/supabase/server');
    const { createSupabaseAdminClient } = await import('@/lib/supabase/admin');
    const { checkUrlSafety } = await import('@/lib/safeBrowsing');
    const { headers } = await import('next/headers');

    vi.mocked(headers).mockResolvedValue({
      get: vi.fn().mockReturnValue('192.168.1.1'),
    } as any);

    vi.mocked(linkCreationRateLimit.limit).mockResolvedValue({
      success: true,
      limit: 10,
      remaining: 9,
      reset: Date.now() + 60000,
      pending: Promise.resolve(),
    });

    const mockSupabase = {
      auth: {
        getUser: vi.fn().mockResolvedValue({ data: { user: null } }),
      },
      rpc: vi.fn().mockResolvedValue({ data: false, error: null }),
      from: vi.fn(),
    };
    vi.mocked(createSupabaseServerClient).mockResolvedValue(mockSupabase as any);

    const insert = vi.fn().mockResolvedValue({ error: null });
    vi.mocked(createSupabaseAdminClient).mockReturnValue({
      from: vi.fn().mockReturnValue({ insert }),
    } as any);
    vi.mocked(checkUrlSafety).mockResolvedValue({
      verdict: 'unsafe',
      threats: ['SOCIAL_ENGINEERING'],
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const formData = new FormData();
    formData.append('url', 'https://bad.example/login');

    const result = await createLink({ success: false }, formData);

    expect(checkUrlSafety).toHaveBeenCalledWith('https://bad.example/login');
    expect(result.success).toBe(false);
    expect(result.fieldErrors?.url).toEqual([
      'Google Safe Browsing reports this link as unsafe.',
    ]);
    expect(insert).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('should still create the link when Google cannot be reached', async () => {
    const { linkCreationRateLimit } = await import('@/lib/rateLimit');
    const { createSupabaseServerClient } = await import('@/lib/supabase/server');
    const { createSupabaseAdminClient } = await import('@/lib/supabase/admin');
    const { checkUrlSafety } = await import('@/lib/safeBrowsing');
    const { headers } = await import('next/headers');

    vi.mocked(headers).mockResolvedValue({
      get: vi.fn().mockReturnValue('192.168.1.1'),
    } as any);

    vi.mocked(linkCreationRateLimit.limit).mockResolvedValue({
      success: true,
      limit: 10,
      remaining: 9,
      reset: Date.now() + 60000,
      pending: Promise.resolve(),
    });

    const mockSupabase = {
      auth: {
        getUser: vi.fn().mockResolvedValue({ data: { user: null } }),
      },
      rpc: vi.fn().mockResolvedValue({ data: false, error: null }),
      from: vi.fn(),
    };
    vi.mocked(createSupabaseServerClient).mockResolvedValue(mockSupabase as any);

    const insert = vi.fn().mockResolvedValue({ error: null });
    vi.mocked(createSupabaseAdminClient).mockReturnValue({
      from: vi.fn().mockReturnValue({ insert }),
    } as any);
    vi.mocked(checkUrlSafety).mockResolvedValue({
      verdict: 'unknown',
      reason: 'HTTP 503',
    });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    const formData = new FormData();
    formData.append('url', 'https://example.com/page');

    const result = await createLink({ success: false }, formData);

    expect(result.success).toBe(true);
    // not checked yet: the weekly link check asks Google again
    expect(insert).toHaveBeenCalledWith(
      expect.objectContaining({ safety_checked_at: null }),
    );
    expect(error).toHaveBeenCalledWith(
      'createLink: Safe Browsing check skipped:',
      'HTTP 503',
      'https://example.com/page',
    );
    error.mockRestore();
  });

  it('should return validation error for invalid URL', async () => {
    const { linkCreationRateLimit } = await import('@/lib/rateLimit');
    const { headers } = await import('next/headers');

    vi.mocked(headers).mockResolvedValue({
      get: vi.fn().mockReturnValue('192.168.1.1'),
    } as any);

    vi.mocked(linkCreationRateLimit.limit).mockResolvedValue({
      success: true,
      limit: 10,
      remaining: 9,
      reset: Date.now() + 60000,
      pending: Promise.resolve(),
    });

    const formData = new FormData();
    formData.append('url', 'invalid url with spaces');

    const result = await createLink({ success: false }, formData);

    expect(result.success).toBe(false);
    expect(result.fieldErrors?.url).toBeDefined();
  });
});