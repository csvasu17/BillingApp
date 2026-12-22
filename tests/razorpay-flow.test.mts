// End-to-end tests for both routes with every external service faked at the
// fetch layer: PostgREST (Supabase), Razorpay API and Meta Graph API.
// Run: npm test   (tsx --conditions=react-server, so 'server-only' resolves)

import { createHmac, randomBytes } from 'node:crypto';
import { after, beforeEach, describe, test } from 'node:test';
import assert from 'node:assert/strict';

// ---- env (before any app module loads) -------------------------------------
process.env.APP_URL = 'https://app.test';
process.env.NEXT_PUBLIC_SUPABASE_URL = 'http://supabase.test';
process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY = 'anon';
process.env.SUPABASE_SERVICE_ROLE_KEY = 'service';
process.env.CREDENTIALS_ENCRYPTION_KEY = randomBytes(32).toString('base64');
process.env.WHATSAPP_PHONE_NUMBER_ID = 'PNID';
process.env.WHATSAPP_ACCESS_TOKEN = 'WA_TOKEN';
process.env.RAZORPAY_UPI_LINKS = 'true';
process.env.CRON_SECRET = 'cron_test';
process.env.META_APP_SECRET = 'meta_secret';
process.env.WHATSAPP_WEBHOOK_VERIFY_TOKEN = 'verify_me';

// ---- fake backends -----------------------------------------------------------
type Row = Record<string, unknown>;
type Call = { method: string; url: URL; body: any; headers: Headers; cache: RequestCache };
const ORG = '11111111-1111-1111-1111-111111111111';
const INV = '22222222-2222-2222-2222-222222222222';
const CUST = '33333333-3333-3333-3333-333333333333';
const MSG = '44444444-4444-4444-4444-444444444444';
const WEBHOOK_SECRET = 'whsec_test';
const KEY_SECRET = 'rzp_secret_test';

let db: Record<string, Row[]>;
let calls: Call[];
let rpcOverride: Record<string, (args: any) => Response | undefined> = {};
let metaMode: 'ok' | 'rate_limited' | 'network' | 'bad_token' = 'ok';
let razorpayMode: 'ok' | 'duplicate' | 'already_paid' | 'server_error' | 'unauthorized' = 'ok';

const json = (status: number, body: unknown) =>
  new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function filterRows(rows: Row[], params: URLSearchParams): Row[] {
  // eq., is.null and in.(...) are applied; other operators (gte, order, limit) are ignored.
  return rows.filter((r) =>
    [...params].every(([k, v]) => {
      if (k === 'select') return true;
      if (v === 'is.null') return r[k] === null || r[k] === undefined;
      if (v.startsWith('eq.')) return String(r[k]) === v.slice(3);
      if (v.startsWith('in.(')) return v.slice(4, -1).split(',').map((s) => s.replace(/^"|"$/g, '')).includes(String(r[k]));
      return true;
    }),
  );
}

async function fakeFetch(input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> {
  const req = new Request(input, init);
  const url = new URL(req.url);
  const text = await req.text();
  const body = text ? JSON.parse(text) : undefined;
  calls.push({ method: req.method, url, body, headers: req.headers, cache: req.cache });

  if (url.host === 'supabase.test' && url.pathname.startsWith('/auth/v1/')) {
    const route = url.pathname.slice('/auth/v1/'.length);
    if (route === 'user') {
      const sub = jwtSub(req.headers.get('authorization'));
      return sub ? json(200, { id: sub, aud: 'authenticated', role: 'authenticated', email: `${sub}@example.test` }) : json(401, { code: 'bad_jwt', msg: 'invalid JWT' });
    }
    if (route === 'otp') {
      return String(body?.email).startsWith('busy') ? json(429, { code: 'over_email_send_rate_limit', msg: 'email rate limit exceeded' }) : json(200, {});
    }
    if (route === 'verify') {
      const ok = body?.token === '123456' || body?.token_hash === 'goodhash_0123456789';
      return ok ? json(200, authSession('user-new')) : json(403, { code: 'otp_expired', msg: 'Token has expired or is invalid' });
    }
    if (route === 'logout') return new Response(null, { status: 204 });
  }

  if (url.host === 'supabase.test') {
    const [, , , kind, name] = url.pathname.split('/'); // /rest/v1/<table> | /rest/v1/rpc/<fn>
    if (kind === 'rpc') {
      const override = rpcOverride[name!]?.(body);
      if (override) return override;
      return json(200, rpc(name!, body));
    }
    const rows = (db[kind!] ??= []);
    if (req.method === 'GET') return json(200, filterRows(rows, url.searchParams));
    if (req.method === 'POST') {
      const inserted = (Array.isArray(body) ? body : [body]).map((r: Row, i: number) => ({ id: `${kind}-${rows.length + i + 1}`, ...r }));
      rows.push(...inserted);
      return req.headers.get('prefer')?.includes('return=representation') ? json(201, inserted) : new Response(null, { status: 201 });
    }
    if (req.method === 'PATCH') {
      let targets = filterRows(rows, url.searchParams);
      // A signed-in user's request ('Bearer jwt:<userId>'): RLS lets only owners/admins update their business.
      const user = /^Bearer jwt:(.+)$/.exec(req.headers.get('authorization') ?? '')?.[1];
      if (user && kind === 'organizations') {
        targets = targets.filter((o) => (db.organization_members ?? []).some((m) => m.org_id === o.id && m.user_id === user && ['owner', 'admin'].includes(m.role as string)));
      }
      for (const r of targets) Object.assign(r, body);
      if (req.headers.get('prefer')?.includes('return=representation')) return json(200, targets);
      return new Response(null, { status: 204 });
    }
  }

  if (url.host === 'graph.facebook.com') {
    if (metaMode === 'network') throw new TypeError('fetch failed');
    if (metaMode === 'rate_limited') return json(400, { error: { message: 'Rate limit hit', code: 130429 } });
    if (metaMode === 'bad_token') return json(400, { error: { message: 'Invalid OAuth access token - Cannot parse access token', code: 190 } });
    if (req.method === 'GET') return json(200, { id: url.pathname.split('/')[2], display_phone_number: '+91 98123 45678', verified_name: 'Iron Gym' });
    return json(200, { messages: [{ id: 'wamid.TEST' }] });
  }

  if (url.host === 'api.razorpay.com') {
    // /v1/payment_links | /v1/payment_links/<id> | /v1/payment_links/<id>/cancel
    const [, , , linkId, action] = url.pathname.split('/');
    if (razorpayMode === 'server_error') return json(502, { error: { code: 'SERVER_ERROR', description: 'Bad gateway' } });
    if (razorpayMode === 'unauthorized') return json(401, { error: { code: 'BAD_REQUEST_ERROR', description: 'Authentication failed' } });
    if (action === 'cancel') {
      if (razorpayMode === 'already_paid') return json(400, { error: { code: 'BAD_REQUEST_ERROR', description: 'Payment link cannot be cancelled as it is already paid' } });
      return json(200, { id: linkId, short_url: 'https://rzp.io/rzp/X', status: 'cancelled', amount: 1 });
    }
    if (linkId) return json(200, { id: linkId, short_url: 'https://rzp.io/rzp/X', status: razorpayMode === 'already_paid' ? 'paid' : 'created', amount: 1 });
    if (req.method === 'POST' && razorpayMode === 'duplicate') {
      return json(400, { error: { code: 'BAD_REQUEST_ERROR', description: 'Payment Link with this reference_id already exists' } });
    }
    if (req.method === 'POST') return json(200, { id: 'plink_NEW', short_url: 'https://rzp.io/rzp/NEW', status: 'created', amount: body.amount, reference_id: body.reference_id });
    return json(200, { payment_links: [{ id: 'plink_OLD', short_url: 'https://rzp.io/rzp/OLD', status: 'created', amount: 1, reference_id: url.searchParams.get('reference_id') }] });
  }

  throw new Error(`unexpected fetch ${req.method} ${req.url}`);
}

// Minimal behaviour of the SQL functions these routes call.
function rpc(name: string, args: any = {}): unknown {
  args ??= {};
  const invoice = db.invoices!.find((i) => i.id === (args.p_invoice_id ?? INV))!;
  switch (name) {
    case 'apply_razorpay_event': {
      if (db.webhook_events!.some((e) => e.event_id === args.p_event_id)) return 'duplicate';
      db.webhook_events!.push({ event_id: args.p_event_id });
      Object.assign(invoice, { status: 'paid', amount_paid_paise: invoice.total_paise, payment_link_status: 'paid' });
      db.message_logs!.push({ id: MSG, org_id: ORG, customer_id: CUST, invoice_id: INV, kind: 'receipt', phone_e164: '+919812345678', template_name: 'payment_receipt', template_lang: 'en', attempt_count: 0, status: 'queued' });
      return 'ok';
    }
    case 'claim_invoice_messages': {
      const claimed = db.message_logs!.filter((m) => m.invoice_id === args.p_invoice_id && m.status === 'queued' && args.p_kinds.includes(m.kind));
      for (const m of claimed) Object.assign(m, { status: 'sending', attempt_count: (m.attempt_count as number) + 1 });
      return claimed;
    }
    case 'complete_outbound_message': {
      const m = db.message_logs!.find((r) => r.id === args.p_id && r.status === 'sending');
      if (m) {
        if (args.p_wa_message_id) Object.assign(m, { status: 'accepted', wa_message_id: args.p_wa_message_id });
        else if (args.p_retry_in_seconds !== null) Object.assign(m, { status: 'queued', next_attempt_at: Date.now() + args.p_retry_in_seconds * 1000 });
        else Object.assign(m, { status: 'failed', error_message: args.p_error });
      }
      return null;
    }
    case 'attach_payment_link':
      if (!invoice.razorpay_payment_link_id) {
        Object.assign(invoice, { razorpay_payment_link_id: args.p_link_id, razorpay_short_url: args.p_short_url, link_amount_paise: args.p_amount_paise ?? null, payment_link_status: 'created', link_next_attempt_at: null });
        db.message_logs!.push(queued(`msg-new-${invoice.id}`, 'invoice', 'invoice_new'));
      }
      return null;
    // ---- dispatcher queues (same selection rules as the SQL) ----
    case 'claim_invoices_needing_links':
      return db.invoices!
        .filter((i) => ['issued', 'partially_paid'].includes(i.status as string) && !i.razorpay_payment_link_id && due(i.link_next_attempt_at) && (i.link_attempts as number) < 10)
        .slice(0, args.p_limit)
        .map((i) => Object.assign(i, { link_attempts: (i.link_attempts as number) + 1, link_next_attempt_at: Date.now() + 300_000 }));
    case 'defer_link_creation':
      if (!invoice.razorpay_payment_link_id) {
        Object.assign(invoice, { link_last_error: args.p_error, link_next_attempt_at: args.p_retry_in_seconds === null ? null : Date.now() + args.p_retry_in_seconds * 1000 });
      }
      return null;
    case 'claim_links_to_cancel':
      return db.invoices!
        .filter((i) => linkShouldGo(i) && i.razorpay_payment_link_id &&
          (['created', 'partially_paid'].includes(i.payment_link_status as string) || (i.payment_link_status === 'cancelling' && due(i.link_next_attempt_at))))
        .slice(0, args.p_limit)
        .map((i) => Object.assign(i, {
          link_attempts: i.payment_link_status === 'cancelling' ? (i.link_attempts as number) + 1 : 1,
          payment_link_status: 'cancelling',
          link_next_attempt_at: Date.now() + 300_000,
        }));
    case 'finish_link_cancel':
      if (invoice.payment_link_status === 'cancelling') {
        const retry = args.p_link_status === null && args.p_retry_in_seconds != null;
        Object.assign(invoice, {
          payment_link_status: args.p_link_status ?? (retry ? 'cancelling' : 'cancel_failed'),
          link_next_attempt_at: retry ? Date.now() + args.p_retry_in_seconds * 1000 : null,
          link_last_error: args.p_error ?? null,
        });
        // the amount changed on an open invoice: retire the link and queue a new one
        if (['cancelled', 'expired'].includes(invoice.payment_link_status as string) && ['issued', 'partially_paid'].includes(invoice.status as string)) {
          (db.retired_payment_links ??= []).push({ link_id: invoice.razorpay_payment_link_id, invoice_id: invoice.id });
          Object.assign(invoice, {
            razorpay_payment_link_id: null, razorpay_short_url: null, payment_link_status: null, link_amount_paise: null,
            link_generation: ((invoice.link_generation as number) ?? 0) + 1, link_attempts: 0, link_next_attempt_at: Date.now(), link_last_error: null,
          });
        }
      }
      return null;
    // ---- Meta webhook and reminders (SQL behaviour is tested in Postgres) ----
    case 'apply_wa_status': {
      const m = db.message_logs!.find((r) => r.wa_message_id === args.p_wa_message_id);
      if (m) m.status = args.p_status;
      return Boolean(m);
    }
    case 'apply_wa_inbound':
      return { action: /^\s*stop\W*$/i.test(args.p_text ?? '') ? 'opt_out' : 'message', customers: args.p_from === '919812345678' ? 1 : 0 };
    // ---- settings (SQL behaviour is tested in Postgres) ----
    case 'save_razorpay_credentials':
      return 2; // invoices handed back to the dispatcher
    case 'save_whatsapp_number':
      return null;
    case 'create_organization':
      db.organizations!.push({ id: 'org-new', name: args.p_name, business_type: args.p_business_type });
      return { id: 'org-new', name: args.p_name };
    // ---- dashboard ----
    case 'dashboard_summary':
      return {
        today: '2026-11-26', month_start: '2026-11-01', month_end: '2026-11-30',
        collected_paise: 100000, collected_count: 2, refund_due_paise: 0,
        pending_paise: 177000, pending_count: 1, overdue_paise: 0, overdue_count: 0, due_today_paise: 0, due_today_count: 0,
      };
    case 'dashboard_attention':
      return db.attention ?? [];
    case 'my_invitations':
      return db.my_invitations ?? [];
    case 'send_manual_reminder':
      db.message_logs!.push({ ...queued(`manual-${db.message_logs!.length}`, 'manual', 'payment_reminder'), invoice_id: args.p_invoice_id });
      return { result: 'queued' };
    case 'run_due_reminders': {
      // offsets -3, 0, 3, 7 relative to due_date; one reminder per invoice and offset
      let n = 0;
      const today = new Date().toISOString().slice(0, 10);
      for (const i of db.invoices!) {
        if (!['issued', 'partially_paid'].includes(i.status as string) || !i.razorpay_payment_link_id) continue;
        for (const off of [-3, 0, 3, 7]) {
          const d = new Date(`${i.due_date}T00:00:00Z`);
          d.setUTCDate(d.getUTCDate() + off);
          const key = `inv:${i.id}:rem:${off}`;
          if (d.toISOString().slice(0, 10) !== today || db.message_logs!.some((m) => m.dedupe_key === key)) continue;
          db.message_logs!.push({ ...queued(`rem${off}`, 'reminder', 'payment_reminder'), dedupe_key: key });
          n++;
        }
      }
      return n;
    }
    case 'claim_outbound_messages':
      return db.message_logs!
        .filter((m) => m.status === 'queued' && due(m.next_attempt_at ?? 0))
        .slice(0, args.p_limit)
        .map((m) => Object.assign(m, { status: 'sending', attempt_count: (m.attempt_count as number) + 1 }));
    default:
      throw new Error(`unexpected rpc ${name}`);
  }
}

// Supabase Auth stand-ins: an unsigned JWT whose `sub` the fake trusts, unless the sub is 'revoked'.
const b64url = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');
const fakeJwt = (sub: string) => `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url({ sub, role: 'authenticated', exp: Math.floor(Date.now() / 1000) + 3600 })}.sig`;
function jwtSub(authorization: string | null): string | null {
  const token = /^Bearer (.+)$/.exec(authorization ?? '')?.[1] ?? '';
  try {
    const sub = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString()).sub as string;
    return sub === 'revoked' ? null : sub;
  } catch {
    return null;
  }
}
function authSession(sub: string) {
  const expiresAt = Math.floor(Date.now() / 1000) + 3600;
  return {
    access_token: fakeJwt(sub), refresh_token: 'refresh', token_type: 'bearer', expires_in: 3600, expires_at: expiresAt,
    user: { id: sub, aud: 'authenticated', role: 'authenticated', email: `${sub}@example.test` },
  };
}

