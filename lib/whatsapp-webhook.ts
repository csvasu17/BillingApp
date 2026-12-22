import 'server-only';
import { getSupabaseAdmin } from '@/lib/supabase/admin';

// Shapes of the parts of Meta's webhook payload we use.
// https://developers.facebook.com/docs/whatsapp/cloud-api/webhooks/components
export interface MetaWebhookBody {
  object?: string;
  entry?: { id?: string; changes?: { field?: string; value?: MetaChangeValue }[] }[];
}
interface MetaChangeValue {
  metadata?: { display_phone_number?: string; phone_number_id?: string };
  statuses?: MetaStatus[];
  messages?: MetaInboundMessage[];
}
interface MetaStatus {
  id?: string; // wamid of our outbound message
  status?: string; // sent | delivered | read | failed
  timestamp?: string; // unix seconds
  errors?: { code?: number; title?: string; message?: string; error_data?: { details?: string } }[];
  pricing?: { category?: string };
}
interface MetaInboundMessage {
  id?: string;
  from?: string;
  timestamp?: string;
  type?: string;
  text?: { body?: string };
  button?: { text?: string };
  interactive?: { button_reply?: { title?: string }; list_reply?: { title?: string } };
  context?: { id?: string };
}

// A status for a wamid we haven't stored yet usually means the webhook beat
// our own write of the wamid. Ask Meta to redeliver while it's this fresh;
// after that the message wasn't sent by us, so drop it.
const UNKNOWN_WAMID_RETRY_SECONDS = 600;

export interface WhatsAppWebhookResult {
  statuses: { applied: number; unknown: number };
  inbound: { optOut: number; optIn: number; messages: number; unmatched: number };
  /** True if Meta should redeliver (database error, or a fresh status for an unknown wamid). */
  retry: boolean;
  errors: string[];
}

export async function processWhatsAppWebhook(body: MetaWebhookBody, now = Date.now()): Promise<WhatsAppWebhookResult> {
  const result: WhatsAppWebhookResult = {
    statuses: { applied: 0, unknown: 0 },
    inbound: { optOut: 0, optIn: 0, messages: 0, unmatched: 0 },
    retry: false,
    errors: [],
  };
  if (body.object !== 'whatsapp_business_account') return result;
  const admin = getSupabaseAdmin();
  const platformNumberId = process.env.WHATSAPP_PHONE_NUMBER_ID;

  for (const change of (body.entry ?? []).flatMap((e) => e.changes ?? [])) {
    if (change.field !== 'messages' || !change.value) continue;
    const { metadata, statuses = [], messages = [] } = change.value;

    for (const s of statuses) {
      if (!s.id || !s.status) continue;
      const tsSeconds = Number(s.timestamp) || Math.floor(now / 1000);
      const err = s.errors?.[0];
      const { data: known, error } = await admin.rpc('apply_wa_status', {
        p_wa_message_id: s.id,
        p_status: s.status,
        p_ts: new Date(tsSeconds * 1000).toISOString(),
        p_error_code: err?.code ?? null,
        p_error: err ? [err.title ?? err.message, err.error_data?.details].filter(Boolean).join(': ').slice(0, 1000) || null : null,
        p_pricing_category: s.pricing?.category ?? null,
      });
      if (error) {
        result.errors.push(`apply_wa_status ${s.id}: ${error.message}`);
        result.retry = true;
      } else if (known) {
        result.statuses.applied++;
      } else {
        result.statuses.unknown++;
        if (now / 1000 - tsSeconds < UNKNOWN_WAMID_RETRY_SECONDS) result.retry = true;
      }
    }

    for (const m of messages) {
      if (!m.id || !m.from || !metadata?.phone_number_id) continue;
      const text = m.text?.body ?? m.button?.text ?? m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title ?? null;
      const { data, error } = await admin.rpc('apply_wa_inbound', {
        p_phone_number_id: metadata.phone_number_id,
        p_is_platform: metadata.phone_number_id === platformNumberId,
        p_from: m.from,
        p_wamid: m.id,
        p_ts: new Date((Number(m.timestamp) || Math.floor(now / 1000)) * 1000).toISOString(),
        p_text: text,
        p_context_wamid: m.context?.id ?? null,
        p_payload: m,
      });
      if (error) {
        result.errors.push(`apply_wa_inbound ${m.id}: ${error.message}`);
        result.retry = true;
        continue;
      }
      const { action, customers } = data as { action: string; customers: number };
      if (!customers) result.inbound.unmatched++;
      else if (action === 'opt_out') result.inbound.optOut++;
      else if (action === 'opt_in') result.inbound.optIn++;
      else result.inbound.messages++;
    }
  }
  return result;
}
