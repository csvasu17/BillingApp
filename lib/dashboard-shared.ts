// Dashboard types and pure helpers, used on the server and in the browser.

export interface Summary {
  today: string; // YYYY-MM-DD, business timezone
  month_start: string;
  month_end: string;
  collected_paise: number;
  collected_count: number;
  refund_due_paise: number;
  pending_paise: number;
  pending_count: number;
  overdue_paise: number;
  overdue_count: number;
  due_today_paise: number;
  due_today_count: number;
}

export type BadgeKind = 'paid' | 'due_today' | 'overdue' | 'upcoming' | 'void';

export interface Badge {
  kind: BadgeKind;
  label: string; // Paid | Due today | Overdue | Due in 3 days | Cancelled
  detail?: string; // "5 days late"
}

export interface LastMessage {
  kind: 'invoice' | 'reminder' | 'manual';
  status: string; // queued | sending | accepted | sent | delivered | read | failed | skipped
  at: string; // ISO
  error: string | null;
}

export interface DashboardInvoice {
  id: string;
  number: string;
  customerId: string;
  customerName: string;
  /** No WhatsApp consent on record and no STOP: a member can record consent they were given. */
  consentMissing: boolean;
  totalPaise: number;
  paidPaise: number;
  duePaise: number;
  dueDate: string | null;
  badge: Badge;
  partPaid: boolean;
  lastMessage: LastMessage | null;
  /** Null = the reminder button works; otherwise why it doesn't. */
  remindBlocked: string | null;
}

/** Whole days from a to b (YYYY-MM-DD strings). */
export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

export function invoiceBadge(status: string, dueDate: string | null, today: string): Badge {
  if (status === 'paid') return { kind: 'paid', label: 'Paid' };
  if (status === 'void') return { kind: 'void', label: 'Cancelled' };
  if (!dueDate) return { kind: 'upcoming', label: 'No due date' };
  const days = daysBetween(today, dueDate);
  if (days === 0) return { kind: 'due_today', label: 'Due today' };
  if (days < 0) return { kind: 'overdue', label: 'Overdue', detail: `${-days} day${days === -1 ? '' : 's'} late` };
  return { kind: 'upcoming', label: days === 1 ? 'Due tomorrow' : `Due in ${days} days` };
}

export type InvoiceFilter = 'open' | 'due_today' | 'overdue' | 'paid' | 'all';

export function matchesFilter(inv: DashboardInvoice, filter: InvoiceFilter): boolean {
  switch (filter) {
    case 'open':
      return inv.badge.kind !== 'paid' && inv.badge.kind !== 'void';
    case 'due_today':
    case 'overdue':
    case 'paid':
      return inv.badge.kind === filter;
    default:
      return true;
  }
}

/**
 * Something the dispatcher can't fix alone (see the attention migration):
 *   link_parked    no payment link and no retry scheduled
 *   link_dead      the link was cancelled or expired in Razorpay
 *   cancel_failed  a paid or cancelled invoice's link is still payable
 *   refund_due     paid after cancelling, or paid more than the total
 */
export type AttentionKind = 'link_parked' | 'link_dead' | 'cancel_failed' | 'refund_due';

export interface AttentionItem {
  kind: AttentionKind;
  invoiceId: string;
  number: string;
  customerName: string;
  amountPaise: number;
  /** link_parked / cancel_failed: last error; link_dead: link status; refund_due: paid_after_cancel | overpaid */
  detail: string | null;
  since: string | null;
}