// private.link_should_go: paid, void, or the link charges something other than what is due.
const linkShouldGo = (i: Row) =>
  ['paid', 'void'].includes(i.status as string) ||
  (['issued', 'partially_paid'].includes(i.status as string) && i.link_amount_paise != null && i.link_amount_paise !== (i.total_paise as number) - (i.amount_paid_paise as number));
const due = (at: unknown) => at !== null && at !== undefined && (at as number) <= Date.now();
const queued = (id: string, kind: string, template: string): Row => ({
  id, org_id: ORG, customer_id: CUST, invoice_id: INV, kind, phone_e164: '+919812345678',
  template_name: template, template_lang: 'en', attempt_count: 0, status: 'queued',
});

const realFetch = globalThis.fetch;
globalThis.fetch = fakeFetch as typeof fetch;
after(() => {
  globalThis.fetch = realFetch;
});

// ---- app modules (after env + fetch stub) ------------------------------------
const { sealSecret, openSecret, credentialContext } = await import('@/lib/crypto');
const { POST: webhookPOST } = await import('@/app/api/webhooks/razorpay/route');
const { POST: createLinkPOST } = await import('@/app/api/invoices/create-link/route');
const { POST: dispatchPOST } = await import('@/app/api/jobs/dispatch/route');
const { GET: waVerifyGET, POST: waWebhookPOST } = await import('@/app/api/webhooks/whatsapp/route');
const { GET: remindersGET, POST: remindersPOST } = await import('@/app/api/cron/send-reminders/route');
const { ensurePaymentLink } = await import('@/lib/payment-links');
const { AppError } = await import('@/lib/errors');
const settings = await import('@/lib/settings');
const dashboard = await import('@/lib/dashboard');
const auth = await import('@/lib/auth');
const team = await import('@/lib/team');
const { middleware } = await import('@/middleware');
const { createClient } = await import('@supabase/supabase-js');
const { NextRequest } = await import('next/server');
const { default: PayPageRoute } = await import('@/app/p/[token]/page');
const { loadPayPage, basePayState } = await import('@/lib/pay-page');
const { renderToStaticMarkup } = await import('react-dom/server');

beforeEach(() => {
  calls = [];
  rpcOverride = {};
  metaMode = 'ok';
  razorpayMode = 'ok';
  db = {
    organizations: [{ id: ORG, name: 'Iron Gym', razorpay_key_id: 'rzp_live_KEY', wa_phone_number_id: null, razorpay_webhook_token: 'TOKEN' }],
    org_credentials: [{
      org_id: ORG,
      razorpay_key_secret_enc: sealSecret(KEY_SECRET, credentialContext(ORG, 'razorpay_key_secret')),
      razorpay_webhook_secret_enc: sealSecret(WEBHOOK_SECRET, credentialContext(ORG, 'razorpay_webhook_secret')),
      wa_access_token_enc: null,
    }],
    customers: [{ id: CUST, name: 'Ravi Kumar', phone_e164: '+919812345678', email: null, wa_opt_in_at: '2026-11-01T00:00:00Z', wa_opted_out_at: null }],
    invoices: [{
      id: INV, org_id: ORG, customer_id: CUST, invoice_number: 'INV/26-27/00001', status: 'issued', due_date: '2026-11-26',
      total_paise: 177000, amount_paid_paise: 0, razorpay_payment_link_id: 'plink_TEST1', razorpay_short_url: 'https://rzp.io/rzp/TEST1',
      payment_link_status: 'created', public_token: 'pubtok123', link_attempts: 1, link_next_attempt_at: null,
    }],
    message_logs: [],
    webhook_events: [],
  };
});

// ---- helpers ------------------------------------------------------------------
const paidEvent = JSON.stringify({
  entity: 'event',
  account_id: 'acc_TEST',
  event: 'payment_link.paid',
  payload: {
    payment_link: { entity: { id: 'plink_TEST1', status: 'paid', reference_id: INV } },
    payment: { entity: { id: 'pay_TEST1', amount: 177000, created_at: 1795000000 } },
  },
});
const sign = (body: string, secret = WEBHOOK_SECRET) => createHmac('sha256', secret).update(body).digest('hex');

function webhook(body: string, signature: string, token = 'TOKEN', eventId = 'evt_1') {
  return webhookPOST(
    new NextRequest(`http://localhost/api/webhooks/razorpay?t=${token}`, {
      method: 'POST',
      body,
      headers: { 'content-type': 'application/json', 'x-razorpay-signature': signature, 'x-razorpay-event-id': eventId },
    }),
  );
}
const rpcCalls = (name: string) => calls.filter((c) => c.url.pathname === `/rest/v1/rpc/${name}`);
const metaCalls = () => calls.filter((c) => c.url.host === 'graph.facebook.com');

// ---- tests --------------------------------------------------------------------
describe('POST /api/webhooks/razorpay', () => {
  test('rejects a bad signature without touching the database', async () => {
    const res = await webhook(paidEvent, sign(paidEvent, 'wrong-secret'));
    assert.equal(res.status, 401);
    assert.equal(rpcCalls('apply_razorpay_event').length, 0);
  });

  test('rejects a signature over a different body (tampered amount)', async () => {
    const res = await webhook(paidEvent.replace('177000', '100'), sign(paidEvent));
    assert.equal(res.status, 401);
  });

  test('404 for an unknown webhook token', async () => {
    const res = await webhook(paidEvent, sign(paidEvent), 'NOPE');
    assert.equal(res.status, 404);
  });

  test('paid event: applies in DB, then sends the WhatsApp receipt', async () => {
    const res = await webhook(paidEvent, sign(paidEvent));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { received: true, result: 'ok', receipt: ['accepted'] });

    const [apply] = rpcCalls('apply_razorpay_event');
    assert.equal(apply!.body.p_org_id, ORG);
    assert.equal(apply!.body.p_event_id, 'evt_1');
    assert.deepEqual(apply!.body.p_payload, JSON.parse(paidEvent));
    assert.equal(db.invoices![0]!.status, 'paid');

    const [meta] = metaCalls();
    assert.equal(meta!.url.pathname, '/v21.0/PNID/messages');
    assert.equal(meta!.headers.get('authorization'), 'Bearer WA_TOKEN');
    assert.equal(meta!.body.to, '919812345678');
    assert.equal(meta!.body.template.name, 'payment_receipt');
    assert.deepEqual(
      meta!.body.template.components[0].parameters.map((p: { text: string }) => p.text),
      ['Ravi Kumar', '₹1,770.00', 'INV/26-27/00001', 'Iron Gym'],
    );
    assert.equal(meta!.body.template.components[1].parameters[0].text, 'pubtok123');

    const [done] = rpcCalls('complete_outbound_message');
    assert.equal(done!.body.p_wa_message_id, 'wamid.TEST');
  });

  test('a redelivered event is a no-op that still answers 200', async () => {
    await webhook(paidEvent, sign(paidEvent));
    calls = [];
    const res = await webhook(paidEvent, sign(paidEvent));
    assert.equal(res.status, 200);
    assert.equal((await res.json()).result, 'duplicate');
    assert.equal(metaCalls().length, 0, 'receipt must not be sent twice');
  });

  test('DB failure returns 500 (Razorpay retries) and sends nothing', async () => {
    rpcOverride.apply_razorpay_event = () => json(400, { code: 'P0001', message: 'boom', details: null, hint: null });
    const res = await webhook(paidEvent, sign(paidEvent));
    assert.equal(res.status, 500);
    assert.equal(metaCalls().length, 0);
  });

  test('Meta rate limit: webhook still 200, receipt requeued with backoff', async () => {
    metaMode = 'rate_limited';
    const res = await webhook(paidEvent, sign(paidEvent));
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).receipt, ['retrying']);
    const [done] = rpcCalls('complete_outbound_message');
    assert.equal(done!.body.p_error_code, 130429);
    assert.equal(done!.body.p_retry_in_seconds, 60);
  });

  test('network failure mid-send: marked failed, not retried (could duplicate)', async () => {
    metaMode = 'network';
    const res = await webhook(paidEvent, sign(paidEvent));
    assert.equal(res.status, 200);
    const [done] = rpcCalls('complete_outbound_message');
    assert.match(done!.body.p_error, /outcome unknown/);
    assert.equal(done!.body.p_retry_in_seconds, null);
  });

  test('customer opted out after queueing: receipt skipped, nothing sent', async () => {
    db.customers![0]!.wa_opted_out_at = '2026-11-18T00:00:00Z';
    const res = await webhook(paidEvent, sign(paidEvent));
    assert.deepEqual((await res.json()).receipt, ['skipped']);
    assert.equal(metaCalls().length, 0);
    assert.equal(db.message_logs![0]!.status, 'skipped');
  });
});

describe('ensurePaymentLink (core of POST /api/invoices/create-link)', () => {
  beforeEach(() => {
    Object.assign(db.invoices![0]!, { razorpay_payment_link_id: null, razorpay_short_url: null, payment_link_status: null });
  });

  test('creates a UPI link for the amount due and attaches it', async () => {
    db.invoices![0]!.status = 'partially_paid';
    db.invoices![0]!.amount_paid_paise = 70000;
    const link = await ensurePaymentLink(INV);
    assert.equal(link.created, true);
    assert.equal(link.paymentLinkId, 'plink_NEW');
    assert.equal(link.payUrl, 'https://app.test/p/pubtok123');

    const [create] = calls.filter((c) => c.url.host === 'api.razorpay.com');
    assert.equal(create!.headers.get('authorization'), `Basic ${Buffer.from(`rzp_live_KEY:${KEY_SECRET}`).toString('base64')}`);
    assert.equal(create!.body.amount, 107000);
    assert.equal(create!.body.reference_id, INV);
    assert.equal(create!.body.upi_link, true);
    assert.deepEqual(create!.body.notify, { sms: false, email: false });
    assert.equal(create!.body.customer.contact, '+919812345678');
    assert.equal('email' in create!.body.customer, false);
    assert.equal(rpcCalls('attach_payment_link')[0]!.body.p_link_id, 'plink_NEW');
  });

  test('duplicate reference_id: recovers the existing link instead of failing', async () => {
    razorpayMode = 'duplicate';
    const link = await ensurePaymentLink(INV);
    assert.equal(link.created, false);
    assert.equal(link.paymentLinkId, 'plink_OLD');
    const get = calls.find((c) => c.url.host === 'api.razorpay.com' && c.method === 'GET');
    assert.equal(get!.url.searchParams.get('reference_id'), INV);
    assert.equal(rpcCalls('attach_payment_link')[0]!.body.p_link_id, 'plink_OLD');
  });

  test('returns the existing live link without calling Razorpay', async () => {
    Object.assign(db.invoices![0]!, { razorpay_payment_link_id: 'plink_X', razorpay_short_url: 'https://rzp.io/rzp/X', payment_link_status: 'created' });
    const link = await ensurePaymentLink(INV);
    assert.equal(link.created, false);
    assert.equal(calls.filter((c) => c.url.host === 'api.razorpay.com').length, 0);
  });

  test('refuses drafts, paid invoices and unconnected Razorpay', async () => {
    db.invoices![0]!.status = 'draft';
    await assert.rejects(ensurePaymentLink(INV), (e: unknown) => e instanceof AppError && e.status === 409 && /Issue the invoice/.test(e.message));
    db.invoices![0]!.status = 'paid';
    await assert.rejects(ensurePaymentLink(INV), (e: unknown) => e instanceof AppError && e.status === 409);
    db.invoices![0]!.status = 'issued';
    db.organizations![0]!.razorpay_key_id = null;
    await assert.rejects(ensurePaymentLink(INV), (e: unknown) => e instanceof AppError && e.status === 422);
  });
});

