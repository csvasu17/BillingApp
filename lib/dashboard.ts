import 'server-only';
import { AppError } from '@/lib/errors';
import { isUuid, loadCurrentOrg, requireRole, type Role, type Session } from '@/lib/membership';
import { sendQueuedInvoiceMessages } from '@/lib/messaging';
import { invoiceBadge, type AttentionItem, type AttentionKind, type DashboardInvoice, type LastMessage, type Summary } from '@/lib/dashboard-shared';
import { ensurePaymentLink } from '@/lib/payment-links';
import { RazorpayError } from '@/lib/razorpay';
import { myInvitations, type MyInvitation } from '@/lib/team';
import type { ActionResult } from '@/lib/settings';
import { selectIn } from '@/lib/supabase/select-in';
import { parseCustomerCsv, type ImportProblem } from '@/lib/customer-import';

// Merchant dashboard. Everything is read through the signed-in user's client,
// so RLS limits it to their own business. Only the immediate WhatsApp send
// after a manual reminder uses the service role (inside sendQueuedInvoiceMessages).

export interface DashboardView {
  orgs: { id: string; name: string; role: Role }[];
  org: { id: string; name: string; timezone: string };
  role: Role;
  summary: Summary;
  invoices: DashboardInvoice[];
  /** More open invoices exist than were loaded. */
  truncated: boolean;
  /** How many open invoices were asked for (OPEN_LIMIT, or more after "Show more"). */
  openLimit: number;
  attention: AttentionItem[];
  /** Invitations to other businesses waiting for this user. */
  invitations: MyInvitation[];
}

interface InvoiceRecord {
  id: string;
  customer_id: string;
  invoice_number: string | null;
  status: string;
  due_date: string | null;
  total_paise: number;
  amount_paid_paise: number;
  razorpay_payment_link_id: string | null;
  paid_at: string | null;
}

interface CustomerRecord {
  id: string;
  name: string;
  wa_opt_in_at: string | null;
  wa_opted_out_at: string | null;
}

interface MessageRecord {
  invoice_id: string;
  kind: LastMessage['kind'];
  status: string;
  created_at: string;
  error_message: string | null;
}

const INVOICE_COLUMNS = 'id, customer_id, invoice_number, status, due_date, total_paise, amount_paid_paise, razorpay_payment_link_id, paid_at';
export const OPEN_LIMIT = 500;
export const MAX_OPEN_PAGES = 10;
const PAID_LIMIT = 200;
const PAID_WINDOW_DAYS = 31;
/**
 * Null when the user belongs to no business. `openLimit`: how many open
 * invoices to load, most urgent first (the page asks for more in steps of
 * OPEN_LIMIT). The totals always cover every invoice.
 */
