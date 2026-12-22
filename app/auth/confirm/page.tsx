import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { confirmEmailLink, safeNext } from '@/lib/auth';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import { BrandMark } from '../../brand';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Sign in', robots: { index: false, follow: false }, referrer: 'no-referrer' };

type Props = { searchParams: Record<string, string | string[] | undefined> };

/**
 * GET /auth/confirm?token_hash=…&type=email&next=/dashboard   (the link in the sign-in email)
 *
 * Shows a Continue button instead of signing in on GET: email security
 * scanners open links before the person does, and a GET that used the token
 * would leave the real click with an "expired link".
 */
export default function ConfirmPage({ searchParams }: Props) {
  const tokenHash = typeof searchParams.token_hash === 'string' ? searchParams.token_hash : '';
  const type = typeof searchParams.type === 'string' ? searchParams.type : 'email';
  const next = safeNext(searchParams.next);

  async function confirm() {
    'use server';
    const ok = await confirmEmailLink(createSupabaseServerClient(), tokenHash, type);
    redirect(ok ? next : `/login?error=link&next=${encodeURIComponent(next)}`);
  }

  return (
    <main className="dash mx-auto flex min-h-screen max-w-md flex-col justify-center px-4 py-10 text-ink">
      <BrandMark className="mb-4 self-center" />
      <section className="rounded-2xl border border-line bg-card p-6 shadow-sm">
        <h1 className="text-2xl font-bold">Finish signing in</h1>
        <p className="mb-5 mt-1 text-sm text-muted">Press Continue to sign in on this device.</p>
        <form action={confirm}>
          <button type="submit" className="w-full rounded-lg bg-accent px-4 py-3 font-semibold text-on-accent">
            Continue
          </button>
        </form>
      </section>
    </main>
  );
}
