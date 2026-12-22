'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { AppError } from '@/lib/errors';
import { connectRazorpay, connectWhatsApp, saveProfile, switchToSharedNumber, type ActionResult, type Session } from '@/lib/settings';
import { changeRole, inviteMember, removeMember, revokeInvitation, type InviteResult } from '@/lib/team';
import { createSupabaseServerClient } from '@/lib/supabase/server';

// Server actions for /settings. Next checks the Origin header on every action
// call, so a cross-site form can't trigger these with the user's cookie.

export async function saveProfileAction(_prev: ActionResult | null, form: FormData) {
  return run(saveProfile, form);
}

export async function connectRazorpayAction(_prev: ActionResult | null, form: FormData) {
  return run(connectRazorpay, form);
}

export async function connectWhatsAppAction(_prev: ActionResult | null, form: FormData) {
  return run(connectWhatsApp, form);
}

export async function switchToSharedNumberAction(_prev: ActionResult | null, form: FormData) {
  return run(switchToSharedNumber, form);
}

export async function inviteMemberAction(_prev: InviteResult | null, form: FormData): Promise<InviteResult> {
  return run(inviteMember, form);
}

/** One action for the team list's buttons: op = role | remove | revoke. */
export async function teamChangeAction(_prev: ActionResult | null, form: FormData): Promise<ActionResult> {
  const op = form.get('op');
  if (op === 'role') return run(changeRole, form);
  if (op === 'revoke') return run(revokeInvitation, form);
  if (op !== 'remove') return { ok: false, message: 'Unknown change.' };

  let left = false;
  const result = await run(async (session, f) => {
    const r = await removeMember(session, f);
    left = Boolean(r.left);
    return r;
  }, form);
  if (left) redirect('/dashboard'); // they can no longer see this business's settings
  return result;
}

async function run<R extends ActionResult>(fn: (session: Session, form: FormData) => Promise<R>, form: FormData): Promise<R | ActionResult> {
  const supabase = createSupabaseServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ok: false, message: 'Your session has expired. Please sign in again.' };

  try {
    const result = await fn({ supabase, userId: user.id }, form);
    if (result.ok) revalidatePath('/settings');
    return result;
  } catch (err) {
    if (err instanceof AppError) return { ok: false, message: err.message };
    console.error('settings action failed', err);
    return { ok: false, message: 'Something went wrong. Nothing was saved. Please try again.' };
  }
}