export async function loadDashboard(session: Session, orgId?: string, now = new Date(), openLimit = OPEN_LIMIT): Promise<DashboardView | null> {
  const current = await loadCurrentOrg<{ id: string; name: string; timezone: string }>(session, 'id, name, timezone', orgId);
  if (!current) return null;
  const { org } = current;
  const db = session.supabase;

  const paidSince = new Date(now.getTime() - PAID_WINDOW_DAYS * 86_400_000).toISOString();
  const limit = Math.min(Math.max(OPEN_LIMIT, Math.floor(openLimit) || OPEN_LIMIT), OPEN_LIMIT * MAX_OPEN_PAGES);
  const [summaryRes, openRes, paidRes, attentionRes, invitations] = await Promise.all([
    db.rpc('dashboard_summary', { p_org_id: org.id }),
    db.from('invoices').select(INVOICE_COLUMNS).eq('org_id', org.id).in('status', ['issued', 'partially_paid'])
      .order('due_date', { ascending: true, nullsFirst: false }).order('id').limit(limit + 1),
    db.from('invoices').select(INVOICE_COLUMNS).eq('org_id', org.id).eq('status', 'paid').gte('paid_at', paidSince)
      .order('paid_at', { ascending: false }).limit(PAID_LIMIT),
    db.rpc('dashboard_attention', { p_org_id: org.id }),
    myInvitations(session),
  ]);
  for (const res of [summaryRes, openRes, paidRes, attentionRes]) {
    if (res.error) throw new Error(`Loading dashboard failed: ${res.error.message}`);
  }
  const summary = summaryRes.data as Summary | null;
  if (!summary) throw new AppError(404, 'Business not found.');

  const open = (openRes.data ?? []) as unknown as InvoiceRecord[];
  const truncated = open.length > limit;
  const byId = new Map<string, InvoiceRecord>();
  for (const inv of [...open.slice(0, limit), ...((paidRes.data ?? []) as unknown as InvoiceRecord[])]) byId.set(inv.id, inv);
  const invoices = [...byId.values()];

  const [customers, messages] = await Promise.all([
    selectIn<CustomerRecord>(db, 'customers', 'id, name, wa_opt_in_at, wa_opted_out_at', 'id', unique(invoices.map((i) => i.customer_id))),
    selectIn<MessageRecord>(db, 'message_logs', 'invoice_id, kind, status, created_at, error_message', 'invoice_id', invoices.map((i) => i.id), (q) =>
      q.in('kind', ['invoice', 'reminder', 'manual']).order('created_at', { ascending: false })),
  ]);
  const customerById = new Map(customers.map((c) => [c.id, c]));

  // Newest first, so the first one seen per invoice is the latest.
  const latest = new Map<string, MessageRecord>();
  const remindedToday = new Set<string>();
  for (const m of messages.sort((a, b) => b.created_at.localeCompare(a.created_at))) {
    if (!latest.has(m.invoice_id)) latest.set(m.invoice_id, m);
    if ((m.kind === 'reminder' || m.kind === 'manual') && m.status !== 'failed' && m.status !== 'skipped' && dateIn(m.created_at, org.timezone) === summary.today) {
      remindedToday.add(m.invoice_id);
    }
  }

  const rows: DashboardInvoice[] = invoices.map((inv) => {
    const customer = customerById.get(inv.customer_id);
    const last = latest.get(inv.id);
    return {
      id: inv.id,
      number: inv.invoice_number ?? '-',
      customerId: inv.customer_id,
      customerName: customer?.name ?? 'Unknown customer',
      consentMissing: Boolean(customer && !customer.wa_opt_in_at && !customer.wa_opted_out_at),
      totalPaise: inv.total_paise,
      paidPaise: inv.amount_paid_paise,
      duePaise: Math.max(0, inv.total_paise - inv.amount_paid_paise),
      dueDate: inv.due_date,
      badge: invoiceBadge(inv.status, inv.due_date, summary.today),
      partPaid: inv.status === 'partially_paid',
      lastMessage: last ? { kind: last.kind, status: last.status, at: last.created_at, error: last.error_message } : null,
      remindBlocked: remindBlockedReason(inv, customer, remindedToday.has(inv.id)),
    };
  });
  rows.sort(byUrgency);

  return {
    orgs: current.orgs,
    org,
    role: current.role,
    summary,
    invoices: rows,
    truncated,
    openLimit: limit,
    attention: toAttention(attentionRes.data),
    invitations,
  };
}

/** Same checks as public.send_manual_reminder, so the button state matches what the server will do. */
export function remindBlockedReason(
  inv: Pick<InvoiceRecord, 'status' | 'razorpay_payment_link_id'>,
  customer: Pick<CustomerRecord, 'wa_opt_in_at' | 'wa_opted_out_at'> | undefined,
  remindedToday: boolean,
): string | null {
  if (inv.status !== 'issued' && inv.status !== 'partially_paid') return inv.status === 'paid' ? 'Already paid' : 'Not open';
  if (!inv.razorpay_payment_link_id) return 'Payment link not ready yet';
  if (!customer) return 'Customer not found';
  if (customer.wa_opted_out_at) return 'Customer replied STOP';
  if (!customer.wa_opt_in_at) return 'No WhatsApp consent recorded';
  if (remindedToday) return 'Already reminded today';
  return null;
}

// Overdue (most late first), due today, upcoming (soonest first), then paid (newest first).
function byUrgency(a: DashboardInvoice, b: DashboardInvoice): number {
  const rank = { overdue: 0, due_today: 1, upcoming: 2, paid: 3, void: 4 } as const;
  const r = rank[a.badge.kind] - rank[b.badge.kind];
  if (r) return r;
  if (a.badge.kind === 'paid') return 0;
  return (a.dueDate ?? '9999').localeCompare(b.dueDate ?? '9999');
}

// ---- manual reminder ----------------------------------------------------------------

const REMINDER_REFUSALS: Record<string, string> = {
  not_open: 'This invoice is already paid or cancelled.',
  no_link: 'The payment link isn’t ready yet. Try again in a minute.',
  opted_out: 'This customer replied STOP, so they can’t be messaged.',
  no_opt_in: 'There’s no WhatsApp consent recorded for this customer.',
  duplicate: 'This customer already got a reminder for this invoice today.',
};

