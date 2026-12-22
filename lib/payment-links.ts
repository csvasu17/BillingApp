import 'server-only';
import { credentialContext, openSecret } from '@/lib/crypto';
import { appUrl } from '@/lib/env';
import { AppError } from '@/lib/errors';
import { loadInvoiceContext, loadOrgCredentials, maybeRow } from '@/lib/invoices';
import { paymentLinkReference, razorpayClient, RazorpayError, type PaymentLink } from '@/lib/razorpay';
import { getSupabaseAdmin } from '@/lib/supabase/admin';
import { ORGANIZATION_COLUMNS, type InvoiceRow, type OrganizationRow } from '@/lib/types';

export interface PaymentLinkResult {
  invoiceId: string;
  paymentLinkId: string;
  shortUrl: string; // Razorpay's link
  payUrl: string; // our /p/<token> redirect (what goes into WhatsApp)
  status: string;
  created: boolean; // false = an existing link was returned
}

const MIN_AMOUNT_PAISE = 100; // Razorpay minimum is Rs 1

/**
 * Creates the Razorpay Payment Link for an issued invoice and attaches it.
 * Idempotent: the invoice id (plus a generation suffix for replacement links)
 * is the Razorpay reference_id, so a retry (or a race with the dispatcher)
 * gets back the same link instead of a second one. The link charges what is
 * due now; if that later changes (a cash part payment), the dispatcher
 * replaces the link (see the link-replacement migration).
 * Attaching the link also queues the WhatsApp invoice message (see
 * attach_payment_link in the schema migration).
 *
 * Caller must have authorised access to the invoice; this uses the service role.
 */
export async function ensurePaymentLink(invoiceId: string): Promise<PaymentLinkResult> {
  const ctx = await loadInvoiceContext(invoiceId);
  if (!ctx) throw new AppError(404, 'Invoice not found');
  const { invoice, customer, org } = ctx;
  const payUrl = `${appUrl()}/p/${invoice.public_token}`;

  if (invoice.razorpay_payment_link_id) {
    const live = invoice.payment_link_status === 'created' || invoice.payment_link_status === 'partially_paid';
    const stale = invoice.link_amount_paise != null && invoice.link_amount_paise !== invoice.total_paise - invoice.amount_paid_paise;
    if (live && stale && (invoice.status === 'issued' || invoice.status === 'partially_paid')) {
      throw new AppError(409, 'The amount due changed, so a new payment link is being made. Try again in a minute.');
    }
    if (live && invoice.razorpay_short_url) {
      return {
        invoiceId,
        paymentLinkId: invoice.razorpay_payment_link_id,
        shortUrl: invoice.razorpay_short_url,
        payUrl,
        status: invoice.payment_link_status ?? 'created',
        created: false,
      };
    }
    throw new AppError(409, `Invoice already has a payment link (status: ${invoice.payment_link_status ?? 'unknown'})`);
  }

  if (invoice.status !== 'issued' && invoice.status !== 'partially_paid') {
    throw new AppError(409, invoice.status === 'draft' ? 'Issue the invoice before creating a payment link' : `Invoice is ${invoice.status}`);
  }

  const amountDue = invoice.total_paise - invoice.amount_paid_paise;
  if (amountDue < MIN_AMOUNT_PAISE) throw new AppError(409, 'Amount due is below the Rs 1 minimum for a payment link');

  const razorpay = await razorpayForOrg(org);
  const reference = paymentLinkReference(invoice.id, invoice.link_generation ?? 0);

  let link: PaymentLink;
  let created = true;
  try {
    link = await razorpay.createPaymentLink({
      amount: amountDue,
      currency: 'INR',
      accept_partial: false,
      reference_id: reference,
      description: `Invoice ${invoice.invoice_number} - ${org.name}`.slice(0, 2048),
      customer: { name: customer.name, contact: customer.phone_e164, ...(customer.email ? { email: customer.email } : {}) },
      notify: { sms: false, email: false }, // we deliver via WhatsApp
      reminder_enable: false, // our own reminder schedule
      notes: { invoice_id: invoice.id, org_id: org.id, invoice_number: invoice.invoice_number ?? '' },
      callback_url: payUrl,
      callback_method: 'get',
      ...(process.env.RAZORPAY_UPI_LINKS === 'true' ? { upi_link: true } : {}),
    });
  } catch (err) {
    if (!(err instanceof RazorpayError && err.isDuplicateReference)) {
      await recordLinkError(invoice.id, err);
      throw err;
    }
    const existing = await razorpay.findPaymentLinkByReference(reference);
    if (!existing) throw err;
    link = existing;
    created = false;
  }

  const { error } = await getSupabaseAdmin().rpc('attach_payment_link', {
    p_invoice_id: invoice.id,
    p_link_id: link.id,
    p_short_url: link.short_url,
    p_amount_paise: link.amount,
  });
  if (error) throw new Error(`attach_payment_link failed: ${error.message}`);

  return { invoiceId, paymentLinkId: link.id, shortUrl: link.short_url, payUrl, status: link.status, created };
}

const FINAL_LINK_STATUSES = new Set(['cancelled', 'expired', 'paid']);

/**
 * Cancels the Razorpay link of an invoice that was paid another way or voided,
 * so the customer can't pay it again. Returns the link's final status, which
 * is 'paid' if the customer paid it before the cancel landed.
 */
export async function cancelPaymentLink(invoice: Pick<InvoiceRow, 'org_id' | 'razorpay_payment_link_id'>): Promise<string> {
  const linkId = invoice.razorpay_payment_link_id;
  if (!linkId) throw new AppError(409, 'Invoice has no payment link');
  const org = await maybeRow<OrganizationRow>(
    getSupabaseAdmin().from('organizations').select(ORGANIZATION_COLUMNS).eq('id', invoice.org_id).maybeSingle(),
    'organization',
  );
  if (!org) throw new AppError(404, 'Organisation not found');
  const razorpay = await razorpayForOrg(org);

  let cancelError: RazorpayError;
  try {
    const link = await razorpay.cancelPaymentLink(linkId);
    if (FINAL_LINK_STATUSES.has(link.status)) return link.status;
    throw new Error(`Razorpay returned status ${link.status} after cancelling ${linkId}`);
  } catch (err) {
    if (!(err instanceof RazorpayError && err.httpStatus === 400)) throw err;
    cancelError = err;
  }
  // Refused: most likely already paid, cancelled or expired. Record what it actually is.
  const link = await razorpay.fetchPaymentLink(linkId);
  if (FINAL_LINK_STATUSES.has(link.status)) return link.status;
  throw cancelError;
}

async function razorpayForOrg(org: Pick<OrganizationRow, 'id' | 'razorpay_key_id'>) {
  const creds = await loadOrgCredentials(org.id);
  if (!org.razorpay_key_id || !creds?.razorpay_key_secret_enc) {
    throw new AppError(422, 'Razorpay is not connected for this organisation');
  }
  return razorpayClient(
    org.razorpay_key_id,
    openSecret(creds.razorpay_key_secret_enc, credentialContext(org.id, 'razorpay_key_secret')),
  );
}

/** Best effort: surface the last failure on the invoice for the dashboard. The dispatcher still retries. */
async function recordLinkError(invoiceId: string, err: unknown): Promise<void> {
  const message = err instanceof Error ? err.message : String(err);
  const { error } = await getSupabaseAdmin()
    .from('invoices')
    .update({ link_last_error: message.slice(0, 1000) })
    .eq('id', invoiceId);
  if (error) console.error('recordLinkError failed', error.message);
}
