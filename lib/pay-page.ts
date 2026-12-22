import 'server-only';
import { credentialContext, openSecret } from '@/lib/crypto';
import { loadOrgCredentials, maybeRow } from '@/lib/invoices';
import { paymentLinkReference, verifyPaymentLinkCallback, type PaymentLinkCallback } from '@/lib/razorpay';
import { getSupabaseAdmin } from '@/lib/supabase/admin';
import type { InvoiceStatus } from '@/lib/types';

// Public page behind the WhatsApp button: https://<app>/p/<public_token>.
// No login. The token (128 random bits) is the only credential, so the page
// shows what a printed invoice would and nothing more: no phone, email,
// address of the customer, and no other invoices.

/**
 * pay         open invoice with a live Razorpay link: show the Pay button
 * confirming  Razorpay says paid (signed redirect, or link status) but the webhook
 *             hasn't marked the invoice paid yet
 * preparing   issued moments ago, or the amount due changed and the link is
 *             being replaced; the dispatcher hasn't made the new link yet
 * unavailable link expired, was cancelled, or couldn't be created
 * paid, void  final
 */
export type PayState = 'pay' | 'confirming' | 'preparing' | 'unavailable' | 'paid' | 'void';

export interface PayPageInvoice {
  id: string;
  org_id: string;
  status: InvoiceStatus;
  invoice_number: string | null;
  issue_date: string | null;
  due_date: string | null;
  bill_to_name: string | null; // only these two fields of the bill_to snapshot are read
  bill_to_gstin: string | null;
  subtotal_paise: number;
  cgst_paise: number;
  sgst_paise: number;
  igst_paise: number;
  total_paise: number;
  amount_paid_paise: number;
  razorpay_payment_link_id: string | null;
  razorpay_short_url: string | null;
  payment_link_status: string | null;
  link_amount_paise: number | null;
  link_generation: number;
  paid_at: string | null;
}

export interface PayPageOrg {
  name: string;
  legal_name: string | null;
  gstin: string | null;
  address: string | null;
  timezone: string;
  razorpay_key_id: string | null;
}

export interface PayPageItem {
  description: string;
  hsn_sac: string | null;
  quantity: number | string; // numeric(10,2)
  unit_price_paise: number;
  gst_rate: number | string;
  amount_paise: number;
}

export interface PayPage {
  state: PayState;
  invoice: PayPageInvoice;
  org: PayPageOrg;
  items: PayPageItem[];
  amountDuePaise: number;
  /** Razorpay link, only in state 'pay'. */
  payUrl: string | null;
  overdue: boolean;
}

const INVOICE_COLUMNS =
  'id, org_id, status, invoice_number, issue_date, due_date, bill_to_name:bill_to->>name, bill_to_gstin:bill_to->>gstin, subtotal_paise, cgst_paise, sgst_paise, ' +
  'igst_paise, total_paise, amount_paid_paise, razorpay_payment_link_id, razorpay_short_url, payment_link_status, link_amount_paise, link_generation, paid_at';
const ORG_COLUMNS = 'name, legal_name, gstin, address, timezone, razorpay_key_id';
const ITEM_COLUMNS = 'description, hsn_sac, quantity, unit_price_paise, gst_rate, amount_paise';

// Default tokens are 32 hex chars. Anything outside this shape can't be one,
// so it is turned away before reaching the database.
const TOKEN = /^[A-Za-z0-9_-]{8,128}$/;
const LIVE_LINK = new Set(['created', 'partially_paid']);

type SearchParams = Record<string, string | string[] | undefined>;

