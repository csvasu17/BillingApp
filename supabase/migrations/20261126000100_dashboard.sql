-- ============================================================================
--  Merchant dashboard: month totals, manual reminders, live updates.
-- ============================================================================

-- ---- totals ------------------------------------------------------------------
-- Runs as the caller (security invoker), so RLS limits it to the user's own
-- businesses. Returns null for a business the user can't see.
--   collected: payments received this calendar month (business timezone),
--              not counting money paid on invoices that were cancelled
--   pending:   still owed on open invoices due by the end of this month,
--              including overdue ones from earlier months
--   overdue / due_today: parts of pending
--   refund_due: paid on a link after the invoice was cancelled
create function public.dashboard_summary(p_org_id uuid)
returns jsonb language plpgsql stable security invoker set search_path = '' as $$
declare
  v_tz      text;
  v_today   date;
  v_start   date;
  v_end     date;
  v_result  jsonb;
begin
  select timezone into v_tz from public.organizations where id = p_org_id;
  if not found then return null; end if;
  v_today := (now() at time zone v_tz)::date;
  v_start := date_trunc('month', v_today)::date;
  v_end   := (v_start + interval '1 month')::date - 1;

  select jsonb_build_object(
    'today', v_today, 'month_start', v_start, 'month_end', v_end,
    'collected_paise',  coalesce(sum(p.amount_paise) filter (where i.status <> 'void'), 0),
    'collected_count',  count(*) filter (where i.status <> 'void'),
    'refund_due_paise', coalesce(sum(p.amount_paise) filter (where i.status = 'void'), 0))
    into v_result
    from public.payments p
    join public.invoices i on i.id = p.invoice_id
   where p.org_id = p_org_id
     and p.paid_at >= (v_start::timestamp at time zone v_tz)
     and p.paid_at <  ((v_end + 1)::timestamp at time zone v_tz);

  select v_result || jsonb_build_object(
    'pending_paise',   coalesce(sum(total_paise - amount_paid_paise), 0),
    'pending_count',   count(*),
    'overdue_paise',   coalesce(sum(total_paise - amount_paid_paise) filter (where due_date < v_today), 0),
    'overdue_count',   count(*) filter (where due_date < v_today),
    'due_today_paise', coalesce(sum(total_paise - amount_paid_paise) filter (where due_date = v_today), 0),
    'due_today_count', count(*) filter (where due_date = v_today))
    into v_result
    from public.invoices
   where org_id = p_org_id and status in ('issued', 'partially_paid') and due_date <= v_end;

  return v_result;
end $$;

-- ---- one reminder per invoice per day ---------------------------------------
-- True if the customer already got (or is about to get) a reminder for this
-- invoice today, automatic or manual. Failed and skipped sends don't count.
create function private.reminded_today(p_invoice_id uuid, p_org_id uuid, p_today date, p_tz text)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.message_logs m
     where m.invoice_id = p_invoice_id and m.org_id = p_org_id
       and m.kind in ('reminder', 'manual')
       and m.status not in ('failed', 'skipped')
       and m.created_at >= (p_today::timestamp at time zone p_tz)
       and m.created_at <  ((p_today + 1)::timestamp at time zone p_tz))
$$;

-- Same rules as before, plus: no automatic reminder on a day staff already
-- sent one by hand.
create or replace function private.enqueue_due_reminders()
returns int language plpgsql security definer set search_path = '' as $$
declare
  r   record;
  v_n int := 0;
begin
  for r in
    select i.id, off.d
      from public.invoices i
      join public.organizations o on o.id = i.org_id
      cross join lateral unnest(o.reminder_offsets) as off(d)
     where i.status in ('issued', 'partially_paid')
       and i.razorpay_payment_link_id is not null
       and i.due_date + off.d = (now() at time zone o.timezone)::date
       and not exists (select 1 from public.message_logs m
                        where m.org_id = i.org_id and m.dedupe_key = 'inv:' || i.id || ':rem:' || off.d)
       and not private.reminded_today(i.id, i.org_id, (now() at time zone o.timezone)::date, o.timezone)
  loop
    perform private.enqueue_invoice_message(r.id, 'reminder', 'payment_reminder', 'inv:' || r.id || ':rem:' || r.d);
    v_n := v_n + 1;
  end loop;
  return v_n;
end $$;

-- Manual "Send WhatsApp reminder" from the dashboard. Any member of the
-- business may press it. Returns one of:
--   queued      a reminder row is queued (the app sends it straight away)
--   not_open    invoice is paid, cancelled or a draft
--   no_link     no payment link yet, so there is nothing to pay through
--   opted_out   customer replied STOP
--   no_opt_in   no WhatsApp consent recorded for the customer
--   duplicate   already reminded today
-- The invoice row lock serialises double clicks: the second call waits, then
-- sees the first one's reminder and returns 'duplicate'.
create function public.send_manual_reminder(p_invoice_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_inv  public.invoices;
  v_org  public.organizations;
  v_cust public.customers;
  v_id   uuid;
begin
  select * into v_inv from public.invoices where id = p_invoice_id for update;
  if not found or not private.has_org_role(v_inv.org_id, '{owner,admin,staff}') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  select * into v_org  from public.organizations where id = v_inv.org_id;
  select * into v_cust from public.customers     where id = v_inv.customer_id;

  if v_inv.status not in ('issued', 'partially_paid') then return jsonb_build_object('result', 'not_open'); end if;
  if v_inv.razorpay_payment_link_id is null then return jsonb_build_object('result', 'no_link'); end if;
  if v_cust.wa_opted_out_at is not null then return jsonb_build_object('result', 'opted_out'); end if;
  if v_cust.wa_opt_in_at is null then return jsonb_build_object('result', 'no_opt_in'); end if;
  if private.reminded_today(v_inv.id, v_inv.org_id, (now() at time zone v_org.timezone)::date, v_org.timezone) then
    return jsonb_build_object('result', 'duplicate');
  end if;

  insert into public.message_logs
    (org_id, customer_id, invoice_id, kind, dedupe_key, phone_e164, template_name, payload)
  values
    (v_inv.org_id, v_cust.id, v_inv.id, 'manual',
     'inv:' || v_inv.id || ':manual:' || gen_random_uuid(), v_cust.phone_e164, 'payment_reminder',
     jsonb_build_object('invoice_id', v_inv.id, 'requested_by', auth.uid()))
  returning id into v_id;
  return jsonb_build_object('result', 'queued', 'message_id', v_id);
end $$;

revoke execute on function public.dashboard_summary(uuid), public.send_manual_reminder(uuid) from public, anon;
grant  execute on function public.dashboard_summary(uuid), public.send_manual_reminder(uuid) to authenticated, service_role;
revoke execute on function private.reminded_today(uuid, uuid, date, text) from public;

-- Customer import looks up existing customers by phone.
create index if not exists customers_org_phone_name_idx on public.customers (org_id, phone_e164, lower(name));

-- ---- live updates ---------------------------------------------------------------
-- Supabase Realtime streams row changes to the dashboard. It checks RLS for
-- each subscriber, so a business only receives its own rows.
do $$
declare t text;
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    foreach t in array array['invoices', 'message_logs'] loop
      if not exists (select 1 from pg_publication_tables
                      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t) then
        execute format('alter publication supabase_realtime add table public.%I', t);
      end if;
    end loop;
  end if;
end $$;
