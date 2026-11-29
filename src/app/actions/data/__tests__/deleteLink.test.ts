import { describe, it, expect, vi, beforeEach } from 'vitest';
import { deleteLink } from '../deleteLink';
import { linkDeleteRateLimit } from '@/lib/rateLimit';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import { forgetLink } from '@/lib/linkCache';
import { headers } from 'next/headers';

vi.mock('@/lib/rateLimit', () => ({
  linkDeleteRateLimit: { limit: vi.fn() },
}));
vi.mock('@/lib/supabase/server', () => ({
  createSupabaseServerClient: vi.fn(),
}));
vi.mock('@/lib/linkCache', () => ({ forgetLink: vi.fn() }));
vi.mock('next/headers', () => ({ headers: vi.fn() }));

// Signed in as `user`; the delete answers with `result`, the rows RLS let
// it delete (the database tests check that RLS only lets owners).
function setup({
  user = { id: 'user-1' } as { id: string } | null,
  result = { data: [{ slug: 'abc123' }], error: null } as {
    data: { slug: string }[] | null;
    error: { message: string } | null;
  },
  allowed = true,
} = {}) {
  vi.mocked(headers).mockResolvedValue({
    get: vi.fn().mockReturnValue('192.168.1.1'),
  } as any);
  vi.mocked(linkDeleteRateLimit.limit).mockResolvedValue({
    success: allowed,
    limit: 30,
    remaining: allowed ? 29 : 0,
    reset: Date.now() + 60000,
    pending: Promise.resolve(),
  });

  const select = vi.fn().mockResolvedValue(result);
  const eq = vi.fn().mockReturnValue({ select });
  const del = vi.fn().mockReturnValue({ eq });
  vi.mocked(createSupabaseServerClient).mockResolvedValue({
    auth: {
      getUser: vi.fn().mockResolvedValue({ data: { user }, error: null }),
    },
    from: vi.fn().mockReturnValue({ delete: del }),
  } as any);
  return { del, eq, select };
}

const form = (linkId = 'link-1') => {
  const fd = new FormData();
  fd.append('linkId', linkId);
  return fd;
};

describe('deleteLink Action', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("should delete the owner's link and drop it from the proxy's cache", async () => {
    const { eq, select } = setup();

    const result = await deleteLink({ success: false }, form());

    expect(result).toEqual({ success: true });
    expect(eq).toHaveBeenCalledWith('id', 'link-1');
    expect(select).toHaveBeenCalledWith('slug');
    expect(forgetLink).toHaveBeenCalledWith('abc123');
  });

  it('should report a link it may not delete, and forget nothing', async () => {
    setup({ result: { data: [], error: null } });

    const result = await deleteLink({ success: false }, form('someone-elses'));

    expect(result).toEqual({
      success: false,
      formError: 'No link found or you lack permission.',
    });
    expect(forgetLink).not.toHaveBeenCalled();
  });

  it('should report a failed delete, and forget nothing', async () => {
    setup({ result: { data: null, error: { message: 'boom' } } });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});

    const result = await deleteLink({ success: false }, form());

    expect(result).toEqual({
      success: false,
      formError: 'Failed to delete the link.',
    });
    expect(forgetLink).not.toHaveBeenCalled();
    error.mockRestore();
  });

  it('should require a signed-in user', async () => {
    const { del } = setup({ user: null });

    const result = await deleteLink({ success: false }, form());

    expect(result.formError).toBe('You must be signed in.');
    expect(del).not.toHaveBeenCalled();
  });

  it('should refuse when the delete limit is reached', async () => {
    const { del } = setup({ allowed: false });

    const result = await deleteLink({ success: false }, form());

    expect(result.formError).toMatch(/Too many deletions/);
    expect(del).not.toHaveBeenCalled();
  });

  it('should need a link ID', async () => {
    const { del } = setup();

    const result = await deleteLink({ success: false }, new FormData());

    expect(result.formError).toBe('Missing link ID.');
    expect(del).not.toHaveBeenCalled();
  });
});
