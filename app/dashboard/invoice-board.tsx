'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useRef, useState, useTransition } from 'react';
import { matchesFilter, type BadgeKind, type DashboardInvoice, type InvoiceFilter, type LastMessage } from '@/lib/dashboard-shared';
import { getSupabaseBrowser } from '@/lib/supabase/browser';
import { formatDate, formatPaise } from '@/lib/whatsapp-templates';
import { useConfirm } from '../confirm-dialog';
import { recordConsentAction, sendReminderAction } from './actions';

const FILTERS: { id: InvoiceFilter; label: string }[] = [
  { id: 'open', label: 'Unpaid' },
  { id: 'due_today', label: 'Due today' },
  { id: 'overdue', label: 'Overdue' },
  { id: 'paid', label: 'Paid' },
  { id: 'all', label: 'All' },
];

const BADGE_STYLES: Record<BadgeKind, string> = {
  paid: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-300',
  due_today: 'bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-300',
  overdue: 'bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-300',
  upcoming: 'bg-slate-100 text-slate-700 dark:bg-slate-800 dark:text-slate-300',
  void: 'bg-slate-100 text-slate-500 dark:bg-slate-800 dark:text-slate-400',
};

type Live = 'connecting' | 'live' | 'polling';

const FILTER_IDS = new Set<string>(FILTERS.map((f) => f.id));
const asFilter = (v: string | undefined): InvoiceFilter => (v && FILTER_IDS.has(v) ? (v as InvoiceFilter) : 'open');

