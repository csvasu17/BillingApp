import { createHash } from 'node:crypto';
import { NextResponse, type NextRequest } from 'next/server';
import { credentialContext, openSecret } from '@/lib/crypto';
import { loadOrgCredentials, maybeRow } from '@/lib/invoices';
import { sendQueuedInvoiceMessages } from '@/lib/messaging';
import { verifyRazorpaySignature } from '@/lib/razorpay';
import { getSupabaseAdmin } from '@/lib/supabase/admin';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

/**
 * POST /api/webhooks/razorpay?t=<organizations.razorpay_webhook_token>
 *
 * Each business connects its own Razorpay account, so each has its own webhook
 * secret. The `t` token in the URL (shown on the org's settings page, to paste
 * into Razorpay Dashboard → Webhooks) tells us which secret to verify with.
 *
 * Status codes drive Razorpay's retries:
 *   2xx: done, don't retry (including duplicates and events we ignore)
 *   401/404: bad signature or unknown token
 *   500: transient failure; the DB transaction rolled back, so a retry is safe
 */
export async function POST(req: NextRequest) {
  const token = req.nextUrl.searchParams.get('t');
  const signature = req.headers.get('x-razorpay-signature');
  if (!token || !signature) return reply(400, 'missing token or signature');

  // Raw body: the signature covers these exact bytes.
  const rawBody = await req.text();
  const admin = getSupabaseAdmin();

  let org: { id: string } | null;
  let webhookSecret: string;
  try {
    org = await maybeRow<{ id: string }>(
      admin.from('organizations').select('id').eq('razorpay_webhook_token', token).maybeSingle(),
      'organization',
    );
    if (!org) return reply(404, 'unknown webhook token');
    const creds = await loadOrgCredentials(org.id);
    if (!creds?.razorpay_webhook_secret_enc) {
      // Misconfigured. 500 keeps Razorpay retrying until the secret is saved.
      console.error(`razorpay webhook: org ${org.id} has no webhook secret`);
      return reply(500, 'webhook secret not configured');
    }
    webhookSecret = openSecret(creds.razorpay_webhook_secret_enc, credentialContext(org.id, 'razorpay_webhook_secret'));
  } catch (err) {
    console.error('razorpay webhook: setup failed', err);
    return reply(500, 'temporary failure');
  }

  if (!verifyRazorpaySignature(rawBody, signature, webhookSecret)) return reply(401, 'invalid signature');

  let event: RazorpayWebhookEvent;
  try {
    event = JSON.parse(rawBody) as RazorpayWebhookEvent;
  } catch {
    return reply(400, 'invalid JSON');
  }

  // Razorpay sends the same x-razorpay-event-id on every retry of an event.
  const eventId = req.headers.get('x-razorpay-event-id') ?? `sha256:${createHash('sha256').update(rawBody).digest('hex')}`;

  // One transaction: dedupe row, payment row, invoice status (via the payments
  // trigger) and the queued WhatsApp receipt.
  const { data: result, error } = await admin.rpc('apply_razorpay_event', {
    p_org_id: org.id,
    p_event_id: eventId,
    p_payload: event,
  });
  if (error) {
    console.error(`razorpay webhook: apply_razorpay_event failed for ${eventId}`, error.message);
    return reply(500, 'processing failed');
  }
  if (result === 'unknown_link') console.warn(`razorpay webhook: ${eventId} references an unknown payment link`);

  // Send the receipt now instead of waiting for the dispatcher. This runs on
  // 'duplicate' too, in case an earlier attempt recorded the payment but the
  // send didn't happen. It never fails the webhook: the payment is already
  // committed, and a receipt still queued is picked up by the dispatcher.
  let receipt: string[] = [];
  const linkId = event.payload?.payment_link?.entity?.id;
  if (event.event === 'payment_link.paid' && linkId && (result === 'ok' || result === 'duplicate')) {
    try {
      const invoice = await maybeRow<{ id: string }>(
        admin.from('invoices').select('id').eq('org_id', org.id).eq('razorpay_payment_link_id', linkId).maybeSingle(),
        'invoice',
      );
      if (invoice) receipt = await sendQueuedInvoiceMessages(invoice.id, ['receipt']);
    } catch (err) {
      console.error('razorpay webhook: immediate receipt send failed; dispatcher will retry', err);
    }
  }

  return NextResponse.json({ received: true, result, receipt });
}

interface RazorpayWebhookEvent {
  event: string;
  account_id?: string;
  payload?: {
    payment_link?: { entity?: { id?: string; status?: string; reference_id?: string } };
    payment?: { entity?: { id?: string; amount?: number } };
  };
}

function reply(status: number, error: string) {
  return NextResponse.json({ error }, { status });
}
