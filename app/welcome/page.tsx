import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import { myInvitations } from '@/lib/team';
import { JoinForm } from '../invite/join-form';
import { SignOutButton } from '../sign-out-button';
import { WelcomeForm } from './welcome-form';
import { BrandMark } from '../brand';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Welcome', robots: { index: false, follow: false } };

const ROLE = { owner: 'owner', admin: 'admin', staff: 'staff' } as const;

/**
 * GET /welcome: first sign-in. Join a business you were invited to, or create
 * your own. People who already belong to one go to the dashboard.
 */
export default async function WelcomePage() {
  const supabase = createSupabaseServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect('/login?next=/welcome');

  const { data: memberships } = await supabase.from('organization_members').select('org_id').eq('user_id', user.id).limit(1);
  if (memberships?.length) redirect('/dashboard');
  const invitations = await myInvitations({ supabase, userId: user.id });

  return (
    <main className="dash mx-auto flex min-h-screen max-w-md flex-col justify-center gap-4 px-4 py-10 text-ink">
      <BrandMark className="self-center" />
      {invitations.length > 0 && (
        <section className="rounded-2xl border border-accent bg-card p-6 shadow-sm" aria-labelledby="invites-title">
          <h1 id="invites-title" className="text-2xl font-bold">
            You’re invited
          </h1>
          <ul className="mt-4 space-y-4">
            {invitations.map((inv) => (
              <li key={inv.id}>
                <p className="mb-2 text-sm">
                  Join <b>{inv.orgName}</b> as {ROLE[inv.role]}
                  {inv.invitedBy && <span className="text-muted"> · invited by {inv.invitedBy}</span>}
                </p>
                <JoinForm invitationId={inv.id} label={`Join ${inv.orgName}`} />
              </li>
            ))}
          </ul>
        </section>
      )}

      <section className="rounded-2xl border border-line bg-card p-6 shadow-sm">
        {invitations.length > 0 ? (
          <h2 className="text-xl font-bold">Or set up your own business</h2>
        ) : (
          <h1 className="text-2xl font-bold">Set up your business</h1>
        )}
        <p className="mb-5 mt-1 text-sm text-muted">
          Signed in as {user.email}. Next you’ll connect Razorpay and WhatsApp.
          {invitations.length === 0 &&
            ' Meant to join an existing business? Ask its owner to invite this email address, then open their link or come back here.'}
        </p>
        <WelcomeForm />
      </section>
      <div className="flex justify-center">
        <SignOutButton className="text-sm font-medium text-muted underline" />
      </div>
    </main>
  );
}