export function InvoiceBoard({
  orgId,
  orgName,
  invoices,
  timeZone,
  truncatedAt,
  moreHref = null,
  initialFilter,
  initialQuery = '',
}: {
  orgId: string;
  orgName: string;
  invoices: DashboardInvoice[];
  timeZone: string;
  truncatedAt: number | null;
  /** Link that loads the next batch of unpaid invoices, when there are more. */
  moreHref?: string | null;
  /** From ?view= and ?q=, so a reload or "Show more" keeps what was on screen. */
  initialFilter?: string;
  initialQuery?: string;
}) {
  const [filter, setFilter] = useState<InvoiceFilter>(() => asFilter(initialFilter));
  const [query, setQuery] = useState(initialQuery.slice(0, 100));
  const live = useLiveRefresh(orgId);
  useUrlState(filter, query);

  const counts = useMemo(() => {
    const c = {} as Record<InvoiceFilter, number>;
    for (const f of FILTERS) c[f.id] = invoices.filter((inv) => matchesFilter(inv, f.id)).length;
    return c;
  }, [invoices]);

  const q = query.trim().toLowerCase();
  const shown = invoices.filter((inv) => matchesFilter(inv, filter) && (!q || inv.customerName.toLowerCase().includes(q) || inv.number.toLowerCase().includes(q)));
  const filterLabel = FILTERS.find((f) => f.id === filter)!.label;

  return (
    <section aria-labelledby="invoices-title" className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="invoices-title" className="text-lg font-bold">
          Invoices
        </h2>
        <LiveBadge state={live} />
      </div>

      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
        {/* Filters, not tabs: each one narrows the same list below. */}
        <div role="group" aria-label="Show invoices" className="-mx-4 flex gap-2 overflow-x-auto px-4 pb-1 sm:mx-0 sm:px-0">
          {FILTERS.map((f) => (
            <button
              key={f.id}
              type="button"
              aria-pressed={filter === f.id}
              onClick={() => setFilter(f.id)}
              className="min-h-9 shrink-0 rounded-full border border-line bg-card px-3 text-sm font-medium aria-pressed:border-accent aria-pressed:bg-accent aria-pressed:text-on-accent"
            >
              {f.label} <span className="tabular-nums opacity-75">{counts[f.id]}</span>
            </button>
          ))}
        </div>
        <label className="sm:w-64">
          <span className="sr-only">Search by customer or invoice number</span>
          <input
            type="search"
            value={query}
            maxLength={100}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search customer or invoice no."
            className="w-full rounded-lg border border-line bg-card px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-accent"
          />
        </label>
      </div>
      <p className="sr-only" aria-live="polite" aria-atomic="true">
        {`${shown.length} ${filterLabel.toLowerCase()} invoice${shown.length === 1 ? '' : 's'} shown${q ? ` for “${query.trim()}”` : ''}.`}
      </p>

      {shown.length === 0 ? (
        <p className="rounded-xl border border-line bg-card p-6 text-center text-sm text-muted">
          {invoices.length === 0 ? 'No invoices yet.' : 'No invoices match.'}
        </p>
      ) : (
        <>
          {/* Phones: one card per invoice */}
          <ul className="space-y-2 md:hidden" aria-label="Invoices">
            {shown.map((inv) => (
              <li key={inv.id} className="rounded-xl border border-line bg-card p-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="truncate font-semibold">{inv.customerName}</p>
                    <p className="text-xs text-muted">{inv.number}</p>
                  </div>
                  <StatusBadge inv={inv} />
                </div>
                {/* Wraps under the amount on very narrow phones instead of running off the card. */}
                <div className="mt-2 flex flex-wrap items-end justify-between gap-2">
                  <div className="min-w-0">
                    <Amount inv={inv} />
                    <p className="text-xs text-muted">{inv.badge.kind === 'paid' ? 'Paid' : `Due ${formatDate(inv.dueDate)}`}</p>
                  </div>
                  <RemindButton inv={inv} orgName={orgName} />
                </div>
                <MessageLine message={inv.lastMessage} timeZone={timeZone} className="mt-2" />
              </li>
            ))}
          </ul>

          {/* Wider screens: a table */}
          <div className="hidden overflow-hidden rounded-xl border border-line bg-card md:block">
            <table className="w-full text-sm">
              <thead className="bg-page text-left text-xs uppercase tracking-wide text-muted">
                <tr>
                  <th scope="col" className="px-4 py-2 font-semibold">Customer</th>
                  <th scope="col" className="px-4 py-2 text-right font-semibold">Amount</th>
                  <th scope="col" className="px-4 py-2 font-semibold">Due</th>
                  <th scope="col" className="px-4 py-2 font-semibold">Status</th>
                  <th scope="col" className="px-4 py-2 font-semibold">WhatsApp</th>
                  <th scope="col" className="px-4 py-2 text-right font-semibold"><span className="sr-only">Actions</span></th>
                </tr>
              </thead>
              <tbody>
                {shown.map((inv) => (
                  <tr key={inv.id} className="border-t border-line align-top">
                    <td className="px-4 py-3">
                      <p className="font-semibold">{inv.customerName}</p>
                      <p className="text-xs text-muted">{inv.number}</p>
                    </td>
                    <td className="px-4 py-3 text-right">
                      <Amount inv={inv} align="end" />
                    </td>
                    <td className="whitespace-nowrap px-4 py-3">{formatDate(inv.dueDate)}</td>
                    <td className="px-4 py-3"><StatusBadge inv={inv} align="start" /></td>
                    <td className="px-4 py-3"><MessageLine message={inv.lastMessage} timeZone={timeZone} /></td>
                    <td className="px-4 py-3 text-right"><RemindButton inv={inv} orgName={orgName} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}

      {truncatedAt && (
        <div className="flex flex-wrap items-center gap-3 text-xs text-muted">
          <p>
            Showing the {truncatedAt.toLocaleString('en-IN')} most urgent unpaid invoices. Totals above include all of them.
          </p>
          {moreHref ? (
            <a
              href={withListState(moreHref, filter, query)}
              className="inline-flex min-h-9 items-center rounded-lg border border-line bg-card px-3 font-semibold text-ink no-underline hover:border-accent"
            >
              Show more
            </a>
          ) : (
            <p>That’s the most this page shows at once. Search narrows the list.</p>
          )}
        </div>
      )}
    </section>
  );
}

function StatusBadge({ inv, align = 'end' }: { inv: DashboardInvoice; align?: 'start' | 'end' }) {
  return (
    <span className={`inline-flex shrink-0 flex-col ${align === 'start' ? 'items-start' : 'items-end'}`}>
      <span className={`rounded-full px-2.5 py-0.5 text-xs font-semibold ${BADGE_STYLES[inv.badge.kind]}`}>{inv.badge.label}</span>
      {(inv.badge.detail || (inv.partPaid && inv.badge.kind !== 'paid')) && (
        <span className="mt-0.5 text-xs text-muted">{[inv.badge.detail, inv.partPaid && inv.badge.kind !== 'paid' ? 'part paid' : null].filter(Boolean).join(' · ')}</span>
      )}
    </span>
  );
}

const KIND_LABEL: Record<LastMessage['kind'], string> = { invoice: 'Invoice', reminder: 'Auto reminder', manual: 'Reminder' };
const STATUS_LABEL: Record<string, string> = {
  queued: 'sending…', sending: 'sending…', accepted: 'sent', sent: 'sent', delivered: 'delivered', read: 'read', failed: 'failed', skipped: 'not sent',
};

function MessageLine({ message, timeZone, className = '' }: { message: LastMessage | null; timeZone: string; className?: string }) {
  if (!message) return <p className={`text-xs text-muted ${className}`}>No messages yet</p>;
  const bad = message.status === 'failed' || message.status === 'skipped';
  return (
    <p className={`text-xs ${bad ? 'text-warn' : 'text-muted'} ${className}`} title={message.error ?? undefined}>
      {KIND_LABEL[message.kind]} {STATUS_LABEL[message.status] ?? message.status} · <When iso={message.at} timeZone={timeZone} />
      {bad && message.error && <span className="block">{message.error.slice(0, 80)}</span>}
    </p>
  );
}

/** Relative time ("5 min ago"); the exact time is in the tooltip. Computed in the browser, so the server's render may differ. */
function When({ iso, timeZone }: { iso: string; timeZone: string }) {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 60_000);
    return () => clearInterval(t);
  }, []);
  const exact = safeFormat(iso, timeZone);
  return (
    <time dateTime={iso} title={exact} suppressHydrationWarning>
      {now === null ? exact : relative(Date.parse(iso), now)}
    </time>
  );
}

function relative(then: number, now: number): string {
  const rtf = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });
  const s = Math.round((then - now) / 1000);
  if (Math.abs(s) < 60) return 'just now';
  const m = Math.round(s / 60);
  if (Math.abs(m) < 60) return rtf.format(m, 'minute');
  const h = Math.round(m / 60);
  if (Math.abs(h) < 24) return rtf.format(h, 'hour');
  return rtf.format(Math.round(h / 24), 'day');
}

