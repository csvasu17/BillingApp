import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import { loadDashboard, MAX_OPEN_PAGES, OPEN_LIMIT } from '@/lib/dashboard';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import { JoinForm } from '../invite/join-form';
import { AppHeader } from '../app-header';
import { AttentionPanel } from './attention';
import { CustomerImport } from './customer-import';
import { InvoiceBoard } from './invoice-board';
import { SummaryCards } from './summary-cards';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: 'Dashboard', robots: { index: false, follow: false } };

type Props = { searchParams: Record<string, string | string[] | undefined> };

/**
 * GET /dashboard[?org=<id>][&more=<pages>][&view=<filter>][&q=<search>][&joined=1]
 * Month totals, what needs attention, the invoice list (live) with manual
 * WhatsApp reminders, and customer CSV import. Any member of the business can
 * use it. `more` loads more unpaid invoices, OPEN_LIMIT at a time; `view` and
 * `q` restore the list's filter and search (the list keeps them in the URL).
 */
export default async function DashboardPage({ searchParams }: Props) {
  const supabase = createSupabaseServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect('/login?next=/dashboard'); // normally the middleware already did this

  const orgParam = typeof searchParams.org === 'string' ? searchParams.org : undefined;
  const pages = Math.min(MAX_OPEN_PAGES, Math.max(1, Number.parseInt(typeof searchParams.more === 'string' ? searchParams.more : '1', 10) || 1));
  const view = await loadDashboard({ supabase, userId: user.id }, orgParam, new Date(), pages * OPEN_LIMIT);
  if (!view) redirect('/welcome');

  const { org } = view;
  const orgQuery = view.orgs.length > 1 ? `?org=${org.id}` : '';
  const moreHref = view.truncated && pages < MAX_OPEN_PAGES ? `/dashboard?${new URLSearchParams({ ...(view.orgs.length > 1 ? { org: org.id } : {}), more: String(pages + 1) })}` : null;
  return (
    <>
      <AppHeader current="dashboard" orgQuery={orgQuery} />
      <main className="dash mx-auto max-w-6xl space-y-6 px-4 pb-12 pt-6 text-ink">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <h1 className="break-words text-2xl font-bold">{org.name}</h1>
            {view.orgs.length > 1 && (
              <nav aria-label="Businesses" className="mt-2 flex flex-wrap gap-2">
                {view.orgs.map((o) => (
                  <a
                    key={o.id}
                    href={`/dashboard?org=${o.id}`}
                    aria-current={o.id === org.id ? 'page' : undefined}
                    className="rounded-full border border-line px-3 py-1 text-sm text-ink no-underline aria-[current=page]:border-accent aria-[current=page]:font-semibold aria-[current=page]:text-accent"
                  >
                    {o.name}
                  </a>
                ))}
              </nav>
            )}
          </div>
          <a
            href="#import"
            className="inline-flex min-h-10 items-center whitespace-nowrap rounded-lg border border-line bg-card px-3 text-sm font-medium text-ink no-underline hover:border-accent"
          >
            Import customers
          </a>
        </div>

        {searchParams.joined === '1' && (
          <p role="status" className="rounded-lg border border-line bg-card px-4 py-3 text-sm">
            You’ve joined <b>{org.name}</b>. Its unpaid invoices are below.
          </p>
        )}
        {view.invitations.length > 0 && (
          <section aria-label="Invitations" className="space-y-2 rounded-xl border border-accent bg-card p-4">
            {view.invitations.map((inv) => (
              <div key={inv.id} className="flex flex-wrap items-center justify-between gap-3">
                <p className="text-sm">
                  You’re invited to join <b>{inv.orgName}</b> as {inv.role}.
                </p>
                <JoinForm
                  invitationId={inv.id}
                  label="Join"
                  className="rounded-lg bg-accent px-4 py-2 text-sm font-semibold text-on-accent disabled:opacity-60"
                />
              </div>
            ))}
          </section>
        )}

        <SummaryCards summary={view.summary} />
        <AttentionPanel items={view.attention} role={view.role} settingsHref={`/settings${orgQuery}`} />
        <InvoiceBoard
          orgId={org.id}
          orgName={org.name}
          invoices={view.invoices}
          timeZone={org.timezone}
          truncatedAt={view.truncated ? view.openLimit : null}
          moreHref={moreHref}
          initialFilter={typeof searchParams.view === 'string' ? searchParams.view : undefined}
          initialQuery={typeof searchParams.q === 'string' ? searchParams.q : undefined}
        />
        <CustomerImport orgId={org.id} />
      </main>
    </>
  );
}
