import { NextResponse, type NextRequest } from 'next/server';
import { AppError } from '@/lib/errors';
import { ensurePaymentLink } from '@/lib/payment-links';
import { RazorpayError } from '@/lib/razorpay';
import { createSupabaseServerClient } from '@/lib/supabase/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * POST /api/invoices/create-link   { "invoiceId": "<uuid>" }
 *
 * Creates (or returns the existing) Razorpay UPI Payment Link for an issued
 * invoice and queues the WhatsApp invoice message.
 * 201 = new link, 200 = link already existed.
 */
export async function POST(req: NextRequest) {
  // JSON only. A cross-site <form> can't send application/json without a CORS
  // preflight, which keeps this cookie-authenticated route out of CSRF reach.
  if (!req.headers.get('content-type')?.toLowerCase().startsWith('application/json')) {
    return fail(415, 'Content-Type must be application/json');
  }
  const body = (await req.json().catch(() => null)) as { invoiceId?: unknown } | null;
  const invoiceId = typeof body?.invoiceId === 'string' ? body.invoiceId : '';
  if (!UUID.test(invoiceId)) return fail(400, 'invoiceId must be a UUID');

  const supabase = createSupabaseServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return fail(401, 'Not signed in');

  // Authorisation: read through the user's session. RLS returns the row only
  // to members of the invoice's organisation. Everything after this point
  // uses the service role.
  const { data: visible, error } = await supabase.from('invoices').select('id').eq('id', invoiceId).maybeSingle();
  if (error) {
    console.error('create-link: invoice lookup failed', error.message);
    return fail(500, 'Could not load invoice');
  }
  if (!visible) return fail(404, 'Invoice not found');

  try {
    const link = await ensurePaymentLink(invoiceId);
    return NextResponse.json(link, { status: link.created ? 201 : 200 });
  } catch (err) {
    if (err instanceof AppError) return fail(err.status, err.message);
    if (err instanceof RazorpayError) {
      console.error('create-link: Razorpay error', err.message);
      return fail(502, `Razorpay: ${err.description}`);
    }
    console.error('create-link: unexpected error', err);
    return fail(500, 'Could not create payment link');
  }
}

function fail(status: number, error: string) {
  return NextResponse.json({ error }, { status });
}