function safeFormat(iso: string, timeZone: string): string {
  const opts: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' };
  try {
    return new Intl.DateTimeFormat('en-IN', { ...opts, timeZone }).format(new Date(iso));
  } catch {
    return new Intl.DateTimeFormat('en-IN', opts).format(new Date(iso));
  }
}

/**
 * What's owed. A part-paid invoice says "due" and shows the total and what was
 * paid, so the number is never mistaken for the invoice total.
 */
function Amount({ inv, align = 'start' }: { inv: DashboardInvoice; align?: 'start' | 'end' }) {
  const paid = inv.badge.kind === 'paid';
  return (
    <div className={align === 'end' ? 'text-right' : ''}>
      <p className="tabular-nums">
        <span className={align === 'end' ? 'font-semibold' : 'text-lg font-bold'}>{formatPaise(paid ? inv.totalPaise : inv.duePaise)}</span>
        {inv.partPaid && !paid && <span className="text-xs font-normal text-muted"> due</span>}
      </p>
      {inv.partPaid && !paid && (
        <p className="whitespace-nowrap text-xs tabular-nums text-muted">
          {formatPaise(inv.paidPaise)} paid of {formatPaise(inv.totalPaise)}
        </p>
      )}
    </div>
  );
}

const REMIND_BUTTON =
  'inline-flex min-h-10 items-center gap-1.5 whitespace-nowrap rounded-lg border border-accent bg-card px-3 text-sm font-semibold text-accent enabled:hover:bg-accent enabled:hover:text-on-accent disabled:cursor-not-allowed disabled:border-line disabled:bg-transparent disabled:text-muted';

function RemindButton({ inv, orgName }: { inv: DashboardInvoice; orgName: string }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [confirm, dialog] = useConfirm();
  if (inv.badge.kind === 'paid' || inv.badge.kind === 'void') return null;

  const blocked = inv.remindBlocked;
  const run = (fn: () => Promise<{ ok: boolean; message: string }>) =>
    startTransition(async () => {
      setResult(await fn());
      router.refresh();
    });
  // Only the consent problem has a fix here; the others clear by themselves or can't be overridden.
  const canRecordConsent = inv.consentMissing && blocked === 'No WhatsApp consent recorded';

  return (
    <div className="flex max-w-full flex-col items-end gap-1">
      {dialog}
      <button
        type="button"
        disabled={Boolean(blocked) || pending}
        aria-label={`Send WhatsApp reminder to ${inv.customerName} for ${inv.number}`}
        aria-describedby={blocked ? `why-${inv.id}` : undefined}
        onClick={() => run(() => sendReminderAction(inv.id))}
        className={REMIND_BUTTON}
      >
        <WhatsAppIcon />
        {pending ? 'Working…' : 'Send WhatsApp reminder'}
      </button>
      {blocked && !result && (
        <span id={`why-${inv.id}`} className="text-right text-xs text-muted">
          {blocked}
          {canRecordConsent && (
            <>
              {' · '}
              <button
                type="button"
                disabled={pending}
                aria-label={`Record WhatsApp consent for ${inv.customerName}`}
                className="inline-flex min-h-6 items-center font-semibold text-accent underline underline-offset-2"
                onClick={async () => {
                  const ok = await confirm({
                    title: `Did ${inv.customerName} agree to WhatsApp messages?`,
                    body: (
                      <>
                        <p>
                          Only record consent if they agreed to get invoices and payment reminders from <b>{orgName}</b> on WhatsApp, for example on
                          your admission form, in person or on the phone.
                        </p>
                        <p>WhatsApp can block numbers that message people who didn’t agree. They can reply STOP at any time.</p>
                      </>
                    ),
                    confirmLabel: 'Yes, they agreed',
                  });
                  if (ok) run(() => recordConsentAction(inv.customerId));
                }}
              >
                Record consent
              </button>
            </>
          )}
        </span>
      )}
      {result && (
        <span role={result.ok ? 'status' : 'alert'} className={`max-w-[16rem] text-right text-xs ${result.ok ? 'text-accent' : 'text-warn'}`}>
          {result.message}
        </span>
      )}
    </div>
  );
}