describe('POST /api/invoices/create-link request validation', () => {
  const post = (body: string, contentType = 'application/json') =>
    createLinkPOST(new NextRequest('http://localhost/api/invoices/create-link', { method: 'POST', body, headers: { 'content-type': contentType } }));

  test('rejects non-JSON (CSRF guard) and bad ids before any lookup', async () => {
    assert.equal((await post('invoiceId=x', 'application/x-www-form-urlencoded')).status, 415);
    assert.equal((await post('{"invoiceId":"not-a-uuid"}')).status, 400);
    assert.equal((await post('not json')).status, 400);
    assert.equal(calls.length, 0);
  });
});

describe('credential sealing', () => {
  test('a secret sealed for one org cannot be opened as another org', () => {
    const sealed = sealSecret('s3cret', credentialContext(ORG, 'razorpay_webhook_secret'));
    assert.equal(openSecret(sealed, credentialContext(ORG, 'razorpay_webhook_secret')), 's3cret');
    assert.throws(() => openSecret(sealed, credentialContext('other-org', 'razorpay_webhook_secret')));
    assert.throws(() => openSecret(sealed, credentialContext(ORG, 'razorpay_key_secret')));
  });
});

describe('POST /api/jobs/dispatch', () => {
  const dispatch = async (auth: string | null = 'Bearer cron_test') => {
    const res = await dispatchPOST(
      new NextRequest('http://localhost/api/jobs/dispatch', { method: 'POST', headers: auth ? { authorization: auth } : {} }),
    );
    return { status: res.status, body: await res.json() };
  };
  const razorpayCalls = () => calls.filter((c) => c.url.host === 'api.razorpay.com');
  const invoice = () => db.invoices![0]!;

  test('rejects a missing or wrong bearer token before touching anything', async () => {
    assert.equal((await dispatch(null)).status, 401);
    assert.equal((await dispatch('Bearer nope')).status, 401);
    assert.equal((await dispatch('cron_test')).status, 401);
    assert.equal(calls.length, 0);
  });

  describe('link creation', () => {
    beforeEach(() => {
      Object.assign(invoice(), { razorpay_payment_link_id: null, razorpay_short_url: null, payment_link_status: null, link_attempts: 0, link_next_attempt_at: Date.now() - 1000 });
    });

    test('newly issued invoice: creates the link and sends the WhatsApp invoice in the same run', async () => {
      const { status, body } = await dispatch();
      assert.equal(status, 200);
      assert.deepEqual(body.links, { attached: 1, retrying: 0, parked: 0 });
      assert.equal(body.messages.accepted, 1);
      assert.equal(invoice().razorpay_payment_link_id, 'plink_NEW');
      const [meta] = metaCalls();
      assert.equal(meta!.body.template.name, 'invoice_new');
      assert.equal(db.message_logs![0]!.status, 'accepted');

      calls = [];
      const again = await dispatch();
      assert.deepEqual(again.body.links, { attached: 0, retrying: 0, parked: 0 });
      assert.equal(razorpayCalls().length + metaCalls().length, 0, 'second run has nothing to do');
    });

    test('Razorpay outage: retried with backoff, nothing sent', async () => {
      razorpayMode = 'server_error';
      const { status, body } = await dispatch();
      assert.equal(status, 200);
      assert.deepEqual(body.links, { attached: 0, retrying: 1, parked: 0 });
      const [defer] = rpcCalls('defer_link_creation');
      assert.equal(defer!.body.p_retry_in_seconds, 120);
      assert.match(defer!.body.p_error, /Razorpay 502/);
      assert.ok((invoice().link_next_attempt_at as number) > Date.now() + 100_000);
      assert.equal(metaCalls().length, 0);
    });

    test('backoff doubles and the 10th failure parks the invoice', async () => {
      razorpayMode = 'server_error';
      invoice().link_attempts = 3; // the claim makes this the 4th attempt
      await dispatch();
      assert.equal(rpcCalls('defer_link_creation')[0]!.body.p_retry_in_seconds, 960); // 2, 4, 8, 16 min

      calls = [];
      Object.assign(invoice(), { link_attempts: 9, link_next_attempt_at: Date.now() - 1000 });
      const { body } = await dispatch();
      assert.deepEqual(body.links, { attached: 0, retrying: 0, parked: 1 });
      assert.equal(invoice().link_next_attempt_at, null);
    });

    test('Razorpay not connected: parked at once with the reason, not retried every minute', async () => {
      db.organizations![0]!.razorpay_key_id = null;
      const { body } = await dispatch();
      assert.deepEqual(body.links, { attached: 0, retrying: 0, parked: 1 });
      assert.equal(invoice().link_next_attempt_at, null);
      assert.match(invoice().link_last_error as string, /not connected/);

      calls = [];
      await dispatch();
      assert.equal(rpcCalls('defer_link_creation').length, 0, 'parked invoice is not claimed again');
    });

    test('bad Razorpay keys (401) park instead of retrying', async () => {
      razorpayMode = 'unauthorized';
      const { body } = await dispatch();
      assert.deepEqual(body.links, { attached: 0, retrying: 0, parked: 1 });
    });
  });

  describe('link cancellation', () => {
    beforeEach(() => {
      Object.assign(invoice(), { status: 'paid', amount_paid_paise: 177000 }); // paid in cash, link still live
    });

    test('cancels the live link of an invoice paid another way', async () => {
      const { status, body } = await dispatch();
      assert.equal(status, 200);
      assert.deepEqual(body.cancels, { done: 1, retrying: 0, failed: 0 });
      const [cancel] = razorpayCalls();
      assert.equal(cancel!.method, 'POST');
      assert.equal(cancel!.url.pathname, '/v1/payment_links/plink_TEST1/cancel');
      assert.equal(invoice().payment_link_status, 'cancelled');
      assert.equal(invoice().link_next_attempt_at, null);
    });

    test('customer paid the link before the cancel landed: records it as paid', async () => {
      razorpayMode = 'already_paid';
      const { body } = await dispatch();
      assert.deepEqual(body.cancels, { done: 1, retrying: 0, failed: 0 });
      assert.deepEqual(razorpayCalls().map((c) => `${c.method} ${c.url.pathname}`), [
        'POST /v1/payment_links/plink_TEST1/cancel',
        'GET /v1/payment_links/plink_TEST1',
      ]);
      assert.equal(invoice().payment_link_status, 'paid');
    });

    test('Razorpay outage: stays cancelling and retries later', async () => {
      razorpayMode = 'server_error';
      const { body } = await dispatch();
      assert.deepEqual(body.cancels, { done: 0, retrying: 1, failed: 0 });
      assert.equal(invoice().payment_link_status, 'cancelling');
      assert.ok((invoice().link_next_attempt_at as number) > Date.now());
    });

    test('bad keys: marked cancel_failed so staff can cancel it by hand', async () => {
      razorpayMode = 'unauthorized';
      const { body } = await dispatch();
      assert.deepEqual(body.cancels, { done: 0, retrying: 0, failed: 1 });
      assert.equal(invoice().payment_link_status, 'cancel_failed');
      assert.match(invoice().link_last_error as string, /Authentication failed/);
    });
  });

  describe('outbox', () => {
    test('drains more than one batch in a single run', async () => {
      for (let n = 0; n < 12; n++) db.message_logs!.push(queued(`msg-${n}`, 'reminder', 'payment_reminder'));
      const { status, body } = await dispatch();
      assert.equal(status, 200);
      assert.equal(body.messages.accepted, 12);
      assert.equal(metaCalls().length, 12);
      assert.equal(rpcCalls('claim_outbound_messages').length, 3, 'batches of 5, 5, 2');
      assert.ok(db.message_logs!.every((m) => m.status === 'accepted'));
    });

    test('rate-limited message goes back on the queue and is not re-sent in the same run', async () => {
      metaMode = 'rate_limited';
      db.message_logs!.push(queued('msg-rl', 'reminder', 'payment_reminder'));
      const { body } = await dispatch();
      assert.equal(body.messages.retrying, 1);
      assert.equal(metaCalls().length, 1);
      assert.equal(db.message_logs![0]!.status, 'queued');
    });

    test('a failing claim is reported as 500 but the other queues still run', async () => {
      rpcOverride.claim_invoices_needing_links = () => json(500, { code: 'XX000', message: 'boom', details: null, hint: null });
      db.message_logs!.push(queued('msg-x', 'reminder', 'payment_reminder'));
      const { status, body } = await dispatch();
      assert.equal(status, 500);
      assert.match(body.errors[0], /claim_invoices_needing_links failed: boom/);
      assert.equal(body.messages.accepted, 1);
    });
  });
});

describe('/api/webhooks/whatsapp (Meta)', () => {
  const metaSign = (body: string, secret = 'meta_secret') => `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
  const post = (payload: unknown, signature?: string) => {
    const body = JSON.stringify(payload);
    return waWebhookPOST(
      new NextRequest('http://localhost/api/webhooks/whatsapp', {
        method: 'POST',
        body,
        headers: { 'content-type': 'application/json', 'x-hub-signature-256': signature ?? metaSign(body) },
      }),
    );
  };
  const nowSec = () => Math.floor(Date.now() / 1000);
  const envelope = (value: object) => ({
    object: 'whatsapp_business_account',
    entry: [{ id: 'WABA', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { display_phone_number: '919000000000', phone_number_id: 'PNID' }, ...value } }] }],
  });

  beforeEach(() => {
    db.message_logs!.push({ ...queued('msg-out', 'invoice', 'invoice_new'), status: 'accepted', wa_message_id: 'wamid.OUT' });
  });

  test('verification handshake echoes the challenge only for the right token', async () => {
    const verify = (token: string) =>
      waVerifyGET(new NextRequest(`http://localhost/api/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=${token}&hub.challenge=12345`));
    const ok = verify('verify_me');
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), '12345');
    assert.equal(verify('wrong').status, 403);
  });

  test('rejects a bad signature without touching the database', async () => {
    const res = await post(envelope({ statuses: [] }), metaSign('something else'));
    assert.equal(res.status, 401);
    assert.equal(calls.length, 0);
  });

  test('delivery status is recorded with its time and pricing category', async () => {
    const ts = nowSec() - 5;
    const res = await post(envelope({ statuses: [{ id: 'wamid.OUT', status: 'delivered', timestamp: String(ts), recipient_id: '919812345678', pricing: { billable: true, category: 'utility' } }] }));
    assert.equal(res.status, 200);
    assert.deepEqual((await res.json()).statuses, { applied: 1, unknown: 0 });
    const [call] = rpcCalls('apply_wa_status');
    assert.equal(call!.body.p_ts, new Date(ts * 1000).toISOString());
    assert.equal(call!.body.p_pricing_category, 'utility');
    assert.equal(db.message_logs![0]!.status, 'delivered');
  });

  test("failed status carries Meta's error code and details", async () => {
    await post(envelope({ statuses: [{ id: 'wamid.OUT', status: 'failed', timestamp: String(nowSec()), errors: [{ code: 131026, title: 'Message undeliverable', error_data: { details: 'Receiver is incapable of receiving this message' } }] }] }));
    const [call] = rpcCalls('apply_wa_status');
    assert.equal(call!.body.p_error_code, 131026);
    assert.equal(call!.body.p_error, 'Message undeliverable: Receiver is incapable of receiving this message');
  });

  test('status for an unknown wamid: redelivery requested while fresh, dropped once old', async () => {
    const fresh = await post(envelope({ statuses: [{ id: 'wamid.UNKNOWN', status: 'sent', timestamp: String(nowSec()) }] }));
    assert.equal(fresh.status, 500, 'webhook may have beaten our write of the wamid');
    const old = await post(envelope({ statuses: [{ id: 'wamid.UNKNOWN', status: 'sent', timestamp: String(nowSec() - 3600) }] }));
    assert.equal(old.status, 200);
    assert.deepEqual((await old.json()).statuses, { applied: 0, unknown: 1 });
  });

  test('STOP reply on the platform number goes through as an opt-out, with its reply context', async () => {
    const res = await post(envelope({
      contacts: [{ wa_id: '919812345678' }],
      messages: [{ from: '919812345678', id: 'wamid.IN1', timestamp: String(nowSec()), type: 'text', text: { body: 'STOP' }, context: { id: 'wamid.OUT' } }],
    }));
    assert.equal(res.status, 200);
    assert.equal((await res.json()).inbound.optOut, 1);
    const [call] = rpcCalls('apply_wa_inbound');
    assert.equal(call!.body.p_is_platform, true);
    assert.equal(call!.body.p_phone_number_id, 'PNID');
    assert.equal(call!.body.p_from, '919812345678');
    assert.equal(call!.body.p_text, 'STOP');
    assert.equal(call!.body.p_context_wamid, 'wamid.OUT');
  });

  test('button text is read like typed text; unknown senders are counted', async () => {
    const res = await post(envelope({
      messages: [
        { from: '919812345678', id: 'wamid.IN2', timestamp: String(nowSec()), type: 'button', button: { text: 'Stop', payload: 'STOP' } },
        { from: '919000000001', id: 'wamid.IN3', timestamp: String(nowSec()), type: 'text', text: { body: 'hi' } },
      ],
    }));
    assert.deepEqual((await res.json()).inbound, { optOut: 1, optIn: 0, messages: 0, unmatched: 1 });
  });

  test('a database error asks Meta to redeliver', async () => {
    rpcOverride.apply_wa_status = () => json(500, { code: 'XX000', message: 'boom', details: null, hint: null });
    const res = await post(envelope({ statuses: [{ id: 'wamid.OUT', status: 'read', timestamp: String(nowSec()) }] }));
    assert.equal(res.status, 500);
  });

  test('other webhook objects are acknowledged and ignored', async () => {
    const res = await post({ object: 'page', entry: [] });
    assert.equal(res.status, 200);
    assert.equal(calls.length, 0);
  });
});

