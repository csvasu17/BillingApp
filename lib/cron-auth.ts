import { NextResponse } from 'next/server';
import { sameSecret } from '@/lib/secure-compare';

/**
 * Job endpoints require `Authorization: Bearer <CRON_SECRET>`. pg_cron (via
 * pg_net) and Vercel Cron both send it in this form.
 * Returns an error response to send back, or null if the caller is allowed.
 */
export function rejectUnlessCron(req: Request): NextResponse | null {
  const secret = process.env.CRON_SECRET;
  if (!secret) {
    console.error('CRON_SECRET is not set');
    return NextResponse.json({ error: 'not configured' }, { status: 500 });
  }
  if (!sameSecret(req.headers.get('authorization') ?? '', `Bearer ${secret}`)) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 });
  }
  return null;
}
