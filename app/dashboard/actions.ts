'use server';

import { revalidatePath } from 'next/cache';
import { importCustomers, markRefundSettled, recordWhatsAppConsent, retryPaymentLink, sendReminder, type ImportResult } from '@/lib/dashboard';
import { AppError } from '@/lib/errors';
import type { Session } from '@/lib/membership';
import type { ActionResult } from '@/lib/settings';
import { createSupabaseServerClient } from '@/lib/supabase/server';

// Server actions for /dashboard. Next checks the Origin header on every call.

export async function sendReminderAction(invoiceId: string): Promise<ActionResult> {
  return run((session) => sendReminder(session, String(invoiceId)), { ok: false, message: '' });
}

export async function importCustomersAction(orgId: string, csv: string): Promise<ImportResult> {
  return run((session) => importCustomers(session, String(orgId), String(csv)), { ok: false, message: '', imported: 0, skipped: [] });
}

export async function retryPaymentLinkAction(invoiceId: string): Promise<ActionResult> {
  return run((session) => retryPaymentLink(session, String(invoiceId)), { ok: false, message: '' });
}

export async function markRefundSettledAction(invoiceId: string, note: string): Promise<ActionResult> {
  return run((session) => markRefundSettled(session, String(invoiceId), String(note ?? '').trim()), { ok: false, message: '' });
}

export async function recordConsentAction(customerId: string): Promise<ActionResult> {
  return run((session) => recordWhatsAppConsent(session, String(customerId)), { ok: false, message: '' });
}

async function run<R extends ActionResult>(fn: (session: Session) => Promise<R>, failed: R): Promise<R> {
  const supabase = createSupabaseServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { ...failed, message: 'Your session has expired. Please sign in again.' };
  try {
    const result = await fn({ supabase, userId: user.id });
    revalidatePath('/dashboard');
    return result;
  } catch (err) {
    if (err instanceof AppError) return { ...failed, message: err.message };
    console.error('dashboard action failed', err);
    return { ...failed, message: 'Something went wrong. Please try again.' };
  }
}
