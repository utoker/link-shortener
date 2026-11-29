'use server';

// -----------------------------------------------------------------------------
// Server-action: delete a link by its ID for the currently logged-in user
// -----------------------------------------------------------------------------

import { headers } from 'next/headers';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import { ActionResult } from '@/lib/types/actions';
import { linkDeleteRateLimit } from '@/lib/rateLimit';
import { getClientIP } from '@/lib/clientIp';
import { forgetLink } from '@/lib/linkCache';

// -----------------------------------------------------------------------------
// Result type — no per-field errors for this simple action
// -----------------------------------------------------------------------------
export type DeleteLinkResult = ActionResult;

/**
 * Delete a link owned by the authenticated user.
 */
export async function deleteLink(
  _prev: DeleteLinkResult,
  formData: FormData,
): Promise<DeleteLinkResult> {
  const { success } = await linkDeleteRateLimit.limit(
    getClientIP(await headers()),
  );
  if (!success) {
    return {
      success: false,
      formError: 'Too many deletions. Please wait a minute before trying again.',
    };
  }

  const linkId = formData.get('linkId')?.toString() ?? '';

  if (!linkId) {
    return {
      success: false,
      formError: 'Missing link ID.',
    };
  }

  try {
    const supabase = await createSupabaseServerClient();

    const {
      data: { user },
      error: authErr,
    } = await supabase.auth.getUser();

    if (!user || authErr) {
      return { success: false, formError: 'You must be signed in.' };
    }

    // RLS lets owners delete only their own links (the delete_own_links
    // policy). The deleted rows come back so their slugs can be dropped from
    // the cache.
    const { data: deleted, error } = await supabase
      .from('links')
      .delete()
      .eq('id', linkId)
      .select('slug');

    if (error) {
      console.error('deleteLink error:', error);
      return { success: false, formError: 'Failed to delete the link.' };
    }

    if (!deleted || deleted.length === 0) {
      return {
        success: false,
        formError: 'No link found or you lack permission.',
      };
    }

    // Otherwise the proxy could keep redirecting from its cache for a while.
    await Promise.all(deleted.map(({ slug }) => forgetLink(slug)));

    return { success: true };
  } catch (err) {
    console.error('deleteLink unexpected error:', err);
    return {
      success: false,
      formError: 'Unexpected server error. Please try again.',
    };
  }
}
