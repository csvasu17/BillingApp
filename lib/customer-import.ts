// Customer CSV import: parsing and validation. Pure functions, used for the
// preview in the browser and again on the server, which never trusts the
// browser's result.

export const MAX_IMPORT_ROWS = 2000;
export const MAX_IMPORT_BYTES = 512 * 1024;

export interface ImportCustomer {
  line: number; // line in the file, for messages
  name: string;
  phone_e164: string;
  email: string | null;
  gstin: string | null;
  state_code: string | null;
  billing_address: string | null;
  opt_in: boolean;
}

export interface ImportProblem {
  line: number;
  message: string;
}

export interface ParsedImport {
  customers: ImportCustomer[];
  problems: ImportProblem[];
  /** Set when the file as a whole can't be used (no header, missing columns, too big). */
  fatal?: string;
}

// Accepted header spellings, compared after lower-casing and dropping spaces, _ and -.
const COLUMNS: Record<keyof Omit<ImportCustomer, 'line'>, string[]> = {
  name: ['name', 'customername', 'fullname', 'parentname', 'membername'],
  phone_e164: ['phone', 'mobile', 'whatsapp', 'phonenumber', 'mobilenumber', 'whatsappnumber', 'contact'],
  email: ['email', 'emailaddress'],
  gstin: ['gstin', 'gst', 'gstnumber'],
  state_code: ['statecode', 'gststatecode'],
  billing_address: ['address', 'billingaddress'],
  opt_in: ['whatsappoptin', 'optin', 'whatsappconsent', 'consent'],
};

export const TEMPLATE_CSV =
  'name,phone,email,gstin,state_code,address,whatsapp_opt_in\r\n' +
  'Ravi Kumar,98123 45678,ravi@example.com,,,,yes\r\n' +
  'Priya Shah (parent of Aarav),+91 99876 54321,,,,"12 MG Road, Pune",yes\r\n';

/** RFC 4180 CSV: quoted fields, "" escapes, commas and newlines inside quotes, CRLF or LF, BOM. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  const s = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (quoted) {
      if (c === '"') {
        if (s[i + 1] === '"') {
          field += '"';
          i++;
        } else quoted = false;
      } else field += c;
    } else if (c === '"' && field === '') quoted = true;
    else if (c === ',') {
      row.push(field);
      field = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && s[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else field += c;
  }
  if (field !== '' || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

/**
 * Indian mobile numbers in the shapes people actually type, to E.164.
 * 98123 45678 | 09812345678 | 919812345678 | +91-98123-45678 -> +919812345678.
 * Other countries need the +country code. Null if it can't be a phone number.
 */
export function normalizePhone(raw: string): string | null {
  const s = raw.trim();
  if (!s || /e\+?\d/i.test(s)) return null; // 9.19812E+11: Excel mangled it
  const plus = s.startsWith('+') || s.startsWith('00');
  let digits = s.replace(/\D/g, '');
  if (s.startsWith('00')) digits = digits.slice(2);
  if (!plus) {
    if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
    if (digits.length === 10) {
      // An Indian mobile without the country code. Landlines fail the +91 check below.
      digits = `91${digits}`;
    } else if (!(digits.length === 12 && digits.startsWith('91'))) return null;
  }
  const e164 = `+${digits}`;
  if (!/^\+[1-9][0-9]{7,14}$/.test(e164)) return null;
  if (e164.startsWith('+91') && !/^\+91[6-9][0-9]{9}$/.test(e164)) return null;
  return e164;
}

const GSTIN = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const YES = new Set(['yes', 'y', 'true', '1', 'opted in', 'optin', 'consent']);
const NO = new Set(['', 'no', 'n', 'false', '0']);

export function parseCustomerCsv(text: string): ParsedImport {
  if (new TextEncoder().encode(text).length > MAX_IMPORT_BYTES) {
    return { customers: [], problems: [], fatal: `The file is larger than ${MAX_IMPORT_BYTES / 1024} KB. Split it into smaller files.` };
  }
  // Row numbers as a spreadsheet shows them: blank rows still count.
  const rows = parseCsv(text)
    .map((cells, i) => ({ cells, line: i + 1 }))
    .filter((r) => r.cells.some((cell) => cell.trim() !== ''));
  if (rows.length === 0) return { customers: [], problems: [], fatal: 'The file is empty.' };

  const header = rows[0]!.cells.map((h) => h.toLowerCase().replace(/[\s_\-]/g, ''));
  const index = {} as Record<keyof typeof COLUMNS, number>;
  for (const [key, names] of Object.entries(COLUMNS) as [keyof typeof COLUMNS, string[]][]) {
    index[key] = header.findIndex((h) => names.includes(h));
  }
  if (index.name < 0 || index.phone_e164 < 0) {
    return { customers: [], problems: [], fatal: 'The first row must be a header with at least “name” and “phone” columns. Download the template to see the format.' };
  }
  if (rows.length - 1 > MAX_IMPORT_ROWS) {
    return { customers: [], problems: [], fatal: `At most ${MAX_IMPORT_ROWS} customers per file (this one has ${rows.length - 1}).` };
  }

  const customers: ImportCustomer[] = [];
  const problems: ImportProblem[] = [];
  const seen = new Map<string, number>();
  rows.slice(1).forEach(({ cells, line }) => {
    const get = (key: keyof typeof COLUMNS) => (index[key] >= 0 ? (cells[index[key]] ?? '').trim() : '');
    const errors: string[] = [];

    const name = get('name').replace(/\s+/g, ' ');
    if (!name) errors.push('name is missing');
    else if (name.length > 200) errors.push('name is longer than 200 characters');

    const rawPhone = get('phone_e164');
    const phone = normalizePhone(rawPhone);
    if (!rawPhone) errors.push('phone is missing');
    else if (!phone) errors.push(/e\+?\d/i.test(rawPhone) ? `phone “${rawPhone}” was changed by Excel; format the column as text` : `“${rawPhone}” isn’t a valid mobile number`);

    const email = get('email') || null;
    if (email && (!EMAIL.test(email) || email.length > 200)) errors.push(`“${email}” isn’t a valid email`);

    const gstin = get('gstin').toUpperCase().replace(/\s+/g, '') || null;
    if (gstin && !GSTIN.test(gstin)) errors.push(`“${gstin}” isn’t a valid GSTIN`);

    let stateCode = get('state_code') || null;
    if (stateCode && /^[0-9]$/.test(stateCode)) stateCode = `0${stateCode}`; // Excel drops the leading zero
    if (stateCode && !/^[0-9]{2}$/.test(stateCode)) errors.push('state code must be 2 digits');
    if (!stateCode && gstin && GSTIN.test(gstin)) stateCode = gstin.slice(0, 2);

    const address = get('billing_address') || null;
    if (address && address.length > 500) errors.push('address is longer than 500 characters');

    const consent = get('opt_in').toLowerCase();
    if (!YES.has(consent) && !NO.has(consent)) errors.push(`whatsapp_opt_in should be yes or no, not “${consent}”`);

    if (!errors.length) {
      const key = `${phone}|${name.toLowerCase()}`;
      const first = seen.get(key);
      if (first) errors.push(`same name and phone as line ${first}`);
      else seen.set(key, line);
    }
    if (errors.length) {
      problems.push({ line, message: errors.join('; ') });
      return;
    }
    customers.push({ line, name, phone_e164: phone!, email, gstin, state_code: stateCode, billing_address: address, opt_in: YES.has(consent) });
  });

  return { customers, problems };
}