describe('/api/cron/send-reminders', () => {
  const run = (method: 'GET' | 'POST', auth: string | null = 'Bearer cron_test') =>
    (method === 'GET' ? remindersGET : remindersPOST)(
      new NextRequest('http://localhost/api/cron/send-reminders', { method, headers: auth ? { authorization: auth } : {} }),
    );
  const isoDay = (offsetDays: number) => {
    const d = new Date();
    d.setUTCDate(d.getUTCDate() + offsetDays);
    return d.toISOString().slice(0, 10);
  };
  const shownDate = (iso: string) =>
    new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${iso}T00:00:00Z`));

  test('requires the cron secret', async () => {
    assert.equal((await run('GET', null)).status, 401);
    assert.equal((await run('POST', 'Bearer wrong')).status, 401);
    assert.equal(calls.length, 0);
  });

  test('due in 3 days: queues and sends the reminder with name, amount, due date and pay link', async () => {
    const due = isoDay(3);
    db.invoices![0]!.due_date = due;
    const res = await run('GET'); // Vercel Cron sends GET
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.queued, 1);
    assert.equal(body.dispatch.messages.accepted, 1);

    const [meta] = metaCalls();
    assert.equal(meta!.body.template.name, 'payment_reminder');
    assert.deepEqual(
      meta!.body.template.components[0].parameters.map((p: { text: string }) => p.text),
      ['Ravi Kumar', '₹1,770.00', 'INV/26-27/00001', shownDate(due), 'Iron Gym'],
    );
    assert.equal(meta!.body.template.components[1].parameters[0].text, 'pubtok123', 'button opens /p/<token>');
    assert.equal(db.message_logs![0]!.status, 'accepted');
    assert.equal(db.message_logs![0]!.wa_message_id, 'wamid.TEST');
  });

  test('running again the same day sends nothing new', async () => {
    db.invoices![0]!.due_date = isoDay(0);
    await run('POST');
    calls = [];
    const res = await run('POST');
    assert.equal((await res.json()).queued, 0);
    assert.equal(metaCalls().length, 0);
  });

  test('overdue invoices get reminders; paid ones do not', async () => {
    db.invoices![0]!.due_date = isoDay(-3);
    assert.equal((await (await run('POST')).json()).queued, 1);
    db.invoices![0]!.due_date = isoDay(-7);
    db.invoices![0]!.status = 'paid';
    assert.equal((await (await run('POST')).json()).queued, 0);
  });

  test('a database error is a 500 and sends nothing', async () => {
    rpcOverride.run_due_reminders = () => json(500, { code: 'XX000', message: 'boom', details: null, hint: null });
    const res = await run('POST');
    assert.equal(res.status, 500);
    assert.equal(metaCalls().length, 0);
  });
});

describe('GET /p/[token] pay page', () => {
  beforeEach(() => {
    Object.assign(db.organizations![0]!, {
      legal_name: 'Iron Gym LLP', gstin: '27ABCDE1234F1Z5', address: 'Andheri West, Mumbai', timezone: 'Asia/Kolkata',
    });
    Object.assign(db.invoices![0]!, {
      issue_date: '2026-11-19', bill_to_name: 'Ravi Kumar', bill_to_gstin: null, paid_at: null,
      subtotal_paise: 150000, cgst_paise: 13500, sgst_paise: 13500, igst_paise: 0,
    });
    db.invoice_items = [{
      invoice_id: INV, description: 'Monthly membership <Gold>', hsn_sac: '999723', quantity: 1,
      unit_price_paise: 150000, gst_rate: 18, amount_paise: 150000,
    }];
  });

  const render = async (token = 'pubtok123', searchParams: Record<string, string> = {}) =>
    renderToStaticMarkup(await PayPageRoute({ params: { token }, searchParams }));
  const isNotFound = (err: unknown) => (err as { digest?: string }).digest === 'NEXT_NOT_FOUND';
  const credentialReads = () => calls.filter((c) => c.url.pathname === '/rest/v1/org_credentials').length;

  // What Razorpay appends to callback_url after a successful payment.
  function callback(over: Record<string, string> = {}, secret = KEY_SECRET): Record<string, string> {
    const p: Record<string, string> = {
      razorpay_payment_id: 'pay_CB1',
      razorpay_payment_link_id: 'plink_TEST1',
      razorpay_payment_link_reference_id: INV,
      razorpay_payment_link_status: 'paid',
      ...over,
    };
    const msg = [p.razorpay_payment_link_id, p.razorpay_payment_link_reference_id, p.razorpay_payment_link_status, p.razorpay_payment_id].join('|');
    return { ...p, razorpay_signature: createHmac('sha256', secret).update(msg).digest('hex') };
  }

  test('open invoice: amount due, Pay button to the Razorpay link, GST breakup', async () => {
    const html = await render();
    assert.match(html, /<a class="pay-button" href="https:\/\/rzp.io\/rzp\/TEST1" rel="noreferrer noopener">Pay ₹1,770.00<\/a>/);
    assert.match(html, /GSTIN 27ABCDE1234F1Z5/);
    assert.match(html, /Tax invoice/);
    assert.match(html, /INV\/26-27\/00001/);
    assert.match(html, /Monthly membership &lt;Gold&gt;/, 'item text is escaped');
    assert.match(html, /HSN\/SAC 999723 · GST 18%/);
    assert.match(html, /<dt>CGST<\/dt><dd>₹135.00<\/dd>/);
    assert.match(html, /<dt>SGST<\/dt><dd>₹135.00<\/dd>/);
    assert.doesNotMatch(html, /IGST/);
    assert.doesNotMatch(html, /9812345678/, 'customer phone is never on the page');
  });

  test('reads the invoice by token, and only the name and GSTIN out of bill_to', async () => {
    await render();
    const [get] = calls.filter((c) => c.url.pathname === '/rest/v1/invoices');
    assert.equal(get!.url.searchParams.get('public_token'), 'eq.pubtok123');
    const select = get!.url.searchParams.get('select')!;
    assert.match(select, /bill_to_name:bill_to->>name/);
    assert.doesNotMatch(select.replace(/bill_to_(name|gstin):bill_to->>(name|gstin)/g, ''), /bill_to/);
    assert.equal(credentialReads(), 0, 'no secrets read without a callback');
  });

  test("database reads bypass Next's fetch cache", async () => {
    await loadPayPage('pubtok123', callback());
    const supabase = calls.filter((c) => c.url.host === 'supabase.test');
    assert.ok(supabase.length >= 4);
    assert.deepEqual([...new Set(supabase.map((c) => c.cache))], ['no-store']);
  });

  test('unknown, malformed and draft tokens are 404', async () => {
    await assert.rejects(render('a'.repeat(32)), isNotFound);
    calls = [];
    await assert.rejects(render("x' or 1=1"), isNotFound);
    assert.equal(calls.length, 0, 'malformed token never reaches the database');
    db.invoices![0]!.status = 'draft';
    await assert.rejects(render(), isNotFound);
  });

  test('overdue invoice gets a badge', async () => {
    db.invoices![0]!.due_date = '2026-01-01';
    assert.match(await render(), /Amount due<span class="pay-badge">Overdue<\/span>/);
    db.invoices![0]!.due_date = '2999-01-01';
    assert.doesNotMatch(await render(), /Overdue/);
  });

  test('paid invoice: receipt view, no Pay button', async () => {
    Object.assign(db.invoices![0]!, { status: 'paid', amount_paid_paise: 177000, payment_link_status: 'paid', paid_at: '2026-11-20T09:30:00Z' });
    const html = await render();
    assert.match(html, /Paid<\/p><p class="pay-amount">₹1,770.00/);
    assert.match(html, /on 20 Nov 2026, 3:00\spm/i, 'paid time in the business timezone');
    assert.doesNotMatch(html, /pay-button/);
  });

  test('void invoice: cancelled, no Pay button', async () => {
    Object.assign(db.invoices![0]!, { status: 'void', payment_link_status: 'cancelled' });
    const html = await render();
    assert.match(html, /Cancelled/);
    assert.match(html, /nothing to pay/);
    assert.doesNotMatch(html, /pay-button/);
  });

  test('expired link on an open invoice: no Pay button, ask the business', async () => {
    db.invoices![0]!.payment_link_status = 'expired';
    const html = await render();
    assert.match(html, /no longer active\. Please contact Iron Gym/);
    assert.doesNotMatch(html, /pay-button/);
  });

  test('partly paid: shows paid so far and the balance', async () => {
    Object.assign(db.invoices![0]!, { status: 'partially_paid', amount_paid_paise: 77000 });
    const html = await render();
    assert.match(html, /Pay ₹1,000.00/);
    assert.match(html, /<dt>Paid<\/dt><dd>₹770.00<\/dd>/);
    assert.match(html, /<dt>Balance due<\/dt><dd>₹1,000.00<\/dd>/);
  });

  test('link not created yet: preparing (page refreshes itself)', async () => {
    Object.assign(db.invoices![0]!, { razorpay_payment_link_id: null, razorpay_short_url: null, payment_link_status: null });
    const page = await loadPayPage('pubtok123');
    assert.equal(page!.state, 'preparing');
    assert.equal(page!.payUrl, null);
  });

  test('genuine Razorpay redirect before the webhook: confirming', async () => {
    const page = await loadPayPage('pubtok123', callback());
    assert.equal(page!.state, 'confirming');
    assert.equal(page!.payUrl, null, 'no second Pay button while confirming');
  });

  test('forged or mismatched redirects are ignored', async () => {
    const { razorpay_payment_id: _dropped, ...missingField } = callback();
    const cases: Record<string, Record<string, string>> = {
      'bad signature': { ...callback(), razorpay_signature: 'f'.repeat(64) },
      'signed with the webhook secret': callback({}, WEBHOOK_SECRET),
      'another invoice': callback({ razorpay_payment_link_reference_id: '99999999-9999-9999-9999-999999999999' }),
      'another link': callback({ razorpay_payment_link_id: 'plink_OTHER' }),
      'not paid': callback({ razorpay_payment_link_status: 'created' }),
      'missing field': missingField,
    };
    for (const [name, params] of Object.entries(cases)) {
      assert.equal((await loadPayPage('pubtok123', params))!.state, 'pay', name);
    }
  });

  test('redirect after the webhook landed: plain receipt view, no secret read', async () => {
    Object.assign(db.invoices![0]!, { status: 'paid', amount_paid_paise: 177000, payment_link_status: 'paid' });
    calls = [];
    assert.equal((await loadPayPage('pubtok123', callback()))!.state, 'paid');
    assert.equal(credentialReads(), 0);
  });

  test('state rules', () => {
    const s = (status: string, link: string | null, linkStatus: string | null, linkAmount: number | null = null, paid = 0) =>
      basePayState({
        status: status as never, razorpay_payment_link_id: link, razorpay_short_url: link && 'https://rzp.io/x', payment_link_status: linkStatus,
        link_amount_paise: linkAmount, total_paise: 100000, amount_paid_paise: paid,
      });
    assert.equal(s('issued', 'plink', 'created'), 'pay');
    assert.equal(s('partially_paid', 'plink', 'partially_paid'), 'pay');
    assert.equal(s('issued', 'plink', 'paid'), 'confirming');
    assert.equal(s('issued', null, null), 'preparing');
    assert.equal(s('issued', 'plink', 'cancelled'), 'unavailable');
    assert.equal(s('paid', 'plink', 'cancel_failed'), 'paid');
    assert.equal(s('void', 'plink', 'created'), 'void');
    // a cash part payment changed what's due: the old link is being swapped for one with the right amount
    assert.equal(s('partially_paid', 'plink', 'created', 100000, 30000), 'preparing');
    assert.equal(s('partially_paid', 'plink', 'cancelling', 100000, 30000), 'preparing');
    assert.equal(s('partially_paid', 'plink', 'created', 70000, 30000), 'pay');
    assert.equal(s('issued', 'plink', 'created', 100000), 'pay');
  });

  test('replacement link: a redirect counts only with that link’s own reference', async () => {
    Object.assign(db.invoices![0]!, { razorpay_payment_link_id: 'plink_R1', link_generation: 1, link_amount_paise: 177000 });
    const current = callback({ razorpay_payment_link_id: 'plink_R1', razorpay_payment_link_reference_id: `${INV}-r1` });
    assert.equal((await loadPayPage('pubtok123', current))!.state, 'confirming');
    const firstLinkRef = callback({ razorpay_payment_link_id: 'plink_R1' }); // reference of the first link
    assert.equal((await loadPayPage('pubtok123', firstLinkRef))!.state, 'pay');
  });
});

describe('settings', () => {
  const OWNER = 'user-owner';
  const STAFF = 'user-staff';
  const ORG2 = '55555555-5555-5555-5555-555555555555';

  beforeEach(() => {
    Object.assign(db.organizations![0]!, {
      business_type: 'gym', legal_name: null, gstin: null, state_code: null, address: null, invoice_prefix: 'INV', razorpay_key_id: 'rzp_live_KEY12345',
      default_due_days: 7, reminder_offsets: [-3, 0, 3, 7], wa_display_phone: null,
    });
    db.organization_members = [
      { org_id: ORG, user_id: OWNER, role: 'owner' },
      { org_id: ORG, user_id: STAFF, role: 'staff' },
    ];
  });

  const session = (userId: string) => ({
    userId,
    supabase: createClient('http://supabase.test', 'anon', {
      global: { headers: { Authorization: `Bearer jwt:${userId}` } },
      auth: { persistSession: false, autoRefreshToken: false },
    }),
  });
  const form = (fields: Record<string, string>) => {
    const f = new FormData();
    for (const [k, v] of Object.entries({ orgId: ORG, ...fields })) f.set(k, v);
    return f;
  };
  const profile = (over: Record<string, string> = {}) =>
    form({ name: 'Iron Gym', legal_name: '', business_type: 'gym', gstin: '', state_code: '', address: '', invoice_prefix: 'INV', default_due_days: '7', reminder_offsets: '-3, 0, 3, 7', ...over });
  const patches = () => calls.filter((c) => c.method === 'PATCH' && c.url.pathname === '/rest/v1/organizations');
  const forbidden = (e: unknown) => e instanceof AppError && e.status === 403;

  describe('loading', () => {
    test('owner: can edit, sees the webhook URL and which secrets are saved', async () => {
      const view = (await settings.loadSettings(session(OWNER)))!;
      assert.equal(view.canEdit, true);
      assert.equal(view.role, 'owner');
      assert.equal(view.razorpay.webhookUrl, 'https://app.test/api/webhooks/razorpay?t=TOKEN');
      assert.deepEqual([view.razorpay.mode, view.razorpay.hasKeySecret, view.razorpay.hasWebhookSecret], ['live', true, true]);
      assert.equal('razorpay_webhook_token' in view.org, false);
      assert.doesNotMatch(JSON.stringify(view), /v1\.|rzp_secret_test|whsec_test/, 'no secret, sealed or plain, goes to the page');
    });

    test('staff: read-only, and neither the webhook token nor credentials are loaded', async () => {
      const view = (await settings.loadSettings(session(STAFF)))!;
      assert.equal(view.canEdit, false);
      assert.doesNotMatch(JSON.stringify(view), /TOKEN/);
      assert.equal(calls.filter((c) => c.url.pathname === '/rest/v1/org_credentials').length, 0);
    });

    test('several businesses: ?org picks one the user belongs to, anything else falls back', async () => {
      db.organizations!.push({ ...db.organizations![0]!, id: ORG2, name: 'Bright Coaching', razorpay_webhook_token: 'TOKEN2' });
      db.organization_members!.push({ org_id: ORG2, user_id: OWNER, role: 'admin' });
      const pick = async (org?: string, user = OWNER) => (await settings.loadSettings(session(user), org))!.org.id;
      assert.equal(await pick(ORG2), ORG2);
      assert.equal(await pick('99999999-9999-9999-9999-999999999999'), ORG2, 'alphabetical first admin org');
      assert.deepEqual((await settings.loadSettings(session(OWNER)))!.orgs.map((o) => o.name), ['Bright Coaching', 'Iron Gym']);
      db.organization_members = [{ org_id: ORG, user_id: STAFF, role: 'staff' }];
      assert.equal(await pick(ORG2, STAFF), ORG, 'not a member of ORG2');
    });

    test('no business yet', async () => {
      assert.equal(await settings.loadSettings(session('stranger')), null);
    });
  });

  describe('business details', () => {
    test('saves through the user session, normalised', async () => {
      const res = await settings.saveProfile(session(OWNER), profile({
        gstin: ' 27abcde1234f1z5 ', invoice_prefix: 'ig', reminder_offsets: '7, -3 0,3,3', legal_name: 'Iron Gym LLP',
      }));
      assert.deepEqual(res, { ok: true, message: 'Business details saved.' });
      const [patch] = patches();
      assert.equal(patch!.headers.get('authorization'), `Bearer jwt:${OWNER}`, 'written as the user, not the service role');
      assert.equal(patch!.url.searchParams.get('id'), `eq.${ORG}`);
      assert.deepEqual(patch!.body, {
        name: 'Iron Gym', legal_name: 'Iron Gym LLP', business_type: 'gym', gstin: '27ABCDE1234F1Z5', state_code: '27', address: null,
        invoice_prefix: 'IG', default_due_days: 7, reminder_offsets: [-3, 0, 3, 7],
      });
    });

    test('invalid input: field errors and no write', async () => {
      const res = await settings.saveProfile(session(OWNER), profile({
        name: '', gstin: '27ABCDE1234F1Z5', state_code: '29', invoice_prefix: 'INVOICE', default_due_days: '120', reminder_offsets: '-3, 90', business_type: 'bank',
      }));
      assert.equal(res.ok, false);
      assert.deepEqual(Object.keys(res.fieldErrors!).sort(), ['business_type', 'default_due_days', 'invoice_prefix', 'name', 'reminder_offsets', 'state_code']);
      assert.match(res.fieldErrors!.state_code!, /registered in state 27/);
      assert.match((await settings.saveProfile(session(OWNER), profile({ gstin: 'ABC' }))).fieldErrors!.gstin!, /GSTIN/);
      assert.equal(patches().length, 0);
    });

    test('staff, and owners of another business, are refused', async () => {
      await assert.rejects(settings.saveProfile(session(STAFF), profile()), forbidden);
      await assert.rejects(settings.saveProfile(session(OWNER), profile({ orgId: ORG2 })), forbidden);
      await assert.rejects(settings.saveProfile(session(OWNER), profile({ orgId: 'not-a-uuid' })), (e: unknown) => e instanceof AppError && e.status === 400);
      assert.equal(patches().length, 0);
    });

    test('RLS refusing the update is reported, not ignored', async () => {
      // membership row says owner, but the database's own policy disagrees (e.g. role changed meanwhile)
      rpcOverride = {};
      const s = session(OWNER);
      db.organization_members![0]!.role = 'owner';
      const orig = db.organization_members!.slice();
      // the fake RLS reads members at PATCH time: demote between the check and the write
      const realFetch = globalThis.fetch;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === 'PATCH') db.organization_members![0]!.role = 'staff';
        return realFetch(input, init);
      }) as typeof fetch;
      try {
        await assert.rejects(settings.saveProfile(s, profile()), forbidden);
      } finally {
        globalThis.fetch = realFetch;
        db.organization_members = orig;
      }
    });

    test('reminder days parsing', () => {
      const p = settings.parseReminderOffsets;
      assert.deepEqual(p('-3, 0, 3, 7'), [-3, 0, 3, 7]);
      assert.deepEqual(p('7 3 3 -0 +1'), [0, 1, 3, 7]);
      assert.deepEqual(p(''), []);
      assert.deepEqual(p('-30,60'), [-30, 60]);
      assert.match(p('-31') as string, /from -30/);
      assert.match(p('61') as string, /to 60/);
      assert.match(p('1.5') as string, /whole number/);
      assert.match(p('1,2,3,4,5,6,7,8,9') as string, /At most 8/);
    });
  });

  describe('Razorpay', () => {
    const rzp = (over: Record<string, string> = {}) => form({ key_id: 'rzp_test_NEWKEY123', key_secret: 'new_secret', webhook_secret: 'new_whsec', ...over });
    const saves = () => rpcCalls('save_razorpay_credentials');
    const checks = () => calls.filter((c) => c.url.host === 'api.razorpay.com');

    test('checks the keys with Razorpay, then saves them sealed for this org', async () => {
      const res = await settings.connectRazorpay(session(OWNER), rzp());
      assert.deepEqual(res, { ok: true, message: 'Razorpay connected in test mode. 2 invoices waiting on Razorpay will be retried within a minute.' });
      const [check] = checks();
      assert.equal(check!.url.pathname, '/v1/payments');
      assert.equal(check!.headers.get('authorization'), `Basic ${Buffer.from('rzp_test_NEWKEY123:new_secret').toString('base64')}`);
      const [save] = saves();
      assert.equal(save!.headers.get('authorization'), 'Bearer service');
      assert.equal(save!.body.p_key_id, 'rzp_test_NEWKEY123');
      assert.equal(openSecret(save!.body.p_key_secret_enc, credentialContext(ORG, 'razorpay_key_secret')), 'new_secret');
      assert.equal(openSecret(save!.body.p_webhook_secret_enc, credentialContext(ORG, 'razorpay_webhook_secret')), 'new_whsec');
      assert.ok(!JSON.stringify(save!.body).includes('new_secret'), 'plaintext never reaches the database');
    });

    test('same key id with blank secrets: re-checks with the saved secret and keeps both', async () => {
      const res = await settings.connectRazorpay(session(OWNER), rzp({ key_id: 'rzp_live_KEY12345', key_secret: '', webhook_secret: '' }));
      assert.equal(res.ok, true);
      assert.equal(checks()[0]!.headers.get('authorization'), `Basic ${Buffer.from(`rzp_live_KEY12345:${KEY_SECRET}`).toString('base64')}`);
      assert.deepEqual([saves()[0]!.body.p_key_secret_enc, saves()[0]!.body.p_webhook_secret_enc], [null, null]);
    });

    test('missing secrets are field errors: new key id, or nothing saved yet', async () => {
      let res = await settings.connectRazorpay(session(OWNER), rzp({ key_secret: '' }));
      assert.deepEqual(Object.keys(res.fieldErrors!), ['key_secret']);
      db.org_credentials![0]!.razorpay_webhook_secret_enc = null;
      res = await settings.connectRazorpay(session(OWNER), rzp({ key_id: 'rzp_live_KEY12345', key_secret: '', webhook_secret: '' }));
      assert.deepEqual(Object.keys(res.fieldErrors!), ['webhook_secret']);
      res = await settings.connectRazorpay(session(OWNER), rzp({ key_id: 'sk_live_abc' }));
      assert.deepEqual(Object.keys(res.fieldErrors!), ['key_id']);
      assert.equal(checks().length + saves().length, 0);
    });

    test('keys Razorpay rejects are not saved', async () => {
      razorpayMode = 'unauthorized';
      const res = await settings.connectRazorpay(session(OWNER), rzp());
      assert.equal(res.ok, false);
      assert.match(res.fieldErrors!.key_secret!, /rejected/);
      assert.equal(saves().length, 0);
    });

    test('Razorpay down: nothing saved, try again', async () => {
      razorpayMode = 'server_error';
      const res = await settings.connectRazorpay(session(OWNER), rzp());
      assert.match(res.message, /Couldn’t reach Razorpay/);
      assert.equal(res.fieldErrors, undefined);
      assert.equal(saves().length, 0);
    });

    test('staff are refused before anything is checked', async () => {
      await assert.rejects(settings.connectRazorpay(session(STAFF), rzp()), forbidden);
      assert.equal(checks().length + saves().length, 0);
    });
  });

  describe('WhatsApp', () => {
    const wa = (over: Record<string, string> = {}) => form({ phone_number_id: '109876543210', access_token: 'EAAGtoken', ...over });
    const saves = () => rpcCalls('save_whatsapp_number');

    test('reads the number with the token, then saves it with the token sealed', async () => {
      const res = await settings.connectWhatsApp(session(OWNER), wa({ phone_number_id: ' 1098 7654 3210 ' }));
      assert.deepEqual(res, { ok: true, message: 'Connected +91 98123 45678. Invoices and reminders now go out from this number.' });
      const [graph] = metaCalls();
      assert.equal(graph!.method, 'GET');
      assert.equal(graph!.url.pathname, '/v21.0/109876543210');
      assert.equal(graph!.headers.get('authorization'), 'Bearer EAAGtoken');
      const [save] = saves();
      assert.equal(save!.body.p_phone_number_id, '109876543210');
      assert.equal(save!.body.p_display_phone, '+91 98123 45678');
      assert.equal(openSecret(save!.body.p_token_enc, credentialContext(ORG, 'wa_access_token')), 'EAAGtoken');
    });

    test('a token Meta rejects is a field error and nothing is saved', async () => {
      metaMode = 'bad_token';
      const res = await settings.connectWhatsApp(session(OWNER), wa());
      assert.match(res.fieldErrors!.access_token!, /Meta says: Invalid OAuth access token/);
      assert.equal(saves().length, 0);
    });

    test('Meta unreachable: nothing saved', async () => {
      metaMode = 'network';
      assert.match((await settings.connectWhatsApp(session(OWNER), wa())).message, /Couldn’t reach Meta/);
      assert.equal(saves().length, 0);
    });

    test('a number another business already uses', async () => {
      rpcOverride.save_whatsapp_number = () => json(409, { code: '23505', message: 'this WhatsApp number is already connected to another business', details: null, hint: null });
      const res = await settings.connectWhatsApp(session(OWNER), wa());
      assert.match(res.fieldErrors!.phone_number_id!, /already connected to another business/);
    });

    test('bad input never reaches Meta', async () => {
      const res = await settings.connectWhatsApp(session(OWNER), wa({ phone_number_id: '+91 98123 45678', access_token: '' }));
      assert.deepEqual(Object.keys(res.fieldErrors!).sort(), ['access_token', 'phone_number_id']);
      assert.equal(metaCalls().length, 0);
    });

    test('back to the shared number; refused when the server has none', async () => {
      assert.equal((await settings.switchToSharedNumber(session(OWNER), form({}))).ok, true);
      assert.deepEqual(saves()[0]!.body, { p_org_id: ORG, p_phone_number_id: null });
      const saved = process.env.WHATSAPP_PHONE_NUMBER_ID;
      delete process.env.WHATSAPP_PHONE_NUMBER_ID;
      try {
        assert.equal((await settings.switchToSharedNumber(session(OWNER), form({}))).ok, false);
        assert.equal(saves().length, 1);
      } finally {
        process.env.WHATSAPP_PHONE_NUMBER_ID = saved;
      }
      await assert.rejects(settings.switchToSharedNumber(session(STAFF), form({})), forbidden);
    });
  });
});

describe('dashboard', () => {
  const OWNER = 'user-owner';
  const STAFF = 'user-staff';
  const CUST2 = '66666666-6666-6666-6666-666666666666';
  const id = (n: number) => `${n}${n}${n}${n}${n}${n}${n}${n}-aaaa-4aaa-8aaa-aaaaaaaaaaa${n}`;
  const [INV2, INV3, INV4, INV5] = [id(2), id(3), id(4), id(5)];

  beforeEach(() => {
    Object.assign(db.organizations![0]!, { timezone: 'Asia/Kolkata' });
    db.organization_members = [
      { org_id: ORG, user_id: OWNER, role: 'owner' },
      { org_id: ORG, user_id: STAFF, role: 'staff' },
    ];
    db.customers!.push({ id: CUST2, org_id: ORG, name: 'Opted Out', phone_e164: '+919800000002', email: null, wa_opt_in_at: '2026-10-01T00:00:00Z', wa_opted_out_at: '2026-11-02T00:00:00Z' });
    Object.assign(db.customers![0]!, { org_id: ORG });
    const base = db.invoices![0]!; // INV: issued, due 2026-11-26 (= today in the fake summary), ₹1,770
    db.invoices!.push(
      { ...base, id: INV2, invoice_number: 'INV/26-27/00002', status: 'partially_paid', due_date: '2026-11-20', amount_paid_paise: 77000, razorpay_payment_link_id: 'plink_2' },
      { ...base, id: INV3, invoice_number: 'INV/26-27/00003', status: 'paid', amount_paid_paise: 177000, paid_at: '2026-11-25T10:00:00Z', razorpay_payment_link_id: 'plink_3' },
      { ...base, id: INV4, invoice_number: 'INV/26-27/00004', due_date: '2026-12-03', razorpay_payment_link_id: null },
      { ...base, id: INV5, invoice_number: 'INV/26-27/00005', customer_id: CUST2, razorpay_payment_link_id: 'plink_5' },
    );
    db.message_logs!.push(
      { invoice_id: INV, kind: 'invoice', status: 'read', created_at: '2026-11-19T05:00:00Z', error_message: null },
      { invoice_id: INV, kind: 'reminder', status: 'delivered', created_at: '2026-11-26T05:00:00Z', error_message: null }, // 10:30 IST today
      { invoice_id: INV2, kind: 'manual', status: 'failed', created_at: '2026-11-26T04:00:00Z', error_message: 'Message undeliverable' },
    );
  });

  const session = (userId: string) => ({
    userId,
    supabase: createClient('http://supabase.test', 'anon', {
      global: { headers: { Authorization: `Bearer jwt:${userId}` } },
      auth: { persistSession: false, autoRefreshToken: false },
    }),
  });

  describe('loading', () => {
    test('totals, invoices in order of urgency, badges and reminder availability', async () => {
      const view = (await dashboard.loadDashboard(session(STAFF)))!;
      assert.equal(view.summary.collected_paise, 100000);
      assert.deepEqual(
        view.invoices.map((i) => [i.number, i.badge.label, i.badge.detail ?? '', i.duePaise, i.remindBlocked]),
        [
          ['INV/26-27/00002', 'Overdue', '6 days late', 100000, null], // failed reminder today doesn't count
          ['INV/26-27/00001', 'Due today', '', 177000, 'Already reminded today'],
          ['INV/26-27/00005', 'Due today', '', 177000, 'Customer replied STOP'],
          ['INV/26-27/00004', 'Due in 7 days', '', 177000, 'Payment link not ready yet'],
          ['INV/26-27/00003', 'Paid', '', 0, 'Already paid'],
        ],
      );
      const [late, today] = view.invoices;
      assert.equal(late!.partPaid, true);
      assert.deepEqual(late!.lastMessage, { kind: 'manual', status: 'failed', at: '2026-11-26T04:00:00Z', error: 'Message undeliverable' });
      assert.deepEqual(today!.lastMessage?.kind + ':' + today!.lastMessage?.status, 'reminder:delivered', 'latest message wins');
      assert.equal(view.invoices.find((i) => i.number.endsWith('5'))!.customerName, 'Opted Out');
    });

    test('every read goes through the user session (RLS), never the service role', async () => {
      await dashboard.loadDashboard(session(STAFF));
      const supa = calls.filter((c) => c.url.host === 'supabase.test');
      assert.ok(supa.length >= 5);
      assert.deepEqual([...new Set(supa.map((c) => c.headers.get('authorization')))], [`Bearer jwt:${STAFF}`]);
      assert.deepEqual(rpcCalls('dashboard_summary')[0]!.body, { p_org_id: ORG });
    });

    test('no business: null', async () => {
      assert.equal(await dashboard.loadDashboard(session('stranger')), null);
    });

    test('the button rules match the database function', () => {
      const open = { status: 'issued', razorpay_payment_link_id: 'plink' };
      const ok = { wa_opt_in_at: 'x', wa_opted_out_at: null };
      assert.equal(dashboard.remindBlockedReason(open, ok, false), null);
      assert.equal(dashboard.remindBlockedReason({ ...open, status: 'void' }, ok, false), 'Not open');
      assert.equal(dashboard.remindBlockedReason(open, { ...ok, wa_opt_in_at: null }, false), 'No WhatsApp consent recorded');
      assert.equal(dashboard.remindBlockedReason(open, undefined, false), 'Customer not found');
    });
  });

  describe('WhatsApp consent', () => {
    const NOCONSENT = '77777777-7777-4777-8777-777777777777';
    const customer = (cid: string) => db.customers!.find((c) => c.id === cid)!;
    const patches = () => calls.filter((c) => c.method === 'PATCH' && c.url.pathname === '/rest/v1/customers');

    test('the dashboard row says which customers can have consent recorded', async () => {
      db.customers!.push({ id: NOCONSENT, org_id: ORG, name: 'No Consent', phone_e164: '+919800000003', email: null, wa_opt_in_at: null, wa_opted_out_at: null });
      db.invoices!.find((i) => i.id === INV4)!.customer_id = NOCONSENT;
      const view = (await dashboard.loadDashboard(session(STAFF)))!;
      const flags = Object.fromEntries(view.invoices.map((i) => [i.number, [i.customerId, i.consentMissing]]));
      assert.deepEqual(flags['INV/26-27/00004'], [NOCONSENT, true]);
      assert.deepEqual(flags['INV/26-27/00001'], [CUST, false], 'already consented');
      assert.deepEqual(flags['INV/26-27/00005'], [CUST2, false], 'replied STOP: consent can’t be recorded over it');
    });

    test('recorded through the user session, only where none is on record and there was no STOP', async () => {
      db.customers!.push({ id: NOCONSENT, org_id: ORG, name: 'No Consent', phone_e164: '+919800000003', email: null, wa_opt_in_at: null, wa_opted_out_at: null });
      const res = await dashboard.recordWhatsAppConsent(session(STAFF), NOCONSENT);
      assert.deepEqual(res, { ok: true, message: 'Consent recorded. You can send WhatsApp reminders now.' });
      const [patch] = patches();
      assert.equal(patch!.headers.get('authorization'), `Bearer jwt:${STAFF}`, 'RLS decides, not the service role');
      assert.deepEqual(
        [...patch!.url.searchParams].filter(([k]) => k !== 'select'),
        [['id', `eq.${NOCONSENT}`], ['wa_opt_in_at', 'is.null'], ['wa_opted_out_at', 'is.null']],
      );
      assert.equal(customer(NOCONSENT).wa_opt_in_source, 'dashboard');
      assert.ok(customer(NOCONSENT).wa_opt_in_at, 'timestamp set');
    });

    test('a STOP is never overridden; existing consent is left alone; bad ids are refused', async () => {
      assert.deepEqual(await dashboard.recordWhatsAppConsent(session(STAFF), CUST2), {
        ok: false,
        message: 'This customer replied STOP. Only they can turn messages back on, by replying START.',
      });
      assert.equal(customer(CUST2).wa_opted_out_at, '2026-11-02T00:00:00Z');
      assert.equal(customer(CUST2).wa_opt_in_at, '2026-10-01T00:00:00Z');

      assert.deepEqual(await dashboard.recordWhatsAppConsent(session(STAFF), CUST), { ok: true, message: 'Consent was already recorded.' });
      assert.equal(customer(CUST).wa_opt_in_at, '2026-11-01T00:00:00Z', 'original consent time kept');

      await assert.rejects(dashboard.recordWhatsAppConsent(session(STAFF), 'nope'), /Missing customer id/);
      await assert.rejects(dashboard.recordWhatsAppConsent(session(STAFF), '99999999-9999-4999-8999-999999999999'), /Customer not found/);
    });
  });

  describe('manual reminder', () => {
    test('queued by the database as the user, then sent at once with the reminder template', async () => {
      const res = await dashboard.sendReminder(session(STAFF), INV2);
      assert.deepEqual(res, { ok: true, message: 'Reminder sent on WhatsApp.' });
      const [queue] = rpcCalls('send_manual_reminder');
      assert.equal(queue!.headers.get('authorization'), `Bearer jwt:${STAFF}`, 'rules checked with the user’s identity');
      assert.deepEqual(queue!.body, { p_invoice_id: INV2 });
      const [meta] = metaCalls();
      assert.equal(meta!.body.template.name, 'payment_reminder');
      assert.equal(meta!.body.to, '919812345678');
      assert.equal(meta!.body.template.components[0].parameters[1].text, '₹1,000.00', 'balance after the part payment');
      assert.equal(db.message_logs!.find((m) => m.kind === 'manual' && m.status === 'accepted')!.invoice_id, INV2);
    });

    test('refusals from the database are explained, and nothing is sent', async () => {
      for (const [result, text] of [['duplicate', /already got a reminder/], ['opted_out', /replied STOP/], ['no_opt_in', /consent/], ['no_link', /payment link/], ['not_open', /paid or cancelled/]] as const) {
        rpcOverride.send_manual_reminder = () => json(200, { result });
        const res = await dashboard.sendReminder(session(OWNER), INV);
        assert.equal(res.ok, false, result);
        assert.match(res.message, text, result);
      }
      assert.equal(metaCalls().length, 0);
    });

    test('WhatsApp busy: still queued, the dispatcher retries', async () => {
      metaMode = 'rate_limited';
      assert.deepEqual(await dashboard.sendReminder(session(OWNER), INV2), { ok: true, message: 'Reminder queued. It will go out within a minute.' });
    });

    test('someone else’s invoice, or a bad id', async () => {
      rpcOverride.send_manual_reminder = () => json(403, { code: '42501', message: 'not allowed', details: null, hint: null });
      await assert.rejects(dashboard.sendReminder(session(OWNER), INV), (e: unknown) => e instanceof AppError && e.status === 404);
      await assert.rejects(dashboard.sendReminder(session(OWNER), 'nope'), (e: unknown) => e instanceof AppError && e.status === 400);
    });
  });

  describe('customer import', () => {
    const csv = [
      'name,phone,email,whatsapp_opt_in',
      'Ravi Kumar,98123 45678,,yes', //       2: already a customer
      'Meera Iyer,9876543210,meera@example.com,yes', // 3: new, consent
      'Kabir,9123456780,,no', //              4: new, no consent
      'Broken,12345,,yes', //                 5: bad phone
    ].join('\n');
    const inserts = () => calls.filter((c) => c.method === 'POST' && c.url.pathname === '/rest/v1/customers');

    test('inserts new customers as the user, skips existing and invalid rows', async () => {
      const res = await dashboard.importCustomers(session(STAFF), ORG, csv);
      assert.equal(res.ok, true);
      assert.equal(res.imported, 2);
      assert.deepEqual(res.skipped.map((s) => s.line), [2, 5]);
      assert.match(res.skipped[0]!.message, /already a customer/);
      assert.equal(res.message, 'Imported 2 customers. Skipped 2 rows. 1 has no WhatsApp consent, so they won’t get messages until it’s recorded.');

      const [insert] = inserts();
      assert.equal(insert!.headers.get('authorization'), `Bearer jwt:${STAFF}`);
      assert.deepEqual(insert!.body.map((r: Row) => [r.org_id, r.name, r.phone_e164, r.wa_opt_in_source, r.wa_opt_in_at !== null]), [
        [ORG, 'Meera Iyer', '+919876543210', 'import', true],
        [ORG, 'Kabir', '+919123456780', null, false],
      ]);
      const [lookup] = calls.filter((c) => c.method === 'GET' && c.url.pathname === '/rest/v1/customers');
      assert.equal(lookup!.url.searchParams.get('org_id'), `eq.${ORG}`, 'duplicates checked within this business only');
    });

    test('importing the same file again adds nobody', async () => {
      await dashboard.importCustomers(session(OWNER), ORG, csv);
      calls = [];
      const again = await dashboard.importCustomers(session(OWNER), ORG, csv);
      assert.equal(again.imported, 0);
      assert.equal(again.ok, false, 'line 5 is still invalid');
      assert.equal(inserts().length, 0);
    });

    test('only members can import; an unusable file inserts nothing', async () => {
      await assert.rejects(dashboard.importCustomers(session('stranger'), ORG, csv), (e: unknown) => e instanceof AppError && e.status === 403);
      const res = await dashboard.importCustomers(session(OWNER), ORG, 'email\nx@y.z');
      assert.equal(res.ok, false);
      assert.match(res.message, /“name” and “phone”/);
      assert.equal(inserts().length, 0);
    });
  });
});

describe('sign-in', () => {
  const anonClient = () => createClient('http://supabase.test', 'anon', { auth: { persistSession: false, autoRefreshToken: false } });
  const form = (fields: Record<string, string>) => {
    const f = new FormData();
    for (const [k, v] of Object.entries(fields)) f.set(k, v);
    return f;
  };
  const authCalls = (route: string) => calls.filter((c) => c.url.pathname === `/auth/v1/${route}`);

  test('next: only paths on this site', () => {
    const s = auth.safeNext;
    assert.equal(s('/settings?org=1'), '/settings?org=1');
    assert.equal(s('/dashboard#x'), '/dashboard');
    for (const bad of ['//evil.com', '/.//evil.com', '/x/..//evil.com', '/%2e//evil.com', 'https://evil.com', '/\\evil.com', 'evil', '', undefined, ['/a'], '/login', '/auth/confirm?x=1']) {
      assert.equal(s(bad), '/dashboard', String(bad));
    }
  });

  test('step 1 emails a code and a link back to /auth/confirm with the next page', async () => {
    const state = await auth.sendLoginCode(anonClient(), form({ email: ' Owner@Example.COM ', next: '/settings?org=1' }), 'https://app.test');
    assert.deepEqual(state, { step: 'code', email: 'owner@example.com', next: '/settings?org=1', message: 'We emailed a code to owner@example.com. It works for a few minutes.' });
    const [otp] = authCalls('otp');
    assert.equal(otp!.body.email, 'owner@example.com');
    assert.equal(otp!.body.create_user, true, 'first sign-in creates the account');
    assert.equal(otp!.url.searchParams.get('redirect_to'), 'https://app.test/auth/confirm?next=%2Fsettings%3Forg%3D1');
  });

  test('step 1: bad email never reaches Supabase; rate limit is explained', async () => {
    assert.match((await auth.sendLoginCode(anonClient(), form({ email: 'nope' }), 'https://app.test')).error!, /valid email/);
    assert.equal(authCalls('otp').length, 0);
    const busy = await auth.sendLoginCode(anonClient(), form({ email: 'busy@example.com' }), 'https://app.test');
    assert.equal(busy.step, 'email');
    assert.match(busy.error!, /Wait a minute/);
  });

  test('step 2: right code signs in and goes to next; a hostile next is ignored', async () => {
    assert.deepEqual(await auth.verifyLoginCode(anonClient(), form({ email: 'owner@example.com', code: '123 456', next: '/settings' })), { redirectTo: '/settings' });
    assert.deepEqual(authCalls('verify')[0]!.body, { email: 'owner@example.com', token: '123456', type: 'email', gotrue_meta_security: {} });
    assert.deepEqual(await auth.verifyLoginCode(anonClient(), form({ email: 'owner@example.com', code: '123456', next: '//evil.com' })), { redirectTo: '/dashboard' });
  });

  test('step 2: wrong code stays on the code step; junk never reaches Supabase', async () => {
    const wrong = await auth.verifyLoginCode(anonClient(), form({ email: 'owner@example.com', code: '999999', next: '/dashboard' }));
    assert.deepEqual([('step' in wrong) && wrong.step, ('error' in wrong) && /wrong or has expired/.test(wrong.error!)], ['code', true]);
    calls = [];
    const junk = await auth.verifyLoginCode(anonClient(), form({ email: 'owner@example.com', code: 'abc' }));
    assert.match(('error' in junk && junk.error) || '', /digits only/);
    assert.equal(authCalls('verify').length, 0);
  });

  test('email link: verified only with a plausible hash and type', async () => {
    assert.equal(await auth.confirmEmailLink(anonClient(), 'goodhash_0123456789', 'email'), true);
    assert.deepEqual(authCalls('verify')[0]!.body, { token_hash: 'goodhash_0123456789', type: 'email', gotrue_meta_security: {} });
    assert.equal(await auth.confirmEmailLink(anonClient(), 'badhash_0123456789', 'email'), false);
    calls = [];
    assert.equal(await auth.confirmEmailLink(anonClient(), 'goodhash_0123456789', 'recovery'), false);
    assert.equal(await auth.confirmEmailLink(anonClient(), 'x"><', 'email'), false);
    assert.equal(authCalls('verify').length, 0);
  });

  test('welcome: creates the business as the signed-in user', async () => {
    const session = { userId: 'user-new', supabase: createClient('http://supabase.test', 'anon', { global: { headers: { Authorization: 'Bearer jwt:user-new' } }, auth: { persistSession: false } }) };
    assert.deepEqual(await auth.createBusiness(session, form({ name: '  Bright   Tuition ', business_type: 'coaching' })), { orgId: 'org-new' });
    const [rpc] = rpcCalls('create_organization');
    assert.deepEqual(rpc!.body, { p_name: 'Bright Tuition', p_business_type: 'coaching' });
    assert.equal(rpc!.headers.get('authorization'), 'Bearer jwt:user-new', 'the database makes this user the owner');
    assert.deepEqual(await auth.createBusiness(session, form({ name: '' })), { error: 'Enter your business name.', field: 'name' });
    assert.equal((await auth.createBusiness(session, form({ name: 'X', business_type: 'bank' }))).hasOwnProperty('error'), true);
    assert.equal(rpcCalls('create_organization').length, 1);
  });

  describe('middleware', () => {
    const cookieFor = (sub: string) => `sb-supabase-auth-token=base64-${Buffer.from(JSON.stringify(authSession(sub))).toString('base64url')}`;
    const run = (path: string, init: { cookie?: string; method?: string } = {}) =>
      middleware(new NextRequest(`https://app.test${path}`, { method: init.method ?? 'GET', headers: init.cookie ? { cookie: init.cookie } : {} }));

    test('signed out: to /login, remembering where they were going', async () => {
      const res = await run('/dashboard?org=abc');
      assert.equal(res.status, 307);
      assert.equal(res.headers.get('location'), 'https://app.test/login?next=%2Fdashboard%3Forg%3Dabc');
    });

    test('signed in: through, after Supabase confirms the session', async () => {
      const res = await run('/settings', { cookie: cookieFor('user-owner') });
      assert.equal(res.headers.get('x-middleware-next'), '1');
      assert.equal(authCalls('user')[0]!.headers.get('authorization'), `Bearer ${authSession('user-owner').access_token}`);
    });

    test('a session Supabase no longer accepts is treated as signed out', async () => {
      assert.equal((await run('/dashboard', { cookie: cookieFor('revoked') })).status, 307);
    });

    test('server actions pass through, so the action can answer "please sign in"', async () => {
      assert.equal((await run('/dashboard', { method: 'POST' })).headers.get('x-middleware-next'), '1');
    });

    test('only staff pages and invitations are matched (pay links and webhooks never are)', async () => {
      const { config } = await import('@/middleware');
      assert.deepEqual(config.matcher, ['/dashboard/:path*', '/settings/:path*', '/welcome/:path*', '/invite/:path*']);
    });
  });
});

