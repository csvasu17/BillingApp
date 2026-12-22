import { NextResponse, type NextRequest } from 'next/server';
import { safeNext } from '@/lib/auth';
import { createSupabaseServerClient } from '@/lib/supabase/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * POST /auth/signout   (a plain form button on the staff pages)
 * Only from this site's own pages: another site can't sign people out.
 * An optional `next` field (a path on this site) is carried to the login page,
 * e.g. "sign in with a different email" on an invitation.
 */
export async function POST(req: NextRequest) {
  const origin = req.headers.get('origin');
  if (origin && origin !== req.nextUrl.origin) return NextResponse.json({ error: 'cross-site request' }, { status: 403 });

  const form = await req.formData().catch(() => null);
  const next = safeNext(form?.get('next'), '');

  const supabase = createSupabaseServerClient();
  await supabase.auth.signOut(); // ends the session at Supabase and clears the cookie
  const login = new URL('/login', req.url);
  if (next) login.searchParams.set('next', next);
  return NextResponse.redirect(login, { status: 303 });
}
