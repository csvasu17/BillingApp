'use client';

import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';
import type { AttentionItem } from '@/lib/dashboard-shared';
import type { Role } from '@/lib/membership';
import { formatPaise } from '@/lib/whatsapp-templates';
import { useConfirm } from '../confirm-dialog';
import { markRefundSettledAction, retryPaymentLinkAction } from './actions';

type Result = { ok: boolean; message: string; number: string };

/**
 * Payment-link problems the automatic retries can't fix, and money to refund.
 * The result message lives here, not on the item, because a fixed item
 * disappears on the next refresh.
 */
export function AttentionPanel({ items, role, settingsHref }: { items: AttentionItem[]; role: Role; settingsHref: string }) {
  const [result, setResult] = useState<Result | null>(null);
  if (items.length === 0 && !result) return null;
  const canRefund = role === 'owner' || role === 'admin';

  return (
    <section aria-labelledby="attention-title" className="rounded-xl border border-warn bg-warn-soft p-4">
      <h2 id="attention-title" className="text-lg font-bold text-warn">
        Needs attention {items.length > 0 && <span className="tabular-nums">({items.length})</span>}
      </h2>
      {result && (
        <p role={result.ok ? 'status' : 'alert'} className={`mt-1 text-sm font-semibold ${result.ok ? 'text-accent' : 'text-warn'}`}>
          {result.number}: {result.message}
        </p>
      )}
      {items.length > 0 && (
        <ul className="mt-3 space-y-2">
          {items.map((item) => (
            <li key={`${item.kind}:${item.invoiceId}`} className="rounded-lg border border-line bg-card p-3">
              <Item item={item} canRefund={canRefund} settingsHref={settingsHref} onResult={(r) => setResult({ ...r, number: item.number })} />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Item({ item, canRefund, settingsHref, onResult }: { item: AttentionItem; canRefund: boolean; settingsHref: string; onResult: (r: { ok: boolean; message: string }) => void }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [note, setNote] = useState('');
  const [confirm, dialog] = useConfirm();
  const text = describe(item);
  const notConnected = item.kind === 'link_parked' && /not connected/i.test(item.detail ?? '');

  const run = (fn: () => Promise<{ ok: boolean; message: string }>) =>
    startTransition(async () => {
      onResult(await fn());
      router.refresh();
    });

  return (
    <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
      {dialog}
      <div className="min-w-0">
        <p className="font-semibold">
          {text.title} <span className="tabular-nums">· {formatPaise(item.amountPaise)}</span>
        </p>
        <p className="text-xs text-muted">
          {item.number} · {item.customerName}
        </p>
        <p className="mt-1 text-sm">{text.body}</p>
        {text.error && <p className="mt-1 break-words text-xs text-muted">Last error: {text.error}</p>}
      </div>
      <div className="flex shrink-0 flex-col items-stretch gap-2 sm:items-end">
        {item.kind === 'refund_due' ? (
          canRefund ? (
            <form
              className="flex flex-col gap-2 sm:items-end"
              onSubmit={async (e) => {
                e.preventDefault();
                const ok = await confirm({
                  title: `Mark ${formatPaise(item.amountPaise)} as refunded?`,
                  body: (
                    <p>
                      {item.number} · {item.customerName}. Do this only after the money has gone back to the customer. It leaves this list and the
                      month’s refund total.
                    </p>
                  ),
                  confirmLabel: 'Mark as refunded',
                });
                if (ok) run(() => markRefundSettledAction(item.invoiceId, note));
              }}
            >
              <label className="sr-only" htmlFor={`note-${item.invoiceId}`}>
                Refund reference (optional)
              </label>
              <input
                id={`note-${item.invoiceId}`}
                value={note}
                onChange={(e) => setNote(e.target.value)}
                maxLength={500}
                placeholder="Refund id or note (optional)"
                className="w-full rounded-lg border border-line bg-page px-3 py-2 text-sm sm:w-56"
              />
              <button type="submit" disabled={pending} className={BUTTON}>
                {pending ? 'Saving…' : 'Mark as refunded'}
              </button>
            </form>
          ) : (
            <p className="text-xs text-muted">An owner or admin marks refunds as done.</p>
          )
        ) : (
          <>
            {/* Retrying can't work until Razorpay is connected, so connecting is the main action then. */}
            {notConnected && (
              <a href={settingsHref} className={`${BUTTON} text-center no-underline`}>
                Connect Razorpay
              </a>
            )}
            <button
              type="button"
              disabled={pending}
              onClick={() => run(() => retryPaymentLinkAction(item.invoiceId))}
              className={notConnected ? SECONDARY_BUTTON : BUTTON}
            >
              {pending ? 'Working…' : text.action}
            </button>
          </>
        )}
      </div>
    </div>
  );
}

const BUTTON =
  'inline-flex min-h-10 items-center justify-center whitespace-nowrap rounded-lg border border-accent bg-accent px-3 text-sm font-semibold text-on-accent disabled:cursor-progress disabled:opacity-60';
const SECONDARY_BUTTON =
  'inline-flex min-h-10 items-center justify-center whitespace-nowrap rounded-lg border border-line bg-card px-3 text-sm font-semibold text-ink hover:border-accent disabled:cursor-progress disabled:opacity-60';

function describe(item: AttentionItem): { title: string; body: string; action: string; error?: string } {
  switch (item.kind) {
    case 'link_parked':
      return {
        title: 'No payment link',
        body: 'We couldn’t create the Razorpay link, so the customer hasn’t been sent anything they can pay.',
        action: 'Try again',
        error: item.detail ?? undefined,
      };
    case 'link_dead':
      return {
        title: `Payment link ${item.detail === 'expired' ? 'expired' : 'cancelled'} in Razorpay`,
        body: 'The customer can’t pay this invoice online until it has a new link. Their WhatsApp link will lead to the new one.',
        action: 'Make a new link',
      };
    case 'cancel_failed':
      return {
        title: 'Payment link still open',
        body: 'This invoice is settled or cancelled, but we couldn’t cancel its Razorpay link, so the customer could pay again. Try again, or cancel it in the Razorpay Dashboard.',
        action: 'Try again',
        error: item.detail ?? undefined,
      };
    case 'refund_due':
      return {
        title: 'Refund due',
        body:
          item.detail === 'overpaid'
            ? 'The customer paid more than the invoice total (a cash payment and an online payment crossed). Refund the extra from the Razorpay Dashboard (Payments → Refund) or in cash, then mark it here.'
            : 'The customer paid after you cancelled this invoice. Refund it from the Razorpay Dashboard (Payments → Refund), then mark it here.',
        action: '',
      };
  }
}
