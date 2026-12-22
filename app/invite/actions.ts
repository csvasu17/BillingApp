'use server';

import { redirect } from 'next/navigation';
import { AppError } from '@/lib/errors';
import { acceptInvitation } from '@/lib/team';
import { createSupabaseServerClient } from '@/lib/supabase/server';

export interface JoinState {
  error?: string;
}

/** Join a business: from the invitation link (token) or from a list of invitations (invitationId). */
export async function joinAction(_prev: JoinState, form: FormData): Promise<JoinState> {
  const supabase = createSupabaseServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { error: 'Your session has expired. Please sign in again.' };

  const token = form.get('token');
  const invitationId = form.get('invitationId');
  let orgId: string;
  try {
    const result = await acceptInvitation(
      { supabase, userId: user.id },
      typeof token === 'string' && token ? { token } : { invitationId: typeof invitationId === 'string' ? invitationId : '' },
    );
    if (!result.joined) return { error: result.message };
    orgId = result.orgId;
  } catch (err) {
    if (err instanceof AppError) return { error: err.message };
    console.error('invite: accept failed', err);
    return { error: 'Something went wrong. Please try again.' };
  }
  redirect(`/dashboard?org=${orgId}&joined=1`);
}
