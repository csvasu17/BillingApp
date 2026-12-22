'use server';

import { redirect } from 'next/navigation';
import { createBusiness } from '@/lib/auth';
import { AppError } from '@/lib/errors';
import { createSupabaseServerClient } from '@/lib/supabase/server';

export interface WelcomeState {
  error?: string;
  field?: string;
}

export async function createBusinessAction(_prev: WelcomeState, form: FormData): Promise<WelcomeState> {
  const supabase = createSupabaseServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect('/login?error=session&next=/welcome');

  let result: Awaited<ReturnType<typeof createBusiness>>;
  try {
    result = await createBusiness({ supabase, userId: user.id }, form);
  } catch (err) {
    if (err instanceof AppError) return { error: err.message };
    console.error('welcome: create business failed', err);
    return { error: 'Something went wrong. Please try again.' };
  }
  if ('error' in result) return result;
  // Next stop: connect Razorpay and WhatsApp.
  redirect(`/settings?org=${result.orgId}&welcome=1`);
}
