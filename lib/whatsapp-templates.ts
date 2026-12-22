import type { CustomerRow, InvoiceRow, OrganizationRow } from '@/lib/types';
import type { TemplateComponent } from '@/lib/whatsapp';

// The variable order here must match the templates approved in WhatsApp Manager.
// All three are Utility templates with one URL button whose URL is
//   https://<APP_URL host>/p/{{1}}   ({{1}} = invoices.public_token)
//
// invoice_new:      Hi {{1}}, {{2}} has issued invoice {{3}} for {{4}}, due on {{5}}.
// payment_reminder: Hi {{1}}, a payment of {{2}} for invoice {{3}} is due on {{4}}. - {{5}}
// payment_receipt:  Hi {{1}}, we've received {{2}} for invoice {{3}}. Thank you! - {{4}}

export interface TemplateContext {
  invoice: InvoiceRow;
  customer: CustomerRow;
  org: OrganizationRow;
}

const inr = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' });
const dateFmt = new Intl.DateTimeFormat('en-IN', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });

export const formatPaise = (paise: number): string => inr.format(paise / 100);
export const formatDate = (isoDate: string | null): string =>
  isoDate ? dateFmt.format(new Date(`${isoDate}T00:00:00Z`)) : '-';

// Meta rejects parameters containing newlines, tabs or 4+ consecutive spaces.
const clean = (s: string): string => s.replace(/[\r\n\t]+/g, ' ').replace(/ {4,}/g, '   ').trim() || '-';

const body = (...texts: string[]): TemplateComponent => ({
  type: 'body',
  parameters: texts.map((text) => ({ type: 'text', text: clean(text) })),
});

export const KNOWN_TEMPLATES = ['invoice_new', 'payment_reminder', 'payment_receipt'] as const;

/** Returns null for a template this app doesn't know how to fill. */
export function buildTemplateComponents(template: string, { invoice, customer, org }: TemplateContext): TemplateComponent[] | null {
  const amountDue = formatPaise(Math.max(0, invoice.total_paise - invoice.amount_paid_paise));
  const number = invoice.invoice_number ?? '';
  const payButton: TemplateComponent = {
    type: 'button',
    sub_type: 'url',
    index: '0',
    parameters: [{ type: 'text', text: invoice.public_token }],
  };

  switch (template) {
    case 'invoice_new':
      return [body(customer.name, org.name, number, amountDue, formatDate(invoice.due_date)), payButton];
    case 'payment_reminder':
      return [body(customer.name, amountDue, number, formatDate(invoice.due_date), org.name), payButton];
    case 'payment_receipt':
      return [body(customer.name, formatPaise(invoice.amount_paid_paise), number, org.name), payButton];
    default:
      return null;
  }
}
