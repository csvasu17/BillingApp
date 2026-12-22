import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import * as React from 'react';
import { loadPayPage } from '@/lib/pay-page';
import { PayView } from './pay-view';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Props = {
  params: { token: string };
  searchParams: Record<string, string | string[] | undefined>;
};

// One load per request, shared by the title and the page. React.cache exists in
// Next's server build of React; plain Node (the unit tests) gets a pass-through.
const perRequest: <A extends unknown[], R>(fn: (...args: A) => R) => (...args: A) => R = React.cache ?? ((fn) => fn);
const load = perRequest((token: string, query: string) => loadPayPage(token, JSON.parse(query) as Props['searchParams']));

/**
 * The tab (and WhatsApp's in-app browser bar) names the business and invoice,
 * not our product: this page is the business's, seen by its customer.
 * The token in the URL is the credential: keep it out of search engines and
 * out of the Referer sent to Razorpay (next.config.mjs sets the same headers).
 */
export async function generateMetadata({ params, searchParams }: Props): Promise<Metadata> {
  const page = await load(params.token, JSON.stringify(searchParams));
  const title = page ? `${page.invoice.invoice_number ? `Invoice ${page.invoice.invoice_number}` : 'Invoice'} · ${page.org.name}` : 'Invoice not found';
  return { title: { absolute: title }, robots: { index: false, follow: false }, referrer: 'no-referrer' };
}

/**
 * GET /p/<public_token>   (the WhatsApp button; also Razorpay's callback_url)
 *
 * Shows the invoice and a Pay button that opens the Razorpay Payment Link.
 * After paying, Razorpay sends the customer back here with signed query
 * parameters; the page then shows "confirming" and refreshes itself until
 * the webhook has marked the invoice paid.
 */
export default async function PayPageRoute({ params, searchParams }: Props) {
  const page = await load(params.token, JSON.stringify(searchParams));
  if (!page) notFound();
  return <PayView page={page} />;
}

