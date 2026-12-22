import { NextResponse, type NextRequest } from 'next/server';
import { sameSecret } from '@/lib/secure-compare';
import { verifyMetaSignature } from '@/lib/whatsapp';
import { processWhatsAppWebhook, type MetaWebhookBody } from '@/lib/whatsapp-webhook';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 30;

/**
 * GET /api/webhooks/whatsapp: Meta's one-time verification when you add the
 * callback URL (Meta App > WhatsApp > Configuration). Echo hub.challenge if
 * hub.verify_token matches WHATSAPP_WEBHOOK_VERIFY_TOKEN.
 */
export function GET(req: NextRequest) {
  const params = req.nextUrl.searchParams;
  const expected = process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN;
  if (expected && params.get('hub.mode') === 'subscribe' && sameSecret(params.get('hub.verify_token') ?? '', expected)) {
    return new NextResponse(params.get('hub.challenge') ?? '', { status: 200, headers: { 'content-type': 'text/plain' } });
  }
  return NextResponse.json({ error: 'verification failed' }, { status: 403 });
}

/**
 * POST /api/webhooks/whatsapp: delivery statuses (sent/delivered/read/failed)
 * for our messages, and customer replies (STOP/START and anything else).
 *
 * Meta redelivers anything not answered 200, for up to 7 days. Both database
 * functions are idempotent, so a redelivery is safe.
 */
export async function POST(req: NextRequest) {
  const appSecret = process.env.META_APP_SECRET;
  if (!appSecret) {
    console.error('whatsapp webhook: META_APP_SECRET is not set');
    return NextResponse.json({ error: 'not configured' }, { status: 500 });
  }

  const rawBody = await req.text(); // the signature covers these exact bytes
  if (!verifyMetaSignature(rawBody, req.headers.get('x-hub-signature-256'), appSecret)) {
    return NextResponse.json({ error: 'invalid signature' }, { status: 401 });
  }

  let body: MetaWebhookBody;
  try {
    body = JSON.parse(rawBody) as MetaWebhookBody;
  } catch {
    return NextResponse.json({ error: 'invalid JSON' }, { status: 400 });
  }

  const result = await processWhatsAppWebhook(body);
  if (result.errors.length) console.error('whatsapp webhook: errors', result.errors);
  return NextResponse.json(result, { status: result.retry ? 500 : 200 });
}
