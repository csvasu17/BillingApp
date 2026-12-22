// Pure helpers behind the dashboard: CSV import parsing and invoice badges.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

const { parseCsv, normalizePhone, parseCustomerCsv, TEMPLATE_CSV, MAX_IMPORT_ROWS } = await import('@/lib/customer-import');
const { invoiceBadge, daysBetween, matchesFilter } = await import('@/lib/dashboard-shared');

describe('CSV parsing', () => {
  test('quotes, escaped quotes, commas and newlines inside quotes, CRLF, BOM', () => {
    const csv = '﻿name,address\r\n"Shah, Priya","12 ""A"" Road\nPune"\r\nRavi,\n';
    assert.deepEqual(parseCsv(csv), [['name', 'address'], ['Shah, Priya', '12 "A" Road\nPune'], ['Ravi', '']]);
  });

  test('last line without a newline, and a lone CR', () => {
    assert.deepEqual(parseCsv('a,b\rc,d'), [['a', 'b'], ['c', 'd']]);
  });
});

describe('phone numbers', () => {
  test('Indian numbers in the shapes people type', () => {
    for (const raw of ['9812345678', '98123 45678', '09812345678', '919812345678', '+91 98123-45678', '(+91) 98123 45678', '0091 9812345678']) {
      assert.equal(normalizePhone(raw), '+919812345678', raw);
    }
  });

  test('other countries need their code', () => {
    assert.equal(normalizePhone('+44 7700 900123'), '+447700900123');
    assert.equal(normalizePhone('447700900123'), null);
  });

  test('rejects landlines, short numbers, Excel scientific notation and junk', () => {
    for (const raw of ['2223456789', '+91 2223456789', '98123', '9.19812E+11', 'abc', '', '+0123456789']) {
      assert.equal(normalizePhone(raw), null, raw);
    }
  });
});

describe('customer CSV', () => {
  test('the downloadable template imports cleanly', () => {
    const { customers, problems, fatal } = parseCustomerCsv(TEMPLATE_CSV);
    assert.equal(fatal, undefined);
    assert.deepEqual(problems, []);
    assert.deepEqual(customers.map((c) => [c.name, c.phone_e164, c.opt_in, c.billing_address]), [
      ['Ravi Kumar', '+919812345678', true, null],
      ['Priya Shah (parent of Aarav)', '+919987654321', true, '12 MG Road, Pune'],
    ]);
  });

  test('header aliases, consent spellings, GSTIN state code, blank lines', () => {
    const csv = [
      'Customer Name,Mobile Number,E-mail,GST Number,WhatsApp Consent',
      'Asha,9800000101,ASHA@EXAMPLE.COM,27abcde1234f1z5,Y',
      '',
      'Bala,9800000102,,,no',
      'Chitra,9800000103,,,',
    ].join('\n');
    const { customers, problems } = parseCustomerCsv(csv);
    assert.deepEqual(problems, []);
    assert.deepEqual(customers.map((c) => [c.line, c.name, c.gstin, c.state_code, c.opt_in]), [
      [2, 'Asha', '27ABCDE1234F1Z5', '27', true],
      [4, 'Bala', null, null, false],
      [5, 'Chitra', null, null, false],
    ]);
  });

  test('bad rows are reported by line and skipped; good rows survive', () => {
    const csv = [
      'name,phone,email,gstin,state_code,whatsapp_opt_in',
      ',9800000101,,,,yes', //                     2: no name
      'Ravi,12345,,,,yes', //                      3: bad phone
      'Ravi,9.81235E+09,,,,yes', //                4: Excel
      'Ravi,9800000104,not-an-email,,,yes', //     5: email
      'Ravi,9800000105,,ABC,,yes', //              6: gstin
      'Ravi,9800000106,,,7,maybe', //              7: consent (state 7 -> 07 is fine)
      'Ravi,9800000107,,,,yes', //                 8: ok
      'ravi,98000 00107,,,,no', //                 9: same as line 8
    ].join('\n');
    const { customers, problems } = parseCustomerCsv(csv);
    assert.deepEqual(customers.map((c) => c.line), [8]);
    assert.deepEqual(problems.map((p) => p.line), [2, 3, 4, 5, 6, 7, 9]);
    assert.match(problems[0]!.message, /name is missing/);
    assert.match(problems[2]!.message, /changed by Excel/);
    assert.match(problems[5]!.message, /yes or no/);
    assert.match(problems[6]!.message, /same name and phone as line 8/);
  });

  test('whole-file problems', () => {
    assert.match(parseCustomerCsv('').fatal!, /empty/);
    assert.match(parseCustomerCsv('email,city\nx@y.z,Pune').fatal!, /“name” and “phone”/);
    const big = `name,phone\n${'A,9800000101\n'.repeat(MAX_IMPORT_ROWS + 1)}`;
    assert.match(parseCustomerCsv(big).fatal!, /At most 2000/);
    assert.match(parseCustomerCsv('x'.repeat(600 * 1024)).fatal!, /larger than 512 KB/);
  });
});

describe('invoice badges', () => {
  const today = '2026-11-26';
  test('paid, cancelled, due today, overdue, upcoming', () => {
    assert.deepEqual(invoiceBadge('paid', '2026-11-01', today), { kind: 'paid', label: 'Paid' });
    assert.deepEqual(invoiceBadge('void', '2026-11-01', today), { kind: 'void', label: 'Cancelled' });
    assert.deepEqual(invoiceBadge('issued', today, today), { kind: 'due_today', label: 'Due today' });
    assert.deepEqual(invoiceBadge('partially_paid', '2026-11-25', today), { kind: 'overdue', label: 'Overdue', detail: '1 day late' });
    assert.deepEqual(invoiceBadge('issued', '2026-10-27', today), { kind: 'overdue', label: 'Overdue', detail: '30 days late' });
    assert.deepEqual(invoiceBadge('issued', '2026-11-27', today), { kind: 'upcoming', label: 'Due tomorrow' });
    assert.deepEqual(invoiceBadge('issued', '2026-12-03', today), { kind: 'upcoming', label: 'Due in 7 days' });
    assert.equal(invoiceBadge('issued', null, today).label, 'No due date');
  });

  test('day maths across month and DST-free year boundaries', () => {
    assert.equal(daysBetween('2026-12-31', '2027-01-01'), 1);
    assert.equal(daysBetween('2027-03-01', '2027-02-27'), -2);
  });

  test('filters', () => {
    const inv = (kind: string) => ({ badge: { kind } }) as never;
    assert.equal(matchesFilter(inv('overdue'), 'open'), true);
    assert.equal(matchesFilter(inv('paid'), 'open'), false);
    assert.equal(matchesFilter(inv('due_today'), 'due_today'), true);
    assert.equal(matchesFilter(inv('upcoming'), 'overdue'), false);
    assert.equal(matchesFilter(inv('void'), 'all'), true);
  });
});
