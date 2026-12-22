import { NextResponse, type NextRequest } from 'next/server';
import { rejectUnlessCron } from '@/lib/cron-auth';
import { runDispatch } from '@/lib/dispatcher';
import { getSupabaseAdmin } from '@/lib/supabase/admin';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/**
 * GET or POST /api/cron/send-reminders   Authorization: Bearer <CRON_SECRET>
 *
 * Queues today's payment reminders, then sends them straight away.
 * Which invoices: issued or partly paid, with a payment link, whose due date
 * is today plus one of the business's reminder_offsets (default 3 days
 * before, on the day, then 3 and 7 days overdue).
 * No duplicates: each reminder has a unique key per invoice and offset, so
 * running this twice on one day (or alongside the pg_cron job) queues nothing new.
 * Status: every send is logged in message_logs; delivered/read arrive later
 * through /api/webhooks/whatsapp.
 *
 * Run once a day at a civil hour. Cron times are UTC: "30 4 * * *" = 10:00 IST.
 * GET is accepted because Vercel Cron sends GET.
 */
export async function POST(req: NextRequest) {
  const rejected = rejectUnlessCron(req);
  if (rejected) return rejected;

  const { data: queued, error } = await getSupabaseAdmin().rpc('run_due_reminders');
  if (error) {
    console.error('send-reminders: run_due_reminders failed', error.message);
    return NextResponse.json({ error: 'could not queue reminders' }, { status: 500 });
  }

  // Sends the reminders now (and anything else waiting) instead of leaving
  // them for the next dispatcher minute.
  const dispatch = await runDispatch();
  if (dispatch.errors.length) console.error('send-reminders: dispatch errors', dispatch.errors);
  return NextResponse.json({ queued, dispatch }, { status: dispatch.errors.length ? 500 : 200 });
}

export const GET = POST;
