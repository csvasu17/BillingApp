// Hand-written row shapes for the columns these routes use.
// Replace with generated types once the project is linked:
//   npx supabase gen types typescript --linked > lib/database.types.ts

export type InvoiceStatus = 'draft' | 'issued' | 'partially_paid' | 'paid' | 'void';
export type MessageKind = 'invoice' | 'reminder' | 'receipt' | 'manual' | 'inbound';

export interface InvoiceRow {
  id: string;
  org_id: string;
  customer_id: string;
  invoice_number: string | null;
  status: InvoiceStatus;
  due_date: string | null; // YYYY-MM-DD
  total_paise: number;
  amount_paid_paise: number;
  razorpay_payment_link_id: string | null;
  razorpay_short_url: string | null;
  payment_link_status: string | null;
  public_token: string;
  link_amount_paise: number | null; // what the current link charges
  link_generation: number; // 0 for the first link, +1 each time it is replaced
}

export interface CustomerRow {
  id: string;
  name: string;
  phone_e164: string;
  email: string | null;
  wa_opt_in_at: string | null;
  wa_opted_out_at: string | null;
}

export interface OrganizationRow {
  id: string;
  name: string;
  razorpay_key_id: string | null;
  wa_phone_number_id: string | null;
}

export interface MessageLogRow {
  id: string;
  org_id: string;
  customer_id: string | null;
  invoice_id: string | null;
  kind: MessageKind;
  phone_e164: string;
  template_name: string | null;
  template_lang: string;
  attempt_count: number;
}

export const INVOICE_COLUMNS =
  'id, org_id, customer_id, invoice_number, status, due_date, total_paise, amount_paid_paise, ' +
  'razorpay_payment_link_id, razorpay_short_url, payment_link_status, public_token, link_amount_paise, link_generation';
export const CUSTOMER_COLUMNS = 'id, name, phone_e164, email, wa_opt_in_at, wa_opted_out_at';
export const ORGANIZATION_COLUMNS = 'id, name, razorpay_key_id, wa_phone_number_id';
