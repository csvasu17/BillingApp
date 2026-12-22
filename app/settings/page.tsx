import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { loadSettings } from '@/lib/settings';
import { loadTeam } from '@/lib/team';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import { AppHeader } from '../app-header';
import { ProfileForm, RazorpayForm, WhatsAppForm } from './forms';
import { LeaveSection, TeamSection } from './team';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Settings', robots: { index: false, follow: false } };

type Props = { searchParams: Record<string, string | string[] | undefined> };

/**
 * GET /settings[?org=<id>][&welcome=1]
 * Business details, Razorpay keys, WhatsApp number and team for one business.
 * Everyone in the business can view the details; owners and admins can change
 * them and manage the team.
 */
export default async function SettingsPage({ searchParams }: Props) {
  const supabase = createSupabaseServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect('/login?next=/settings'); // normally the middleware already did this

  const orgParam = typeof searchParams.org === 'string' ? searchParams.org : undefined;
  const session = { supabase, userId: user.id };
  const view = await loadSettings(session, orgParam);
  if (!view) redirect('/welcome');
  const team = view.canEdit ? await loadTeam(session, view.org.id) : null;

  const { org, canEdit } = view;
  const orgQuery = view.orgs.length > 1 ? `?org=${org.id}` : '';
  return (
    <>
      <AppHeader current="settings" orgQuery={orgQuery} />
      <main className="set">
        <div className="set-page-title">
          <h1>Settings</h1>
          {view.orgs.length > 1 ? (
            <nav aria-label="Businesses" className="set-orgs">
              {view.orgs.map((o) => (
                <a key={o.id} href={`/settings?org=${o.id}`} aria-current={o.id === org.id ? 'page' : undefined}>
                  {o.name}
                </a>
              ))}
            </nav>
          ) : (
            <p className="set-hint">{org.name}</p>
          )}
        </div>

        {searchParams.welcome === '1' && canEdit && (
          <p className="set-status set-status--info" role="status">
            <b>{org.name}</b> is set up. Two steps before you can bill: connect <b>Razorpay</b> so customers can pay, and check the <b>WhatsApp</b>{' '}
            number messages go out from. Then import your customers from the dashboard.
          </p>
        )}

        {!canEdit && (
          <p className="set-status set-status--info" role="note">
            You’re a staff member here, so these settings are read-only. Ask an owner or admin to change them.
          </p>
        )}

        <ProfileForm org={org} canEdit={canEdit} />
        <RazorpayForm orgId={org.id} razorpay={view.razorpay} canEdit={canEdit} />
        <WhatsAppForm orgId={org.id} whatsapp={view.whatsapp} canEdit={canEdit} />
        {team ? (
          <TeamSection orgId={org.id} orgName={org.name} role={view.role} team={team} />
        ) : (
          <LeaveSection orgId={org.id} orgName={org.name} userId={user.id} />
        )}
      </main>
    </>
  );
}
