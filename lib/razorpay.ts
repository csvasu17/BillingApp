import { createHmac, timingSafeEqual } from 'node:crypto';

const API_BASE = 'https://api.razorpay.com/v1';
const TIMEOUT_MS = 10_000;

export interface PaymentLink {
  id: string; // plink_...
  short_url: string;
  status: string; // created | partially_paid | paid | cancelled | expired
  amount: number;
  reference_id?: string;
}

export interface CreatePaymentLinkInput {
  amount: number; // paise
  currency: 'INR';
  accept_partial: boolean;
  reference_id: string; // unique per Razorpay account: see paymentLinkReference
  description: string;
  customer: { name: string; contact: string; email?: string };
  notify: { sms: boolean; email: boolean };
  reminder_enable: boolean;
  notes?: Record<string, string>;
  callback_url?: string;
  callback_method?: 'get';
  upi_link?: boolean;
  expire_by?: number; // unix seconds
}

export class RazorpayError extends Error {
  constructor(
    readonly httpStatus: number,
    readonly code: string | undefined,
    readonly description: string,
  ) {
    super(`Razorpay ${httpStatus}${code ? ` ${code}` : ''}: ${description}`);
    this.name = 'RazorpayError';
  }

  /** A link with this reference_id already exists (an earlier attempt succeeded). */
  get isDuplicateReference(): boolean {
    return this.httpStatus === 400 && /reference[\s_]?id/i.test(this.description) && /already|exist|duplicate/i.test(this.description);
  }
}

export function razorpayClient(keyId: string, keySecret: string) {
  const authorization = `Basic ${Buffer.from(`${keyId}:${keySecret}`).toString('base64')}`;

  async function request<T>(method: 'GET' | 'POST', path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${API_BASE}${path}`, {
      method,
      headers: { Authorization: authorization, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: 'no-store',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const json = (await res.json().catch(() => ({}))) as { error?: { code?: string; description?: string } } & T;
    if (!res.ok) throw new RazorpayError(res.status, json.error?.code, json.error?.description ?? res.statusText);
    return json;
  }

  return {
    createPaymentLink(input: CreatePaymentLinkInput): Promise<PaymentLink> {
      return request<PaymentLink>('POST', '/payment_links', input);
    },

    async findPaymentLinkByReference(referenceId: string): Promise<PaymentLink | null> {
      const res = await request<{ payment_links?: PaymentLink[] }>(
        'GET',
        `/payment_links?reference_id=${encodeURIComponent(referenceId)}`,
      );
      return res.payment_links?.find((l) => l.reference_id === referenceId) ?? null;
    },

    fetchPaymentLink(id: string): Promise<PaymentLink> {
      return request<PaymentLink>('GET', `/payment_links/${encodeURIComponent(id)}`);
    },

    /** Cheapest authenticated read. Throws RazorpayError 401 if the key pair is wrong. */
    async verifyCredentials(): Promise<void> {
      await request<unknown>('GET', '/payments?count=1');
    },

    /** Razorpay answers 400 if the link is already paid, cancelled or expired. */
    cancelPaymentLink(id: string): Promise<PaymentLink> {
      return request<PaymentLink>('POST', `/payment_links/${encodeURIComponent(id)}/cancel`);
    },
  };
}

/**
 * Razorpay signs the raw request body: X-Razorpay-Signature = hex(HMAC-SHA256(body, webhookSecret)).
 * Verify against the exact bytes received. Re-serialising parsed JSON changes them.
 */
export function verifyRazorpaySignature(rawBody: string, signature: string, webhookSecret: string): boolean {
  return sameHex(createHmac('sha256', webhookSecret).update(rawBody, 'utf8').digest('hex'), signature);
}

/**
 * reference_id for an invoice's n-th payment link. Razorpay keeps reference ids
 * unique per account even after a link is cancelled, so a replacement link (the
 * amount due changed) needs a new one: <invoice id>, <id>-r1, <id>-r2 ...
 * Same rule as private.link_reference in the link-replacement migration.
 */
export function paymentLinkReference(invoiceId: string, generation: number): string {
  return generation > 0 ? `${invoiceId}-r${generation}` : invoiceId;
}

/** Query parameters Razorpay adds to callback_url after a Payment Link is paid. */
export interface PaymentLinkCallback {
  razorpay_payment_id: string;
  razorpay_payment_link_id: string;
  razorpay_payment_link_reference_id: string;
  razorpay_payment_link_status: string;
  razorpay_signature: string;
}

/**
 * The redirect is signed with the account's key secret (not the webhook secret):
 * hex(HMAC-SHA256(link_id|reference_id|status|payment_id, keySecret)).
 * Good enough to show "payment received" to the payer. The webhook stays the
 * only thing that records a payment.
 */
export function verifyPaymentLinkCallback(cb: PaymentLinkCallback, keySecret: string): boolean {
  const message = [cb.razorpay_payment_link_id, cb.razorpay_payment_link_reference_id, cb.razorpay_payment_link_status, cb.razorpay_payment_id].join('|');
  return sameHex(createHmac('sha256', keySecret).update(message, 'utf8').digest('hex'), cb.razorpay_signature);
}

function sameHex(expectedHex: string, received: string): boolean {
  const expected = Buffer.from(expectedHex, 'utf8');
  const got = Buffer.from(received.trim(), 'utf8');
  return expected.length === got.length && timingSafeEqual(expected, got);
}
