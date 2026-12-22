import type { Summary } from '@/lib/dashboard-shared';
import { formatPaise } from '@/lib/whatsapp-templates';

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** This month at a glance: collected vs still pending, with the urgent parts. */
export function SummaryCards({ summary }: { summary: Summary }) {
  const total = summary.collected_paise + summary.pending_paise;
  const pct = total > 0 ? Math.round((summary.collected_paise / total) * 100) : 0;
  const month = new Intl.DateTimeFormat('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${summary.month_start}T00:00:00Z`));

  return (
    <section aria-labelledby="summary-title" className="space-y-3">
      <h2 id="summary-title" className="text-sm font-semibold uppercase tracking-wide text-muted">
        {month}
      </h2>

      <div className="rounded-xl border border-line bg-card p-4 sm:p-5">
        <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-2">
          <div>
            <p className="text-sm text-muted">Collected this month</p>
            <p className="text-3xl font-bold tabular-nums text-accent">{formatPaise(summary.collected_paise)}</p>
            <p className="text-xs text-muted">{plural(summary.collected_count, 'payment')}</p>
          </div>
          <div className="text-right">
            <p className="text-sm text-muted">Still pending</p>
            <p className="text-2xl font-bold tabular-nums">{formatPaise(summary.pending_paise)}</p>
            <p className="text-xs text-muted">{plural(summary.pending_count, 'invoice')} due by month end</p>
          </div>
        </div>
        <div
          className="mt-4 h-3 overflow-hidden rounded-full bg-page"
          role="progressbar"
          aria-label="Share of this month’s fees collected"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={pct}
          aria-valuetext={`${pct}% collected`}
        >
          <div className="h-full rounded-full bg-accent" style={{ width: `${pct}%` }} />
        </div>
        <p className="mt-1 text-xs text-muted">{pct}% of this month’s fees collected</p>
      </div>

      <div className="grid grid-cols-2 gap-3">
        <Stat tone="overdue" label="Overdue" paise={summary.overdue_paise} note={plural(summary.overdue_count, 'invoice')} />
        <Stat tone="today" label="Due today" paise={summary.due_today_paise} note={plural(summary.due_today_count, 'invoice')} />
      </div>

      {summary.refund_due_paise > 0 && (
        <p className="rounded-lg border border-line bg-warn-soft px-3 py-2 text-sm text-warn" role="note">
          {formatPaise(summary.refund_due_paise)} was paid this month on invoices you had cancelled. See “Needs attention” below to refund it.
        </p>
      )}
    </section>
  );
}

function Stat({ tone, label, paise, note }: { tone: 'overdue' | 'today'; label: string; paise: number; note: string }) {
  const accent = tone === 'overdue' ? 'border-l-red-500' : 'border-l-amber-500';
  return (
    <div className={`rounded-xl border border-l-4 border-line ${accent} bg-card p-4`}>
      <p className="text-sm text-muted">{label}</p>
      <p className="text-xl font-bold tabular-nums">{formatPaise(paise)}</p>
      <p className="text-xs text-muted">{note}</p>
    </div>
  );
}
