'use client';

import { useRouter } from 'next/navigation';
import { useRef, useState, useTransition } from 'react';
import { MAX_IMPORT_BYTES, MAX_IMPORT_ROWS, parseCustomerCsv, TEMPLATE_CSV, type ParsedImport } from '@/lib/customer-import';
import type { ImportResult } from '@/lib/dashboard';
import { importCustomersAction } from './actions';

/**
 * Bulk-add customers from a CSV. The file is checked in the browser first so
 * problems show before anything is saved; the server checks it again.
 */
export function CustomerImport({ orgId }: { orgId: string }) {
  const router = useRouter();
  const input = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<{ name: string; text: string; parsed: ParsedImport } | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [result, setResult] = useState<ImportResult | null>(null);
  const [pending, startTransition] = useTransition();

  async function choose(f: File | undefined) {
    setResult(null);
    setReadError(null);
    setFile(null);
    if (!f) return;
    if (f.size > MAX_IMPORT_BYTES) {
      setReadError(`The file is larger than ${MAX_IMPORT_BYTES / 1024} KB. Split it into smaller files.`);
      return;
    }
    const text = await f.text();
    setFile({ name: f.name, text, parsed: parseCustomerCsv(text) });
  }

  function reset() {
    setFile(null);
    if (input.current) input.current.value = '';
  }

  const parsed = file?.parsed;
  const ready = parsed?.customers.length ?? 0;
  const noConsent = parsed?.customers.filter((c) => !c.opt_in).length ?? 0;
  const templateHref = `data:text/csv;charset=utf-8,${encodeURIComponent(TEMPLATE_CSV)}`;

  return (
    <section id="import" aria-labelledby="import-title" className="scroll-mt-4 rounded-xl border border-line bg-card p-4 sm:p-5">
      <h2 id="import-title" className="text-lg font-bold">
        Import customers
      </h2>
      <p className="mt-1 text-sm text-muted">
        Upload a CSV with a header row. Required columns: <b className="text-ink">name</b> and <b className="text-ink">phone</b>. Optional: email,
        gstin, state_code, address, whatsapp_opt_in (yes/no). Up to {MAX_IMPORT_ROWS} rows.{' '}
        <a href={templateHref} download="customers-template.csv" className="font-medium text-accent underline">
          Download the template
        </a>
        .
      </p>
      <p className="mt-2 text-sm text-muted">
        Only mark <b className="text-ink">whatsapp_opt_in = yes</b> for customers who agreed to get WhatsApp messages from you. WhatsApp requires it.
      </p>

      <div className="mt-4">
        <label htmlFor="csv-file" className="block text-sm font-semibold">
          CSV file
        </label>
        <input
          ref={input}
          id="csv-file"
          type="file"
          accept=".csv,text/csv"
          onChange={(e) => void choose(e.target.files?.[0])}
          className="mt-1 block w-full text-sm file:mr-3 file:cursor-pointer file:rounded-lg file:border file:border-solid file:border-line file:bg-page file:px-3 file:py-2 file:font-medium file:text-ink"
        />
      </div>

      {readError && <p role="alert" className="mt-3 text-sm text-warn">{readError}</p>}
      {parsed?.fatal && <p role="alert" className="mt-3 text-sm text-warn">{parsed.fatal}</p>}

      {parsed && !parsed.fatal && (
        <div className="mt-4 space-y-3">
          <p className="text-sm" aria-live="polite">
            <b>{file!.name}</b>: {ready} customer{ready === 1 ? '' : 's'} ready
            {parsed.problems.length > 0 && <span className="text-warn">, {parsed.problems.length} row{parsed.problems.length === 1 ? '' : 's'} with problems (they’ll be skipped)</span>}.
          </p>

          {ready > 0 && (
            <div className="overflow-x-auto rounded-lg border border-line">
              <table className="w-full text-left text-sm">
                <caption className="sr-only">First rows of the file</caption>
                <thead className="bg-page text-xs uppercase tracking-wide text-muted">
                  <tr>
                    <th scope="col" className="px-3 py-2">Line</th>
                    <th scope="col" className="px-3 py-2">Name</th>
                    <th scope="col" className="px-3 py-2">WhatsApp number</th>
                    <th scope="col" className="px-3 py-2">Consent</th>
                  </tr>
                </thead>
                <tbody>
                  {parsed.customers.slice(0, 5).map((c) => (
                    <tr key={c.line} className="border-t border-line">
                      <td className="px-3 py-2 text-muted">{c.line}</td>
                      <td className="px-3 py-2">{c.name}</td>
                      <td className="whitespace-nowrap px-3 py-2 tabular-nums">{c.phone_e164}</td>
                      <td className="px-3 py-2">{c.opt_in ? 'Yes' : <span className="text-warn">No</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {ready > 5 && <p className="border-t border-line px-3 py-2 text-xs text-muted">…and {ready - 5} more</p>}
            </div>
          )}

          {noConsent > 0 && (
            <p className="text-sm text-warn">
              {noConsent} customer{noConsent === 1 ? ' has' : 's have'} no WhatsApp consent and won’t get invoices or reminders until it’s recorded.
            </p>
          )}
          {parsed.problems.length > 0 && <ProblemList problems={parsed.problems} title="Rows that will be skipped" />}

          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={ready === 0 || pending}
              onClick={() =>
                startTransition(async () => {
                  const res = await importCustomersAction(orgId, file!.text);
                  setResult(res);
                  if (res.imported > 0) {
                    reset();
                    router.refresh();
                  }
                })
              }
              className="rounded-lg bg-accent px-4 py-2 text-sm font-semibold text-on-accent disabled:cursor-not-allowed disabled:opacity-50"
            >
              {pending ? 'Importing…' : `Import ${ready} customer${ready === 1 ? '' : 's'}`}
            </button>
            <button type="button" onClick={reset} disabled={pending} className="rounded-lg border border-line px-4 py-2 text-sm font-medium">
              Cancel
            </button>
          </div>
        </div>
      )}

      {result && (
        <div className="mt-4 space-y-2">
          <p role={result.ok ? 'status' : 'alert'} className={`text-sm font-semibold ${result.ok ? 'text-accent' : 'text-warn'}`}>
            {result.message}
          </p>
          {result.skipped.length > 0 && <ProblemList problems={result.skipped} title="Skipped rows" />}
        </div>
      )}
    </section>
  );
}

function ProblemList({ problems, title }: { problems: { line: number; message: string }[]; title: string }) {
  const shown = problems.slice(0, 20);
  return (
    <details className="rounded-lg border border-line bg-page p-3 text-sm" open={problems.length <= 5}>
      <summary className="cursor-pointer font-medium">
        {title} ({problems.length})
      </summary>
      <ul className="mt-2 space-y-1">
        {shown.map((p) => (
          <li key={`${p.line}-${p.message}`}>
            <span className="text-muted">Line {p.line}:</span> {p.message}
          </li>
        ))}
      </ul>
      {problems.length > shown.length && <p className="mt-1 text-xs text-muted">…and {problems.length - shown.length} more</p>}
    </details>
  );
}