/** Null = no such invoice (or a draft), which the page turns into a 404. */
export async function loadPayPage(token: string, searchParams: SearchParams = {}): Promise<PayPage | null> {
  if (!TOKEN.test(token)) return null;
  const admin = getSupabaseAdmin();

  const invoice = await maybeRow<PayPageInvoice>(
    admin.from('invoices').select(INVOICE_COLUMNS).eq('public_token', token).maybeSingle(),
    'invoice',
  );
  if (!invoice || invoice.status === 'draft') return null;

  const [org, items] = await Promise.all([
    maybeRow<PayPageOrg>(admin.from('organizations').select(ORG_COLUMNS).eq('id', invoice.org_id).maybeSingle(), 'organization'),
    loadItems(invoice.id),
  ]);
  if (!org) throw new Error(`Invoice ${invoice.id} references a missing organisation`);

  let state = basePayState(invoice);
  const callback = readCallback(searchParams);
  if (callback && (state === 'pay' || state === 'preparing' || state === 'unavailable') && (await callbackIsGenuine(callback, invoice, org))) {
    state = 'confirming';
  }

  const amountDuePaise = Math.max(0, invoice.total_paise - invoice.amount_paid_paise);
  return {
    state,
    invoice,
    org,
    items,
    amountDuePaise,
    payUrl: state === 'pay' ? invoice.razorpay_short_url : null,
    overdue: (state === 'pay' || state === 'unavailable') && invoice.due_date !== null && invoice.due_date < todayIn(org.timezone),
  };
}

/** What the invoice row alone says, before looking at any Razorpay redirect. */
export function basePayState(
  invoice: Pick<PayPageInvoice, 'status' | 'razorpay_payment_link_id' | 'razorpay_short_url' | 'payment_link_status' | 'link_amount_paise' | 'total_paise' | 'amount_paid_paise'>,
): PayState {
  if (invoice.status === 'void') return 'void';
  if (invoice.status === 'paid') return 'paid';
  if (!invoice.razorpay_payment_link_id) return 'preparing';
  if (invoice.payment_link_status === 'paid') return 'confirming'; // webhook is mid-flight
  // A cash part payment changed what's due: the old link asks for too much and is being swapped
  // (an open invoice's link is only ever cancelled for this reason).
  if (invoice.link_amount_paise != null && invoice.link_amount_paise !== invoice.total_paise - invoice.amount_paid_paise) return 'preparing';
  if (LIVE_LINK.has(invoice.payment_link_status ?? '') && invoice.razorpay_short_url) return 'pay';
  return 'unavailable';
}

async function loadItems(invoiceId: string): Promise<PayPageItem[]> {
  const { data, error } = await getSupabaseAdmin()
    .from('invoice_items')
    .select(ITEM_COLUMNS)
    .eq('invoice_id', invoiceId)
    .order('sort_order', { ascending: true });
  if (error) throw new Error(`Loading invoice items failed: ${error.message}`);
  return (data ?? []) as unknown as PayPageItem[];
}

const CALLBACK_KEYS = [
  'razorpay_payment_id',
  'razorpay_payment_link_id',
  'razorpay_payment_link_reference_id',
  'razorpay_payment_link_status',
  'razorpay_signature',
] as const;

function readCallback(sp: SearchParams): PaymentLinkCallback | null {
  const out: Partial<Record<(typeof CALLBACK_KEYS)[number], string>> = {};
  for (const key of CALLBACK_KEYS) {
    const v = sp[key];
    if (typeof v !== 'string' || v.length === 0 || v.length > 200) return null;
    out[key] = v;
  }
  return out as PaymentLinkCallback;
}

/** A redirect for this invoice's link, saying paid, signed with this org's key secret. */
async function callbackIsGenuine(cb: PaymentLinkCallback, invoice: PayPageInvoice, org: PayPageOrg): Promise<boolean> {
  if (cb.razorpay_payment_link_status !== 'paid') return false;
  if (cb.razorpay_payment_link_reference_id !== paymentLinkReference(invoice.id, invoice.link_generation ?? 0)) return false;
  if (invoice.razorpay_payment_link_id && cb.razorpay_payment_link_id !== invoice.razorpay_payment_link_id) return false;
  if (!org.razorpay_key_id) return false;
  try {
    const creds = await loadOrgCredentials(invoice.org_id);
    if (!creds?.razorpay_key_secret_enc) return false;
    const keySecret = openSecret(creds.razorpay_key_secret_enc, credentialContext(invoice.org_id, 'razorpay_key_secret'));
    return verifyPaymentLinkCallback(cb, keySecret);
  } catch (err) {
    // Showing the normal page is a safe fallback; the webhook still records the payment.
    console.error('pay page: could not verify Razorpay redirect', err instanceof Error ? err.message : err);
    return false;
  }
}

/** YYYY-MM-DD in the business's timezone. */
export function todayIn(timeZone: string, now = new Date()): string {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  } catch {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  }
}
