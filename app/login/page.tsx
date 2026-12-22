import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { safeNext } from '@/lib/auth';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import { LoginForm } from './login-form';
import { BrandMark } from '../brand';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Sign in', robots: { index: false, follow: false } };

const NOTICES: Record<string, string> = {
  link: 'That sign-in link is invalid or has expired. Ask for a code below instead.',
  session: 'Please sign in again.',
};

/** GET /login[?next=/settings][&error=link] */
export default async function LoginPage({ searchParams }: { searchParams: Record<string, string | string[] | undefined> }) {
  const next = safeNext(searchParams.next);
  const supabase = createSupabaseServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (user) redirect(next);

  const error = typeof searchParams.error === 'string' ? NOTICES[searchParams.error] : undefined;
  return (
    <main className="dash mx-auto flex min-h-screen max-w-md flex-col justify-center px-4 py-10 text-ink">
      <BrandMark className="mb-4 self-center" />
      <section className="rounded-2xl border border-line bg-card p-6 shadow-sm">
        <h1 className="text-2xl font-bold">Sign in</h1>
        <p className="mb-5 mt-1 text-sm text-muted">
          {next.startsWith('/invite/')
            ? 'You’ve been invited to join a business. Sign in with the email address the invitation was sent to.'
            : 'We’ll email you a one-time code. New here? The same steps create your account.'}
        </p>
        <LoginForm next={next} notice={error} />
      </section>
    </main>
  );
}
