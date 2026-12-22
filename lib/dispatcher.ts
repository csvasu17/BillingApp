import 'server-only';
import { AppError } from '@/lib/errors';
import { sendClaimedMessage, type SendOutcome } from '@/lib/messaging';
import { cancelPaymentLink, ensurePaymentLink } from '@/lib/payment-links';
import { RazorpayError } from '@/lib/razorpay';
import { getSupabaseAdmin } from '@/lib/supabase/admin';
import type { InvoiceRow, MessageLogRow } from '@/lib/types';

// Rows are claimed in batches of BATCH and handled in parallel, so one batch
// takes about one call's worth of time. Each queue keeps claiming batches
// until it's empty or its time is up. Worst case (every call hitting its 10 s
// timeout) still ends well inside the route's 60 s maxDuration. Anything left
// over waits for the next minute's run, and leases make overlapping runs safe.
const BATCH = 5;
const LINKS_UNTIL_MS = 20_000;
const CANCELS_UNTIL_MS = 25_000;
const MESSAGES_UNTIL_MS = 40_000;

const LINK_MAX_ATTEMPTS = 10; // claim_invoices_needing_links stops at 10 too
const CANCEL_MAX_ATTEMPTS = 8;
// 2, 4, 8 ... minutes, capped at 6 h. Ten creation attempts span about 15 h.
const linkBackoffSeconds = (attempt: number) => Math.min(6 * 3600, 120 * 2 ** Math.max(0, attempt - 1));

type ClaimedInvoice = InvoiceRow & { link_attempts: number };

export interface DispatchSummary {
  links: { attached: number; retrying: number; parked: number };
  cancels: { done: number; retrying: number; failed: number };
  messages: Record<SendOutcome, number>;
  /** Failures outside a single row's handling, e.g. a claim RPC erroring. */
  errors: string[];
}

/**
 * One dispatcher run, called every minute by pg_cron through
 * POST /api/jobs/dispatch. Order matters: attaching a link queues the
 * WhatsApp invoice message, which then goes out in the same run.
 */
export async function runDispatch(startedAt = Date.now()): Promise<DispatchSummary> {
  const summary: DispatchSummary = {
    links: { attached: 0, retrying: 0, parked: 0 },
    cancels: { done: 0, retrying: 0, failed: 0 },
    messages: { accepted: 0, retrying: 0, failed: 0, skipped: 0 },
    errors: [],
  };

  await drain<ClaimedInvoice>('claim_invoices_needing_links', startedAt + LINKS_UNTIL_MS, summary, async (invoice) => {
    try {
      await ensurePaymentLink(invoice.id);
      summary.links.attached++;
    } catch (err) {
      const retry = isRetryable(err) && invoice.link_attempts < LINK_MAX_ATTEMPTS;
      await rpc('defer_link_creation', {
        p_invoice_id: invoice.id,
        p_error: errorText(err).slice(0, 1000),
        p_retry_in_seconds: retry ? linkBackoffSeconds(invoice.link_attempts) : null,
      });
      summary.links[retry ? 'retrying' : 'parked']++;
    }
  });

  await drain<ClaimedInvoice>('claim_links_to_cancel', startedAt + CANCELS_UNTIL_MS, summary, async (invoice) => {
    try {
      const status = await cancelPaymentLink(invoice);
      await rpc('finish_link_cancel', { p_invoice_id: invoice.id, p_link_status: status });
      summary.cancels.done++;
    } catch (err) {
      const retry = isRetryable(err) && invoice.link_attempts < CANCEL_MAX_ATTEMPTS;
      await rpc('finish_link_cancel', {
        p_invoice_id: invoice.id,
        p_link_status: null,
        p_error: errorText(err).slice(0, 1000),
        p_retry_in_seconds: retry ? linkBackoffSeconds(invoice.link_attempts) : null,
      });
      summary.cancels[retry ? 'retrying' : 'failed']++;
    }
  });

  // sendClaimedMessage records its own outcome and backoff on the row.
  await drain<MessageLogRow>('claim_outbound_messages', startedAt + MESSAGES_UNTIL_MS, summary, async (message) => {
    summary.messages[await sendClaimedMessage(message)]++;
  });

  return summary;
}

/**
 * Claims and handles batches until the queue is empty or `until` passes.
 * A row whose handler throws stays leased and is retried when the lease
 * expires (or, for a message, failed by housekeeping as outcome unknown).
 */
async function drain<T extends { id: string }>(
  claimRpc: string,
  until: number,
  summary: DispatchSummary,
  handle: (row: T) => Promise<void>,
): Promise<void> {
  while (Date.now() < until) {
    let rows: T[];
    try {
      rows = await rpc<T[]>(claimRpc, { p_limit: BATCH });
    } catch (err) {
      summary.errors.push(errorText(err));
      return;
    }
    await Promise.all(
      rows.map(async (row) => {
        try {
          await handle(row);
        } catch (err) {
          summary.errors.push(`${claimRpc} ${row.id}: ${errorText(err)}`);
        }
      }),
    );
    if (rows.length < BATCH) return;
  }
}

/** Worth retrying: Razorpay 429/5xx, network errors, timeouts, database errors. */
function isRetryable(err: unknown): boolean {
  if (err instanceof AppError) return false; // not connected, wrong invoice state
  if (err instanceof RazorpayError) return err.httpStatus === 429 || err.httpStatus >= 500;
  return true;
}

async function rpc<T = unknown>(name: string, args: Record<string, unknown>): Promise<T> {
  const { data, error } = await getSupabaseAdmin().rpc(name, args);
  if (error) throw new Error(`${name} failed: ${error.message}`);
  return (data ?? []) as T;
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
