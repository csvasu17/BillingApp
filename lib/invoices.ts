import 'server-only';
import { getSupabaseAdmin } from '@/lib/supabase/admin';
import {
  CUSTOMER_COLUMNS,
  INVOICE_COLUMNS,
  ORGANIZATION_COLUMNS,
  type CustomerRow,
  type InvoiceRow,
  type OrganizationRow,
} from '@/lib/types';

type Result = { data: unknown; error: { message: string } | null };

/** Unwraps a supabase-js single-row query: throws on error, null when no row. */
export async function maybeRow<T>(query: PromiseLike<Result>, what: string): Promise<T | null> {
  const { data, error } = await query;
  if (error) throw new Error(`Loading ${what} failed: ${error.message}`);
  return (data as T | null) ?? null;
}

export interface InvoiceContext {
  invoice: InvoiceRow;
  customer: CustomerRow;
  org: OrganizationRow;
}

/** Loads an invoice with its customer and organisation (service role). Null if the invoice doesn't exist. */
export async function loadInvoiceContext(invoiceId: string): Promise<InvoiceContext | null> {
  const admin = getSupabaseAdmin();
  const invoice = await maybeRow<InvoiceRow>(
    admin.from('invoices').select(INVOICE_COLUMNS).eq('id', invoiceId).maybeSingle(),
    'invoice',
  );
  if (!invoice) return null;

  const [customer, org] = await Promise.all([
    maybeRow<CustomerRow>(admin.from('customers').select(CUSTOMER_COLUMNS).eq('id', invoice.customer_id).maybeSingle(), 'customer'),
    maybeRow<OrganizationRow>(admin.from('organizations').select(ORGANIZATION_COLUMNS).eq('id', invoice.org_id).maybeSingle(), 'organization'),
  ]);
  if (!customer || !org) throw new Error(`Invoice ${invoiceId} references a missing customer or organisation`);
  return { invoice, customer, org };
}

export interface OrgCredentials {
  razorpay_key_secret_enc: string | null;
  razorpay_webhook_secret_enc: string | null;
  wa_access_token_enc: string | null;
}

export async function loadOrgCredentials(orgId: string): Promise<OrgCredentials | null> {
  return maybeRow<OrgCredentials>(
    getSupabaseAdmin()
      .from('org_credentials')
      .select('razorpay_key_secret_enc, razorpay_webhook_secret_enc, wa_access_token_enc')
      .eq('org_id', orgId)
      .maybeSingle(),
    'org credentials',
  );
}