// ---- payment link replacement --------------------------------------------------------
describe('payment link replacement (the amount due changed)', () => {
  const invoice = () => db.invoices![0]!;
  const razorpayCalls = () => calls.filter((c) => c.url.host === 'api.razorpay.com');
  const dispatch = async () =>
    (await dispatchPOST(new NextRequest('http://localhost/api/jobs/dispatch', { method: 'POST', headers: { authorization: 'Bearer cron_test' } }))).json();

  test('a replacement link gets the next reference and records what it charges', async () => {
    Object.assign(invoice(), { status: 'partially_paid', amount_paid_paise: 70000, razorpay_payment_link_id: null, razorpay_short_url: null, payment_link_status: null, link_generation: 2 });
    await ensurePaymentLink(INV);
    const [create] = razorpayCalls();
    assert.deepEqual([create!.body.reference_id, create!.body.amount], [`${INV}-r2`, 107000]);
    assert.equal(rpcCalls('attach_payment_link')[0]!.body.p_amount_paise, 107000);
  });

  test('duplicate reference on a replacement: looks up that generation', async () => {
    razorpayMode = 'duplicate';
    Object.assign(invoice(), { razorpay_payment_link_id: null, razorpay_short_url: null, payment_link_status: null, link_generation: 1 });
    await ensurePaymentLink(INV);
    const get = razorpayCalls().find((c) => c.method === 'GET');
    assert.equal(get!.url.searchParams.get('reference_id'), `${INV}-r1`);
  });

  test('the old link is never handed out once the amount changed', async () => {
    Object.assign(invoice(), { status: 'partially_paid', amount_paid_paise: 70000, link_amount_paise: 177000 });
    await assert.rejects(ensurePaymentLink(INV), (e: unknown) => e instanceof AppError && e.status === 409 && /amount due changed/.test(e.message));
    assert.equal(razorpayCalls().length, 0);
  });

  test('dispatcher: cancels the old link, then makes one for the balance', async () => {
    Object.assign(invoice(), { status: 'partially_paid', amount_paid_paise: 70000, link_amount_paise: 177000 }); // ₹700 paid in cash
    const first = await dispatch();
    assert.deepEqual(first.cancels, { done: 1, retrying: 0, failed: 0 });
    assert.equal(razorpayCalls()[0]!.url.pathname, '/v1/payment_links/plink_TEST1/cancel');
    assert.deepEqual([invoice().razorpay_payment_link_id, invoice().link_generation], [null, 1]);

    const second = await dispatch();
    assert.equal(second.links.attached, 1);
    const create = razorpayCalls().find((c) => c.method === 'POST' && c.url.pathname === '/v1/payment_links');
    assert.deepEqual([create!.body.amount, create!.body.reference_id], [107000, `${INV}-r1`]);
    assert.deepEqual([invoice().razorpay_payment_link_id, invoice().link_amount_paise], ['plink_NEW', 107000]);

    const third = await dispatch();
    assert.deepEqual([third.cancels.done, third.links.attached], [0, 0], 'the new link is left alone');
  });

  test('an invoice part-paid before it had any link gets one', async () => {
    Object.assign(invoice(), { status: 'partially_paid', amount_paid_paise: 77000, razorpay_payment_link_id: null, razorpay_short_url: null, payment_link_status: null, link_next_attempt_at: 0 });
    const res = await dispatch();
    assert.equal(res.links.attached, 1);
    assert.equal(razorpayCalls()[0]!.body.amount, 100000);
  });
});

