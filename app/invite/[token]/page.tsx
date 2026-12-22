import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import type { ReactNode } from 'react';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import { previewInvitation } from '@/lib/team';
import { SignOutButton } from '../../sign-out-button';
import { JoinForm } from '../join-form';
import { BrandMark } from '../../brand';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Join a business', robots: { index: false, follow: false } };

const ROLE = { owner: 'an owner', admin: 'an admin', staff: 'staff' } as const;

/**
 * GET /invite/<token>: the link from an invitation. Signed-out visitors are
 * sent to /login first (middleware). Joining needs the invited email.
 */
export default async function InvitePage({ params }: { params: { token: string } }) {
  const path = `/invite/${encodeURIComponent(params.token)}`;
  const supabase = createSupabaseServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect(`/login?next=${encodeURIComponent(path)}`);

  const invite = await previewInvitation({ supabase, userId: user.id }, params.token);

  if (invite.status === 'not_found') {
    return (
      <Card title="Invitation not found">
        <p>This invitation link isn’t valid. Check you copied the whole link, or ask whoever invited you for a new one.</p>
        <Links />
      </Card>
    );
  }
  if (invite.alreadyMember && invite.orgId) {
    return (
      <Card title={`You’re in ${invite.orgName}`}>
        <p>You already belong to this business.</p>
        <a href={`/dashboard?org=${invite.orgId}`} className="mt-4 block rounded-lg bg-accent px-4 py-3 text-center font-semibold text-on-accent no-underline">
          Open the dashboard
        </a>
      </Card>
    );
  }
  if (invite.status !== 'pending') {
    const text = {
      expired: 'This invitation has expired. Ask whoever invited you to send a new link.',
      revoked: 'This invitation was cancelled. Ask whoever invited you if you should still join.',
      accepted: 'This invitation has already been used.',
    }[invite.status];
    return (
      <Card title={`Invitation to ${invite.orgName}`}>
        <p>{text}</p>
        <Links />
      </Card>
    );
  }
  if (!invite.forMe) {
    return (
      <Card title={`Invitation to ${invite.orgName}`}>
        <p>
          This invitation was sent to <b>{invite.emailHint}</b>, but you’re signed in as <b>{user.email}</b>. Sign in with the invited email to
          join.
        </p>
        <SignOutButton
          next={path}
          label="Sign in with a different email"
          className="mt-4 w-full rounded-lg bg-accent px-4 py-3 font-semibold text-on-accent"
        />
      </Card>
    );
  }
  return (
    <Card title={`Join ${invite.orgName}`}>
      <p className="mb-4">
        You’ve been invited to join <b>{invite.orgName}</b> as {ROLE[invite.role]}. You’ll see its invoices and can send payment reminders
        {invite.role === 'admin' ? ', change its settings and invite staff' : ''}.
      </p>
      <JoinForm token={params.token} label={`Join ${invite.orgName}`} />
      <p className="mt-3 text-xs text-muted">Signed in as {user.email}.</p>
    </Card>
  );
}

function Card({ title, children }: { title: string; children: ReactNode }) {
  return (
    <main className="dash mx-auto flex min-h-screen max-w-md flex-col justify-center px-4 py-10 text-ink">
      <BrandMark className="mb-4 self-center" />
      <section className="rounded-2xl border border-line bg-card p-6 shadow-sm">
        <h1 className="mb-2 text-2xl font-bold">{title}</h1>
        <div className="text-sm leading-relaxed">{children}</div>
      </section>
    </main>
  );
}

function Links() {
  return (
    <p className="mt-4">
      <a href="/dashboard" className="font-semibold text-accent">
        Go to your dashboard
      </a>
    </p>
  );
}