/** Queues a reminder through the database (which enforces every rule), then sends it now. */
export async function sendReminder(session: Session, invoiceId: string): Promise<ActionResult> {
  if (!isUuid(invoiceId)) throw new AppError(400, 'Missing invoice id.');
  const { data, error } = await session.supabase.rpc('send_manual_reminder', { p_invoice_id: invoiceId });
  if (error) {
    if (error.code === '42501') throw new AppError(404, 'Invoice not found.');
    throw new Error(`send_manual_reminder failed: ${error.message}`);
  }
  const result = (data as { result?: string } | null)?.result ?? '';
  if (result !== 'queued') return { ok: false, message: REMINDER_REFUSALS[result] ?? 'The reminder couldn’t be sent.' };

  let outcomes: string[] = [];
  try {
    outcomes = await sendQueuedInvoiceMessages(invoiceId, ['manual']);
  } catch (err) {
    console.error('dashboard: immediate reminder send failed; dispatcher will retry', err);
  }
  if (outcomes.includes('accepted')) return { ok: true, message: 'Reminder sent on WhatsApp.' };
  if (outcomes.includes('failed')) return { ok: false, message: 'WhatsApp didn’t accept the message. The reason is in the message log.' };
  if (outcomes.includes('skipped')) return { ok: false, message: 'The reminder was skipped: the invoice or the customer changed just now.' };
  return { ok: true, message: 'Reminder queued. It will go out within a minute.' };
}

// ---- WhatsApp consent ------------------------------------------------------------------

/**
 * Records that a customer agreed to WhatsApp messages (told the business in
 * person, on a form, on the phone). Any member may, as with CSV import. Never
 * overrides a STOP: only a new "START" from the customer on WhatsApp undoes that.
 * Goes through the user's session, so RLS keeps it inside their business.
 */
export async function recordWhatsAppConsent(session: Session, customerId: string): Promise<ActionResult> {
  if (!isUuid(customerId)) throw new AppError(400, 'Missing customer id.');
  const { data, error } = await session.supabase
    .from('customers')
    .update({ wa_opt_in_at: new Date().toISOString(), wa_opt_in_source: 'dashboard' })
    .eq('id', customerId)
    .is('wa_opt_in_at', null)
    .is('wa_opted_out_at', null)
    .select('id');
  if (error) throw new Error(`Recording WhatsApp consent failed: ${error.message}`);
  if (data?.length) return { ok: true, message: 'Consent recorded. You can send WhatsApp reminders now.' };

  // Nothing changed: find out why, still through RLS.
  const { data: row, error: readError } = await session.supabase
    .from('customers').select('wa_opt_in_at, wa_opted_out_at').eq('id', customerId).maybeSingle();
  if (readError) throw new Error(`Reading customer failed: ${readError.message}`);
  const c = row as { wa_opt_in_at: string | null; wa_opted_out_at: string | null } | null;
  if (!c) throw new AppError(404, 'Customer not found.');
  if (c.wa_opted_out_at) return { ok: false, message: 'This customer replied STOP. Only they can turn messages back on, by replying START.' };
  return { ok: true, message: 'Consent was already recorded.' };
}

// ---- helpers -------------------------------------------------------------------------

const unique = (xs: string[]) => [...new Set(xs)];

function dateIn(iso: string, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));
  } catch {
    return iso.slice(0, 10);
  }
}

// ---- customer CSV import ---------------------------------------------------------------

export interface ImportResult extends ActionResult {
  imported: number;
  skipped: ImportProblem[];
}

const INSERT_BATCH = 500;

/**
 * Parses the CSV (again; the browser's preview isn't trusted), skips rows
 * that are already customers (same phone and name), and inserts the rest
 * through the user's session, so RLS decides which business they land in.
 * Any member of the business can import.
 */
export async function importCustomers(session: Session, orgId: string, csv: string): Promise<ImportResult> {
  await requireRole(session, orgId, ['owner', 'admin', 'staff']);
  const parsed = parseCustomerCsv(csv);
  if (parsed.fatal) return { ok: false, message: parsed.fatal, imported: 0, skipped: [] };

  const existing = await selectIn<{ phone_e164: string; name: string }>(
    session.supabase, 'customers', 'phone_e164, name', 'phone_e164',
    unique(parsed.customers.map((c) => c.phone_e164)), (q) => q.eq('org_id', orgId),
  );
  const known = new Set(existing.map((c) => `${c.phone_e164}|${c.name.trim().toLowerCase()}`));
  const skipped = [...parsed.problems];
  const fresh = parsed.customers.filter((c) => {
    if (!known.has(`${c.phone_e164}|${c.name.toLowerCase()}`)) return true;
    skipped.push({ line: c.line, message: 'already a customer (same name and phone)' });
    return false;
  });
  skipped.sort((a, b) => a.line - b.line);

  const consentAt = new Date().toISOString();
  let imported = 0;
  for (let i = 0; i < fresh.length; i += INSERT_BATCH) {
    const batch = fresh.slice(i, i + INSERT_BATCH);
    const { data, error } = await session.supabase
      .from('customers')
      .insert(batch.map((c) => ({
        org_id: orgId,
        name: c.name,
        phone_e164: c.phone_e164,
        email: c.email,
        gstin: c.gstin,
        state_code: c.state_code,
        billing_address: c.billing_address,
        wa_opt_in_at: c.opt_in ? consentAt : null,
        wa_opt_in_source: c.opt_in ? 'import' : null,
      })))
      .select('id');
    if (error) {
      console.error('dashboard: customer import batch failed', error.message);
      const message = `Imported ${imported} customer${imported === 1 ? '' : 's'}, then stopped at line ${batch[0]!.line} because the database refused a row. Nothing after that was imported.`;
      return { ok: false, message, imported, skipped };
    }
    imported += data?.length ?? 0;
  }

  const noConsent = fresh.filter((c) => !c.opt_in).length;
  const parts = [`Imported ${imported} customer${imported === 1 ? '' : 's'}.`];
  if (skipped.length) parts.push(`Skipped ${skipped.length} row${skipped.length === 1 ? '' : 's'}.`);
  if (noConsent) parts.push(`${noConsent} ha${noConsent === 1 ? 's' : 've'} no WhatsApp consent, so they won’t get messages until it’s recorded.`);
  // Nothing new because everything is already there is fine; nothing usable at all is not.
  return { ok: imported > 0 || parsed.problems.length === 0, message: parts.join(' '), imported, skipped };
}

