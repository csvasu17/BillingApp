import type { PayPage, PayPageItem } from '@/lib/pay-page';
import { formatDate, formatPaise } from '@/lib/whatsapp-templates';
import { RefreshWhilePending } from './refresh-while-pending';

/** The pay page's markup, kept out of page.tsx (a page file may only export the page and its config). */
export function PayView({ page }: { page: PayPage }) {
  const { invoice, org, items, state } = page;
  const tax = invoice.cgst_paise + invoice.sgst_paise + invoice.igst_paise;

  return (
    <main className="pay">
      <header className="pay-header">
        <h1>{org.name}</h1>
        {org.gstin && <p className="pay-muted">GSTIN {org.gstin}</p>}
      </header>

      <section className={`pay-card pay-card--${state}`} aria-labelledby="pay-status">
        <StatusBlock page={page} />
      </section>

      <section className="pay-card" aria-label="Invoice details">
        <h2 className="pay-doc-title">{org.gstin ? 'Tax invoice' : 'Invoice'}</h2>
        <dl className="pay-meta">
          <Meta label="Invoice no." value={invoice.invoice_number ?? '-'} />
          <Meta label="Issued" value={formatDate(invoice.issue_date)} />
          <Meta label="Due" value={formatDate(invoice.due_date)} />
          {invoice.bill_to_name && <Meta label="Billed to" value={invoice.bill_to_name} />}
          {invoice.bill_to_gstin && <Meta label="Customer GSTIN" value={invoice.bill_to_gstin} />}
        </dl>

        <ul className="pay-items">
          {items.map((item, i) => (
            <Item key={i} item={item} />
          ))}
        </ul>

        <dl className="pay-totals">
          {tax > 0 && <Row label="Subtotal" paise={invoice.subtotal_paise} />}
          {invoice.cgst_paise > 0 && <Row label="CGST" paise={invoice.cgst_paise} />}
          {invoice.sgst_paise > 0 && <Row label="SGST" paise={invoice.sgst_paise} />}
          {invoice.igst_paise > 0 && <Row label="IGST" paise={invoice.igst_paise} />}
          <Row label="Total" paise={invoice.total_paise} strong />
          {invoice.amount_paid_paise > 0 && <Row label="Paid" paise={invoice.amount_paid_paise} />}
          {invoice.amount_paid_paise > 0 && state !== 'void' && <Row label="Balance due" paise={page.amountDuePaise} strong />}
        </dl>
      </section>

      <footer className="pay-footer">
        <p>{org.legal_name ?? org.name}</p>
        {org.address && <p>{org.address}</p>}
        <p>This link is for you only. Please don&apos;t forward it.</p>
      </footer>
    </main>
  );
}

function StatusBlock({ page }: { page: PayPage }) {
  const { invoice, org, state, amountDuePaise } = page;
  switch (state) {
    case 'pay':
      return (
        <>
          <p className="pay-label" id="pay-status">
            Amount due{page.overdue && <span className="pay-badge">Overdue</span>}
          </p>
          <p className="pay-amount">{formatPaise(amountDuePaise)}</p>
          <p className="pay-muted">Due {formatDate(invoice.due_date)}</p>
          <a className="pay-button" href={page.payUrl!} rel="noreferrer noopener">
            Pay {formatPaise(amountDuePaise)}
          </a>
          <p className="pay-small">You&apos;ll pay on Razorpay&apos;s secure page. Your receipt arrives on WhatsApp.</p>
        </>
      );
    case 'confirming':
      return (
        <>
          <p className="pay-label" id="pay-status">Payment received</p>
          <p className="pay-amount">{formatPaise(amountDuePaise)}</p>
          <RefreshWhilePending
            message="Confirming your payment. This usually takes a few seconds."
            giveUpMessage="Still confirming. You can close this page; your receipt will arrive on WhatsApp."
          />
        </>
      );
    case 'preparing':
      return (
        <>
          <p className="pay-label" id="pay-status">Amount due</p>
          <p className="pay-amount">{formatPaise(amountDuePaise)}</p>
          <RefreshWhilePending
            message="Getting your payment link ready…"
            giveUpMessage={`The payment link isn't ready yet. Please try again in a few minutes, or contact ${org.name}.`}
          />
        </>
      );
    case 'unavailable':
      return (
        <>
          <p className="pay-label" id="pay-status">
            Amount due{page.overdue && <span className="pay-badge">Overdue</span>}
          </p>
          <p className="pay-amount">{formatPaise(amountDuePaise)}</p>
          <p className="pay-note">This payment link is no longer active. Please contact {org.name} for a new one.</p>
        </>
      );
    case 'paid':
      return (
        <>
          <p className="pay-label" id="pay-status">
            <span className="pay-tick" aria-hidden="true">✓</span> Paid
          </p>
          <p className="pay-amount">{formatPaise(invoice.amount_paid_paise)}</p>
          {invoice.paid_at && <p className="pay-muted">on {formatDateTime(invoice.paid_at, org.timezone)}</p>}
          <p className="pay-small">Thank you. Keep this page as your receipt.</p>
        </>
      );
    case 'void':
      return (
        <>
          <p className="pay-label" id="pay-status">Cancelled</p>
          <p className="pay-note">
            {org.name} has cancelled this invoice, so there is nothing to pay. If you already paid it, please contact them
            for a refund.
          </p>
        </>
      );
  }
}

function Meta({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}

function Row({ label, paise, strong }: { label: string; paise: number; strong?: boolean }) {
  return (
    <div className={strong ? 'pay-strong' : undefined}>
      <dt>{label}</dt>
      <dd>{formatPaise(paise)}</dd>
    </div>
  );
}

function Item({ item }: { item: PayPageItem }) {
  const qty = Number(item.quantity);
  const rate = Number(item.gst_rate);
  return (
    <li>
      <div>
        <p>{item.description}</p>
        <p className="pay-small">
          {qty !== 1 && `${qty} × ${formatPaise(item.unit_price_paise)}`}
          {qty !== 1 && (item.hsn_sac || rate > 0) && ' · '}
          {item.hsn_sac && `HSN/SAC ${item.hsn_sac}`}
          {item.hsn_sac && rate > 0 && ' · '}
          {rate > 0 && `GST ${rate}%`}
        </p>
      </div>
      <p>{formatPaise(item.amount_paise)}</p>
    </li>
  );
}

function formatDateTime(iso: string, timeZone: string): string {
  const opts: Intl.DateTimeFormatOptions = { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit' };
  try {
    return new Intl.DateTimeFormat('en-IN', { ...opts, timeZone }).format(new Date(iso));
  } catch {
    return new Intl.DateTimeFormat('en-IN', { ...opts, timeZone: 'Asia/Kolkata' }).format(new Date(iso));
  }
}
