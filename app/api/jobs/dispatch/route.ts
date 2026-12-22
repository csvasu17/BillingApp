import { NextResponse, type NextRequest } from 'next/server';
import { rejectUnlessCron } from '@/lib/cron-auth';
import { runDispatch } from '@/lib/dispatcher';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/**
 * POST /api/jobs/dispatch   Authorization: Bearer <CRON_SECRET>
 *
 * Called every minute by pg_cron (private.kick_dispatcher, via pg_net) when
 * there's work. Creates payment links for newly issued invoices, cancels links
 * on invoices paid another way or voided, and sends queued WhatsApp messages.
 *
 * pg_net doesn't retry, so the status code is for logs and monitoring only:
 * 200 = run finished, 500 = something outside a single row failed.
 */
export async function POST(req: NextRequest) {
  const rejected = rejectUnlessCron(req);
  if (rejected) return rejected;

  const summary = await runDispatch();
  if (summary.errors.length) console.error('dispatch: run finished with errors', summary.errors);
  return NextResponse.json(summary, { status: summary.errors.length ? 500 : 200 });
}