// ---- team ---------------------------------------------------------------------------------
describe('team', () => {
  const ME = 'aaaaaaaa-0000-4000-8000-000000000001';
  const OTHER = 'aaaaaaaa-0000-4000-8000-000000000002';
  const INVITE = 'bbbbbbbb-0000-4000-8000-000000000001';
  const TOKEN = 'f'.repeat(64);
  const session = (userId: string) => ({
    userId,
    supabase: createClient('http://supabase.test', 'anon', { global: { headers: { Authorization: `Bearer jwt:${userId}` } }, auth: { persistSession: false } }),
  });
  const form = (fields: Record<string, string>) => {
    const f = new FormData();
    for (const [k, v] of Object.entries({ orgId: ORG, ...fields })) f.set(k, v);
    return f;
  };
  const err = (code: string, message: string, status = 400) => json(status, { code, message, details: null, hint: null });
  const invite = (email = 'x@example.com') => team.inviteMember(session(ME), form({ email, role: 'staff' }));

  test('team list: members and open invitations, through the user session; staff get nothing', async () => {
    rpcOverride.list_team = () => json(200, {
      members: [{ user_id: ME, email: 'me@example.com', role: 'owner', joined_at: 't1' }, { user_id: OTHER, email: null, role: 'staff', joined_at: 't2' }],
      invitations: [{ id: INVITE, email: 'new@example.com', role: 'staff', created_at: 'c', expires_at: 'e', expired: false }],
    });
    const t = (await team.loadTeam(session(ME), ORG))!;
    assert.deepEqual(t.members.map((m) => [m.email, m.role, m.isMe]), [['me@example.com', 'owner', true], ['(no email)', 'staff', false]]);
    assert.deepEqual(t.invitations.map((i) => [i.id, i.email, i.expired]), [[INVITE, 'new@example.com', false]]);
    assert.equal(rpcCalls('list_team')[0]!.headers.get('authorization'), `Bearer jwt:${ME}`);
    rpcOverride.list_team = () => err('42501', 'not allowed', 403);
    assert.equal(await team.loadTeam(session(OTHER), ORG), null);
  });

  test('invite: the form is checked first, then the one-time link comes back', async () => {
    assert.equal((await team.inviteMember(session(ME), form({ email: 'nope', role: 'staff' }))).fieldErrors!.email, 'Enter a valid email address.');
    assert.equal((await team.inviteMember(session(ME), form({ email: 'a@b.in', role: 'owner' }))).fieldErrors!.role, 'Pick staff or admin.');
    assert.equal(rpcCalls('invite_member').length, 0);

    rpcOverride.invite_member = () => json(200, { result: 'invited', invitation_id: INVITE, token: TOKEN, expires_at: 'e' });
    const ok = await team.inviteMember(session(ME), form({ email: ' New@Example.com ', role: 'admin' }));
    assert.equal(ok.ok, true);
    assert.equal(ok.link, `https://app.test/invite/${TOKEN}`);
    assert.match(ok.message, /^Invitation created\. Send new@example\.com this link\. They sign in with that email to join\./);
    assert.deepEqual(rpcCalls('invite_member')[0]!.body, { p_org_id: ORG, p_email: 'new@example.com', p_role: 'admin' });
    assert.equal(rpcCalls('invite_member')[0]!.headers.get('authorization'), `Bearer jwt:${ME}`);
  });

  test('invite: renewals, existing members and refusals are explained', async () => {
    rpcOverride.invite_member = () => json(200, { result: 'renewed', token: TOKEN });
    assert.match((await invite()).message, /new link \(the old one no longer works\)/);
    rpcOverride.invite_member = () => json(200, { result: 'already_member' });
    assert.deepEqual(await invite(), { ok: false, message: 'x@example.com is already in this business.' });
    rpcOverride.invite_member = () => err('42501', 'only owners can invite admins', 403);
    assert.match((await invite()).message, /Only owners can invite admins/);
    rpcOverride.invite_member = () => err('42501', 'not allowed', 403);
    assert.match((await invite()).message, /can’t invite people/);
    rpcOverride.invite_member = () => err('54000', 'too many open invitations');
    assert.match((await invite()).message, /50 open invitations/);
    rpcOverride.invite_member = () => err('XX000', 'boom', 500);
    await assert.rejects(invite(), /invite_member failed/);
  });

  test('roles, removal and cancelling: the database decides, the messages explain', async () => {
    rpcOverride.set_member_role = () => err('23514', 'a business needs at least one owner');
    assert.deepEqual(await team.changeRole(session(ME), form({ userId: ME, role: 'staff' })), { ok: false, message: 'A business needs at least one owner. Make someone else an owner first.' });
    rpcOverride.set_member_role = () => json(200, null);
    assert.deepEqual(await team.changeRole(session(ME), form({ userId: OTHER, role: 'admin' })), { ok: true, message: 'Role changed to admin.' });
    assert.deepEqual(rpcCalls('set_member_role').at(-1)!.body, { p_org_id: ORG, p_user_id: OTHER, p_role: 'admin' });
    assert.equal((await team.changeRole(session(ME), form({ userId: OTHER, role: 'boss' }))).ok, false);

    await assert.rejects(team.removeMember(session(ME), form({ userId: 'not-a-uuid' })), (e: unknown) => e instanceof AppError && e.status === 400);
    rpcOverride.remove_member = () => json(200, null);
    assert.deepEqual(await team.removeMember(session(ME), form({ userId: OTHER })), { ok: true, message: 'Removed. They can no longer open this business.', left: false });
    assert.deepEqual(await team.removeMember(session(ME), form({ userId: ME })), { ok: true, message: 'You left the business.', left: true });
    rpcOverride.remove_member = () => err('42501', 'not allowed', 403);
    assert.equal((await team.removeMember(session(ME), form({ userId: OTHER }))).message, 'You can’t change this person’s access.');

    rpcOverride.revoke_invitation = () => json(200, true);
    assert.deepEqual(await team.revokeInvitation(session(ME), form({ invitationId: INVITE })), { ok: true, message: 'Invitation cancelled. Its link no longer works.' });
    rpcOverride.revoke_invitation = () => json(200, false);
    assert.match((await team.revokeInvitation(session(ME), form({ invitationId: INVITE }))).message, /already used or cancelled/);
  });

  test('the person invited: preview, join by link or by id', async () => {
    assert.deepEqual(await team.previewInvitation(session(ME), 'short'), { status: 'not_found' });
    assert.equal(rpcCalls('invitation_by_token').length, 0, 'malformed tokens never reach the database');
    rpcOverride.invitation_by_token = () =>
      json(200, { status: 'pending', org_id: null, org_name: 'Iron Gym', role: 'staff', email_hint: 'n***@example.com', for_me: true, already_member: false });
    assert.deepEqual(await team.previewInvitation(session(ME), TOKEN), {
      status: 'pending', orgId: null, orgName: 'Iron Gym', role: 'staff', emailHint: 'n***@example.com', forMe: true, alreadyMember: false,
    });

    rpcOverride.accept_invitation = () => json(200, { result: 'joined', org_id: ORG });
    assert.deepEqual(await team.acceptInvitation(session(ME), { token: TOKEN }), { joined: true, orgId: ORG });
    assert.deepEqual(rpcCalls('accept_invitation')[0]!.body, { p_token: TOKEN });
    rpcOverride.accept_invitation = () => json(200, { result: 'wrong_email', email_hint: 'n***@example.com' });
    assert.deepEqual(await team.acceptInvitation(session(OTHER), { token: TOKEN }), {
      joined: false, reason: 'wrong_email', message: 'This invitation is for n***@example.com. Sign in with that email to join.',
    });
    rpcOverride.accept_invitation = () => json(200, { result: 'expired' });
    const expired = await team.acceptInvitation(session(ME), { invitationId: INVITE });
    assert.match(!expired.joined ? expired.message : '', /expired/);
    assert.deepEqual(rpcCalls('accept_invitation').at(-1)!.body, { p_invitation_id: INVITE });

    calls = [];
    assert.equal((await team.acceptInvitation(session(ME), { invitationId: 'nope' })).joined, false);
    assert.equal((await team.acceptInvitation(session(ME), { token: 'nope' })).joined, false);
    assert.equal(rpcCalls('accept_invitation').length, 0);
  });

  test('open invitations for the signed-in user', async () => {
    db.my_invitations = [{ id: INVITE, org_id: ORG, org_name: 'Iron Gym', role: 'admin', invited_by_email: 'boss@example.com', expires_at: 'e' }];
    assert.deepEqual(await team.myInvitations(session(ME)), [{ id: INVITE, orgId: ORG, orgName: 'Iron Gym', role: 'admin', invitedBy: 'boss@example.com', expiresAt: 'e' }]);
    assert.equal(rpcCalls('my_invitations')[0]!.headers.get('authorization'), `Bearer jwt:${ME}`);
  });
});