// ---- needs attention ---------------------------------------------------------------------

const ATTENTION_KINDS = new Set<AttentionKind>(['link_parked', 'link_dead', 'cancel_failed', 'refund_due']);

function toAttention(data: unknown): AttentionItem[] {
  const rows = (Array.isArray(data) ? data : []) as {
    kind: string; invoice_id: string; invoice_number: string | null; customer_name: string | null;
    amount_paise: number | null; detail: string | null; since: string | null;
  }[];
  return rows
    .filter((r) => ATTENTION_KINDS.has(r.kind as AttentionKind))
    .map((r) => ({
      kind: r.kind as AttentionKind,
      invoiceId: r.invoice_id,
      number: r.invoice_number ?? '-',
      customerName: r.customer_name ?? 'Unknown customer',
      amountPaise: Number(r.amount_paise) || 0,
      detail: r.detail,
      since: r.since,
    }));
}

/**
 * "Try again" on a payment-link problem. The database re-queues it (any member
 * may); for a new link we also try straight away so the answer is immediate.
 */
export async function retryPaymentLink(session: Session, invoiceId: string): Promise<ActionResult> {
  if (!isUuid(invoiceId)) throw new AppError(400, 'Missing invoice id.');
  const { data, error } = await session.supabase.rpc('retry_payment_link', { p_invoice_id: invoiceId });
  if (error) {
    if (error.code === '42501') throw new AppError(404, 'Invoice not found.');
    throw new Error(`retry_payment_link failed: ${error.message}`);
  }
  switch (data as string) {
    case 'cancel_queued':
      return { ok: true, message: 'Cancelling the payment link again. This takes about a minute.' };
    case 'already_queued':
      return { ok: true, message: 'A payment link is already on its way. It usually takes a minute.' };
    case 'nothing_to_do':
      return { ok: true, message: 'Nothing to fix: this invoice is fine now.' };
  }

  // link_queued. The membership check above is the authorisation; this uses the service role.
  try {
    await ensurePaymentLink(invoiceId);
    return { ok: true, message: 'Payment link created. The customer gets it on WhatsApp within a minute.' };
  } catch (err) {
    if (err instanceof AppError && err.status === 422) {
      return { ok: false, message: 'Razorpay isn’t connected for this business. Connect it in Settings and every waiting invoice is retried.' };
    }
    if (err instanceof RazorpayError) {
      return { ok: false, message: `Razorpay refused: ${err.description}. We’ll keep retrying for a while.` };
    }
    if (err instanceof AppError) return { ok: false, message: err.message };
    console.error('dashboard: immediate link creation failed; dispatcher will retry', err);
    return { ok: true, message: 'Queued. The payment link will be created within a few minutes.' };
  }
}

/** Owners and admins, once the money has been returned (Razorpay Dashboard, or cash). */
export async function markRefundSettled(session: Session, invoiceId: string, note: string): Promise<ActionResult> {
  if (!isUuid(invoiceId)) throw new AppError(400, 'Missing invoice id.');
  const { data, error } = await session.supabase.rpc('mark_refund_settled', { p_invoice_id: invoiceId, p_note: note.slice(0, 500) || null });
  if (error) {
    if (error.code === '42501') return { ok: false, message: 'Only owners and admins can mark a refund as done.' };
    if (error.code === '22023') return { ok: false, message: 'There’s nothing to refund on this invoice.' };
    throw new Error(`mark_refund_settled failed: ${error.message}`);
  }
  return { ok: true, message: data ? 'Marked as refunded.' : 'This refund was already marked as done.' };
}
