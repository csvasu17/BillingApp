import 'server-only';
import { credentialContext, openSecret } from '@/lib/crypto';
import { requireEnv } from '@/lib/env';
import { loadInvoiceContext, loadOrgCredentials } from '@/lib/invoices';
import { getSupabaseAdmin } from '@/lib/supabase/admin';
import type { MessageKind, MessageLogRow, OrganizationRow } from '@/lib/types';
import { sendTemplateMessage, WhatsAppError } from '@/lib/whatsapp';
import { buildTemplateComponents } from '@/lib/whatsapp-templates';

const MAX_ATTEMPTS = 5;
const backoffSeconds = (attempt: number) => Math.min(3600, 60 * 2 ** Math.max(0, attempt - 1));

export type SendOutcome = 'accepted' | 'retrying' | 'failed' | 'skipped';

/** A problem that retrying won't fix (bad config, unknown template). */
class PermanentSendError extends Error {}

/**
 * Claims this invoice's queued messages (e.g. the receipt the payment trigger
 * just queued) and sends them now. SKIP LOCKED in the claim means the
 * every-minute dispatcher can't pick up the same row concurrently.
 */
export async function sendQueuedInvoiceMessages(invoiceId: string, kinds: MessageKind[]): Promise<SendOutcome[]> {
  const { data, error } = await getSupabaseAdmin().rpc('claim_invoice_messages', {
    p_invoice_id: invoiceId,
    p_kinds: kinds,
  });
  if (error) throw new Error(`claim_invoice_messages failed: ${error.message}`);
  const outcomes: SendOutcome[] = [];
  for (const message of (data ?? []) as MessageLogRow[]) outcomes.push(await sendClaimedMessage(message));
  return outcomes;
}

/**
 * Sends one message already claimed (status 'sending'). Always leaves the row
 * in a final or retryable state. Shared by the webhook and the dispatcher.
 */
export async function sendClaimedMessage(message: MessageLogRow): Promise<SendOutcome> {
  // Phase 1: prepare. Nothing has gone to Meta yet, so any failure is safe to retry.
  let prepared: { to: string; phoneNumberId: string; accessToken: string; components: NonNullable<ReturnType<typeof buildTemplateComponents>> };
  try {
    if (!message.invoice_id || !message.template_name) throw new PermanentSendError('Not an invoice template message');
    const ctx = await loadInvoiceContext(message.invoice_id);
    if (!ctx) throw new PermanentSendError('Invoice no longer exists');
    const { invoice, customer, org } = ctx;

    // Re-check at send time: things change between queueing and sending.
    if (customer.wa_opted_out_at) return await skip(message, 'customer opted out');
    if (!customer.wa_opt_in_at) return await skip(message, 'no WhatsApp opt-in recorded');
    const relevant = message.kind === 'receipt' ? invoice.status === 'paid' : invoice.status === 'issued' || invoice.status === 'partially_paid';
    if (!relevant) return await skip(message, `invoice is ${invoice.status}`);

    const components = buildTemplateComponents(message.template_name, ctx);
    if (!components) throw new PermanentSendError(`Unknown template ${message.template_name}`);
    prepared = { to: customer.phone_e164, components, ...(await resolveSender(org)) };
  } catch (err) {
    const permanent = err instanceof PermanentSendError || message.attempt_count >= MAX_ATTEMPTS;
    await complete(message.id, {
      error: `prepare failed: ${errorText(err)}`,
      retryInSeconds: permanent ? null : backoffSeconds(message.attempt_count),
    });
    return permanent ? 'failed' : 'retrying';
  }

  // Phase 2: send.
  try {
    const wamid = await sendTemplateMessage({
      phoneNumberId: prepared.phoneNumberId,
      accessToken: prepared.accessToken,
      to: prepared.to,
      template: message.template_name!,
      language: message.template_lang,
      components: prepared.components,
    });
    await complete(message.id, { wamid });
    return 'accepted';
  } catch (err) {
    if (err instanceof WhatsAppError) {
      // Meta answered with an error, so nothing was sent.
      const retry = err.isRetryable && message.attempt_count < MAX_ATTEMPTS;
      await complete(message.id, {
        code: err.code ?? null,
        error: err.message,
        retryInSeconds: retry ? backoffSeconds(message.attempt_count) : null,
      });
      return retry ? 'retrying' : 'failed';
    }
    // Timeout or connection drop: Meta may already have sent it, and the API
    // has no idempotency key, so don't auto-retry. Staff can resend from the UI.
    await complete(message.id, { error: `send outcome unknown: ${errorText(err)}` });
    return 'failed';
  }
}

async function resolveSender(org: OrganizationRow): Promise<{ phoneNumberId: string; accessToken: string }> {
  if (!org.wa_phone_number_id) {
    return { phoneNumberId: requireEnv('WHATSAPP_PHONE_NUMBER_ID'), accessToken: requireEnv('WHATSAPP_ACCESS_TOKEN') };
  }
  const creds = await loadOrgCredentials(org.id);
  if (!creds?.wa_access_token_enc) throw new PermanentSendError('Org WhatsApp number is set but its access token is missing');
  return {
    phoneNumberId: org.wa_phone_number_id,
    accessToken: openSecret(creds.wa_access_token_enc, credentialContext(org.id, 'wa_access_token')),
  };
}

async function skip(message: MessageLogRow, reason: string): Promise<SendOutcome> {
  const { error } = await getSupabaseAdmin()
    .from('message_logs')
    .update({ status: 'skipped', error_message: reason, locked_until: null })
    .eq('id', message.id)
    .eq('status', 'sending');
  if (error) throw new Error(`skip failed: ${error.message}`);
  return 'skipped';
}

async function complete(
  id: string,
  result: { wamid?: string; code?: number | null; error?: string; retryInSeconds?: number | null },
): Promise<void> {
  const params = {
    p_id: id,
    p_wa_message_id: result.wamid ?? null,
    p_error_code: result.code ?? null,
    p_error: result.error?.slice(0, 1000) ?? null,
    p_retry_in_seconds: result.retryInSeconds ?? null,
  };
  // One retry: losing a wamid after Meta accepted the message would leave the
  // row stuck in 'sending' and break status tracking.
  for (let attempt = 1; ; attempt++) {
    const { error } = await getSupabaseAdmin().rpc('complete_outbound_message', params);
    if (!error) return;
    if (attempt >= 2) throw new Error(`complete_outbound_message failed: ${error.message}`);
  }
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
