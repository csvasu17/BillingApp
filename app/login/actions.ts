'use server';

import { redirect } from 'next/navigation';
import { sendLoginCode, verifyLoginCode, type LoginState } from '@/lib/auth';
import { appUrl } from '@/lib/env';
import { createSupabaseServerClient } from '@/lib/supabase/server';

/** One action for both steps: form field `step` says which. */
export async function loginAction(_prev: LoginState, form: FormData): Promise<LoginState> {
  const supabase = createSupabaseServerClient();
  if (form.get('step') === 'code' && !form.get('resend')) {
    const result = await verifyLoginCode(supabase, form); // sets the session cookie on success
    if ('redirectTo' in result) redirect(result.redirectTo);
    return result;
  }
  return sendLoginCode(supabase, form, appUrl());
}