/** Keeps ?view= and ?q= in the address bar (without a navigation), so a reload shows the same list. */
function useUrlState(filter: InvoiceFilter, query: string) {
  useEffect(() => {
    const url = new URL(window.location.href);
    const next = withListState(url.pathname + url.search, filter, query);
    if (next !== url.pathname + url.search) window.history.replaceState(window.history.state, '', next + url.hash);
  }, [filter, query]);
}

/** `href` (a same-site path) with the list's filter and search in its query string. Defaults are left out. */
function withListState(href: string, filter: InvoiceFilter, query: string): string {
  const url = new URL(href, 'http://x');
  if (filter === 'open') url.searchParams.delete('view');
  else url.searchParams.set('view', filter);
  const q = query.trim();
  if (q) url.searchParams.set('q', q);
  else url.searchParams.delete('q');
  return url.pathname + url.search;
}

function WhatsAppIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" className="h-4 w-4 fill-current">
      <path d="M12 2a10 10 0 0 0-8.6 15.1L2 22l5-1.3A10 10 0 1 0 12 2Zm0 18.2c-1.5 0-3-.4-4.3-1.2l-.3-.2-3 .8.8-2.9-.2-.3A8.2 8.2 0 1 1 12 20.2Zm4.5-6.1c-.2-.1-1.5-.7-1.7-.8-.2-.1-.4-.1-.6.1l-.8 1c-.1.2-.3.2-.5.1a6.7 6.7 0 0 1-3.3-2.9c-.3-.4.3-.4.7-1.4.1-.2 0-.3 0-.4l-.8-1.8c-.2-.5-.4-.4-.6-.4h-.5a1 1 0 0 0-.7.3 3 3 0 0 0-.9 2.2 5.2 5.2 0 0 0 1.1 2.7 11.9 11.9 0 0 0 4.6 4c1.7.7 2.3.8 3.2.6.5-.1 1.5-.6 1.7-1.2.2-.6.2-1.1.2-1.2-.1-.1-.2-.2-.4-.3Z" />
    </svg>
  );
}

function LiveBadge({ state }: { state: Live }) {
  const text = state === 'live' ? 'Live' : state === 'polling' ? 'Updates every minute' : 'Connecting…';
  return (
    <span className="inline-flex items-center gap-1.5 text-xs text-muted" aria-live="polite">
      <span className={`h-2 w-2 rounded-full ${state === 'live' ? 'bg-emerald-500' : state === 'polling' ? 'bg-amber-500' : 'bg-slate-400'}`} aria-hidden="true" />
      {text}
    </span>
  );
}

/**
 * Re-renders the page when this business's invoices or messages change.
 * Supabase Realtime pushes changes (RLS-filtered). If it can't connect, the
 * page refreshes every minute and whenever the tab regains focus.
 */
function useLiveRefresh(orgId: string): Live {
  const router = useRouter();
  const [state, setState] = useState<Live>('connecting');
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const refreshSoon = () => {
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => router.refresh(), 400); // a payment touches several rows at once
    };

    let channel: ReturnType<ReturnType<typeof getSupabaseBrowser>['channel']> | null = null;
    try {
      const supabase = getSupabaseBrowser();
      channel = supabase
        .channel(`dashboard:${orgId}`)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'invoices', filter: `org_id=eq.${orgId}` }, refreshSoon)
        .on('postgres_changes', { event: '*', schema: 'public', table: 'message_logs', filter: `org_id=eq.${orgId}` }, refreshSoon)
        .subscribe((status) => setState(status === 'SUBSCRIBED' ? 'live' : status === 'CLOSED' ? 'connecting' : 'polling'));
    } catch {
      setState('polling');
    }

    const onFocus = () => document.visibilityState === 'visible' && router.refresh();
    document.addEventListener('visibilitychange', onFocus);
    // Without Realtime this is the only source of updates; with it, a cheap safety net.
    const poll = setInterval(() => document.visibilityState === 'visible' && router.refresh(), 60_000);

    return () => {
      document.removeEventListener('visibilitychange', onFocus);
      clearInterval(poll);
      if (timer.current) clearTimeout(timer.current);
      if (channel) void getSupabaseBrowser().removeChannel(channel);
    };
  }, [orgId, router]);

  return state;
}
