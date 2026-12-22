// Minimal Meta WhatsApp Cloud API client: sends approved template messages
// and verifies webhook signatures.
import { createHmac, timingSafeEqual } from 'node:crypto';

type TextParam = { type: 'text'; text: string };
export type TemplateComponent =
  | { type: 'body'; parameters: TextParam[] }
  | { type: 'button'; sub_type: 'url'; index: string; parameters: TextParam[] };

// Throughput and transient platform errors. Anything else (invalid number,
// template mismatch, policy blocks) won't succeed on retry.
const RETRYABLE_CODES = new Set([1, 2, 4, 80007, 130429, 131000, 131056]);

export class WhatsAppError extends Error {
  constructor(
    readonly httpStatus: number,
    readonly code: number | undefined,
    message: string,
  ) {
    super(message);
    this.name = 'WhatsAppError';
  }

  get isRetryable(): boolean {
    return this.httpStatus >= 500 || (this.code !== undefined && RETRYABLE_CODES.has(this.code));
  }
}

export interface SendTemplateInput {
  phoneNumberId: string;
  accessToken: string;
  to: string; // E.164, with or without '+'
  template: string;
  language: string;
  components: TemplateComponent[];
  timeoutMs?: number;
}

/** Returns the wamid. A wamid means Meta accepted the message; delivery arrives later via webhook. */
export async function sendTemplateMessage(input: SendTemplateInput): Promise<string> {
  const version = process.env.WHATSAPP_GRAPH_VERSION || 'v21.0';
  const res = await fetch(`https://graph.facebook.com/${version}/${input.phoneNumberId}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${input.accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: input.to.replace(/^\+/, ''),
      type: 'template',
      template: { name: input.template, language: { code: input.language }, components: input.components },
    }),
    cache: 'no-store',
    signal: AbortSignal.timeout(input.timeoutMs ?? 8_000),
  });

  const json = (await res.json().catch(() => ({}))) as {
    messages?: { id: string }[];
    error?: { message?: string; code?: number; error_data?: { details?: string } };
  };
  const wamid = json.messages?.[0]?.id;
  if (!res.ok || !wamid) {
    const detail = json.error?.error_data?.details;
    const message = [json.error?.message ?? `HTTP ${res.status}`, detail].filter(Boolean).join(' | ');
    throw new WhatsAppError(res.status, json.error?.code, message);
  }
  return wamid;
}

export interface PhoneNumberInfo {
  display_phone_number: string;
  verified_name?: string;
}

/**
 * Reads a business phone number with the given token. Succeeds only if the
 * token has access to that number, which is the proof the settings page needs
 * before routing the number's webhooks to a business.
 */
export async function fetchPhoneNumber(phoneNumberId: string, accessToken: string): Promise<PhoneNumberInfo> {
  const version = process.env.WHATSAPP_GRAPH_VERSION || 'v21.0';
  const res = await fetch(
    `https://graph.facebook.com/${version}/${encodeURIComponent(phoneNumberId)}?fields=display_phone_number,verified_name`,
    { headers: { Authorization: `Bearer ${accessToken}` }, cache: 'no-store', signal: AbortSignal.timeout(8_000) },
  );
  const json = (await res.json().catch(() => ({}))) as Partial<PhoneNumberInfo> & { error?: { message?: string; code?: number } };
  if (!res.ok || !json.display_phone_number) {
    throw new WhatsAppError(res.status, json.error?.code, json.error?.message ?? `HTTP ${res.status}`);
  }
  return { display_phone_number: json.display_phone_number, verified_name: json.verified_name };
}

/**
 * Meta signs webhook bodies with the app secret:
 *   X-Hub-Signature-256: sha256=<hex HMAC-SHA256(raw body, app secret)>
 * Verify against the exact bytes received.
 */
export function verifyMetaSignature(rawBody: string, header: string | null, appSecret: string): boolean {
  const received = Buffer.from(header?.trim().replace(/^sha256=/i, '') ?? '', 'utf8');
  const expected = Buffer.from(createHmac('sha256', appSecret).update(rawBody, 'utf8').digest('hex'), 'utf8');
  return expected.length === received.length && timingSafeEqual(expected, received);
}