// ---- dashboard: needs attention, paging, invitations ---------------------------------------
describe('dashboard extras', () => {
  const OWNER = 'user-owner';
  const STAFF = 'user-staff';
  beforeEach(() => {
    Object.assign(db.organizations![0]!, { timezone: 'Asia/Kolkata' });
    db.organization_members = [
      { org_id: ORG, user_id: OWNER, role: 'owner' },
      { org_id: ORG, user_id: STAFF, role: 'staff' },
    ];
  });
  const session = (userId: string) => ({
    userId,
    supabase: createClient('http://supabase.test', 'anon', { global: { headers: { Authorization: `Bearer jwt:${userId}` } }, auth: { persistSession: false } }),
  });
  const err = (code: string, message: string, status = 400) => json(status, { code, message, details: null, hint: null });
  const retry = () => dashboard.retryPaymentLink(session(STAFF), INV);

  test('needs-attention items and invitations come with the dashboard; unknown kinds are dropped', async () => {
    db.attention = [
      { kind: 'link_parked', invoice_id: INV, invoice_number: 'INV/26-27/00001', customer_name: 'Ravi Kumar', amount_paise: 177000, detail: 'Razorpay is not connected', since: 't' },
      { kind: 'from_the_future', invoice_id: INV, invoice_number: null, customer_name: null, amount_paise: 1, detail: null, since: null },
    ];
    db.my_invitations = [{ id: 'i1', org_id: 'o2', org_name: 'Other Gym', role: 'staff', invited_by_email: null, expires_at: 'e' }];
    const view = (await dashboard.loadDashboard(session(STAFF)))!;
    assert.deepEqual(view.attention, [
      { kind: 'link_parked', invoiceId: INV, number: 'INV/26-27/00001', customerName: 'Ravi Kumar', amountPaise: 177000, detail: 'Razorpay is not connected', since: 't' },
    ]);
    assert.deepEqual(view.invitations.map((i) => i.orgName), ['Other Gym']);
    assert.equal(rpcCalls('dashboard_attention')[0]!.headers.get('authorization'), `Bearer jwt:${STAFF}`);
  });

  test('more unpaid invoices on request, 500 at a time, up to 5,000', async () => {
    const limit = () => calls.find((c) => c.url.pathname === '/rest/v1/invoices' && c.url.searchParams.get('status')?.startsWith('in.'))!.url.searchParams.get('limit');
    const cases: [number | undefined, string, number][] = [[undefined, '501', 500], [1000, '1001', 1000], [10 ** 9, '5001', 5000], [-5, '501', 500], [Number.NaN, '501', 500]];
    for (const [asked, sent, reported] of cases) {
      calls = [];
      const view = (await dashboard.loadDashboard(session(OWNER), undefined, new Date(), asked))!;
      assert.deepEqual([limit(), view.openLimit], [sent, reported], String(asked));
    }
  });

  test('try again: a parked link is created on the spot', async () => {
    Object.assign(db.invoices![0]!, { razorpay_payment_link_id: null, razorpay_short_url: null, payment_link_status: null, link_next_attempt_at: null });
    rpcOverride.retry_payment_link = () => json(200, 'link_queued');
    assert.deepEqual(await retry(), { ok: true, message: 'Payment link created. The customer gets it on WhatsApp within a minute.' });
    assert.equal(rpcCalls('retry_payment_link')[0]!.headers.get('authorization'), `Bearer jwt:${STAFF}`, 'the database checks membership first');
    assert.equal(db.invoices![0]!.razorpay_payment_link_id, 'plink_NEW');
  });

  test('try again: not connected, refused, and the other answers', async () => {
    Object.assign(db.invoices![0]!, { razorpay_payment_link_id: null, razorpay_short_url: null, payment_link_status: null });
    rpcOverride.retry_payment_link = () => json(200, 'link_queued');
    db.organizations![0]!.razorpay_key_id = null;
    assert.match((await retry()).message, /Razorpay isn’t connected/);
    db.organizations![0]!.razorpay_key_id = 'rzp_live_KEY';
    razorpayMode = 'unauthorized';
    const refused = await retry();
    assert.deepEqual([refused.ok, /Razorpay refused: Authentication failed/.test(refused.message)], [false, true]);

    const answers: [string, RegExp][] = [['cancel_queued', /Cancelling the payment link again/], ['already_queued', /already on its way/], ['nothing_to_do', /Nothing to fix/]];
    for (const [answer, message] of answers) {
      rpcOverride.retry_payment_link = () => json(200, answer);
      assert.match((await retry()).message, message);
    }
    rpcOverride.retry_payment_link = () => err('42501', 'not allowed', 403);
    await assert.rejects(retry(), (e: unknown) => e instanceof AppError && e.status === 404);
    await assert.rejects(dashboard.retryPaymentLink(session(STAFF), 'nope'), (e: unknown) => e instanceof AppError && e.status === 400);
  });

  test('refunds: marked done through the user session', async () => {
    rpcOverride.mark_refund_settled = () => json(200, true);
    assert.deepEqual(await dashboard.markRefundSettled(session(OWNER), INV, 'rfnd_1'), { ok: true, message: 'Marked as refunded.' });
    assert.deepEqual(rpcCalls('mark_refund_settled')[0]!.body, { p_invoice_id: INV, p_note: 'rfnd_1' });
    assert.equal(rpcCalls('mark_refund_settled')[0]!.headers.get('authorization'), `Bearer jwt:${OWNER}`);
    await dashboard.markRefundSettled(session(OWNER), INV, '');
    assert.equal(rpcCalls('mark_refund_settled')[1]!.body.p_note, null);
    rpcOverride.mark_refund_settled = () => json(200, false);
    assert.match((await dashboard.markRefundSettled(session(OWNER), INV, '')).message, /already marked/);
    rpcOverride.mark_refund_settled = () => err('42501', 'not allowed', 403);
    assert.deepEqual(await dashboard.markRefundSettled(session(STAFF), INV, ''), { ok: false, message: 'Only owners and admins can mark a refund as done.' });
    rpcOverride.mark_refund_settled = () => err('22023', 'nothing to refund on this invoice');
    assert.match((await dashboard.markRefundSettled(session(OWNER), INV, '')).message, /nothing to refund/);
  });
});
