-- ============================================================================
--  Dashboard "Needs attention": the payment-link problems the dispatcher
--  can't fix on its own, plus money to refund.
--
--    link_parked    open invoice with no payment link and no retry scheduled
--                   (Razorpay not connected, keys rejected, 10 failed tries).
--                   The customer has been sent nothing payable.
--    link_dead      open invoice whose link was cancelled or expired in
--                   Razorpay (say, by hand in the Razorpay Dashboard).
--    cancel_failed  a paid or voided invoice whose link we couldn't cancel:
--                   the customer may still pay it.
--    refund_due     paid on a link after the invoice was cancelled, or paid
--                   more than the total (a cash payment and a link payment
--                   crossed). Cleared by "Mark as refunded".
-- ============================================================================

alter table public.invoices
  add column refund_settled_at timestamptz,
  add column refund_note       text check (length(refund_note) <= 500);

-- Runs as the caller, so RLS limits it to their own business. Oldest first, at most 100.
create function public.dashboard_attention(p_org_id uuid)
returns jsonb language sql stable security invoker set search_path = '' as $$
  with items as (
    select 'link_parked' as kind, i.id, i.invoice_number, i.customer_id,
           i.total_paise - i.amount_paid_paise as amount_paise, i.link_last_error as detail,
           coalesce(i.issued_at, i.created_at) as since
      from public.invoices i
     where i.org_id = p_org_id and i.status in ('issued', 'partially_paid') and i.razorpay_payment_link_id is null
       and (i.link_next_attempt_at is null or i.link_attempts >= 10)
    union all
    select 'link_dead', i.id, i.invoice_number, i.customer_id,
           i.total_paise - i.amount_paid_paise, i.payment_link_status, coalesce(i.issued_at, i.created_at)
      from public.invoices i
     where i.org_id = p_org_id and i.status in ('issued', 'partially_paid')
       and i.payment_link_status in ('cancelled', 'expired')
    union all
    select 'cancel_failed', i.id, i.invoice_number, i.customer_id,
           case when i.status = 'paid' then i.total_paise else i.total_paise - i.amount_paid_paise end,
           i.link_last_error, coalesce(i.paid_at, i.voided_at, i.updated_at)
      from public.invoices i
     where i.org_id = p_org_id and i.payment_link_status = 'cancel_failed'
    union all
    select 'refund_due', i.id, i.invoice_number, i.customer_id,
           (select sum(p.amount_paise) from public.payments p where p.invoice_id = i.id), 'paid_after_cancel',
           (select max(p.paid_at) from public.payments p where p.invoice_id = i.id)
      from public.invoices i
     where i.org_id = p_org_id and i.status = 'void' and i.refund_settled_at is null
       and exists (select 1 from public.payments p where p.invoice_id = i.id)
    union all
    select 'refund_due', i.id, i.invoice_number, i.customer_id,
           i.amount_paid_paise - i.total_paise, 'overpaid', i.paid_at
      from public.invoices i
     where i.org_id = p_org_id and i.status = 'paid' and i.amount_paid_paise > i.total_paise
       and i.refund_settled_at is null
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'kind', x.kind, 'invoice_id', x.id, 'invoice_number', x.invoice_number, 'customer_name', c.name,
           'amount_paise', x.amount_paise, 'detail', x.detail, 'since', x.since) order by x.since, x.id), '[]'::jsonb)
    from (select * from items order by since, id limit 100) x
    left join public.customers c on c.id = x.customer_id
$$;

-- "Try again" on a link problem. Any member may press it.
--   link_queued    a new link will be created (now, by the app, and by the dispatcher)
--   cancel_queued  the cancel will be tried again within a minute
--   already_queued a retry is already scheduled
--   nothing_to_do  the problem has gone away
create function public.retry_payment_link(p_invoice_id uuid)
returns text language plpgsql security definer set search_path = '' as $$
declare v_inv public.invoices;
begin
  select * into v_inv from public.invoices where id = p_invoice_id for update;
  if not found or not private.has_org_role(v_inv.org_id, '{owner,admin,staff}') then
    raise exception 'not allowed' using errcode = '42501';
  end if;

  if v_inv.payment_link_status = 'cancel_failed' then
    update public.invoices
       set payment_link_status = 'cancelling', link_next_attempt_at = now() - interval '1 second',
           link_attempts = 0, link_last_error = null
     where id = p_invoice_id;
    return 'cancel_queued';
  end if;
  if v_inv.status not in ('issued', 'partially_paid') then return 'nothing_to_do'; end if;

  if v_inv.razorpay_payment_link_id is null then
    if v_inv.link_next_attempt_at is not null and v_inv.link_attempts < 10 then return 'already_queued'; end if;
    update public.invoices set link_next_attempt_at = now(), link_attempts = 0, link_last_error = null
     where id = p_invoice_id;
    return 'link_queued';
  end if;
  if v_inv.payment_link_status in ('cancelled', 'expired') then
    perform private.retire_payment_link(p_invoice_id);
    return 'link_queued';
  end if;
  return 'nothing_to_do';
end $$;

-- Owners and admins, after refunding in the Razorpay Dashboard (or in cash).
create function public.mark_refund_settled(p_invoice_id uuid, p_note text default null)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_inv public.invoices;
begin
  select * into v_inv from public.invoices where id = p_invoice_id for update;
  if not found or not private.has_org_role(v_inv.org_id, '{owner,admin}') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if v_inv.refund_settled_at is not null then return false; end if;
  if not ((v_inv.status = 'void' and exists (select 1 from public.payments where invoice_id = v_inv.id))
          or (v_inv.status = 'paid' and v_inv.amount_paid_paise > v_inv.total_paise)) then
    raise exception 'nothing to refund on this invoice' using errcode = '22023';
  end if;
  update public.invoices set refund_settled_at = now(), refund_note = nullif(left(trim(p_note), 500), '')
   where id = p_invoice_id;
  return true;
end $$;

-- Month totals: a refund marked as done no longer shows as due.
create or replace function public.dashboard_summary(p_org_id uuid)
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
    'refund_due_paise', coalesce(sum(p.amount_paise) filter (where i.status = 'void' and i.refund_settled_at is null), 0))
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

revoke execute on function
  public.dashboard_attention(uuid),
  public.retry_payment_link(uuid),
  public.mark_refund_settled(uuid, text)
from public, anon;
grant execute on function
  public.dashboard_attention(uuid),
  public.retry_payment_link(uuid),
  public.mark_refund_settled(uuid, text)
to authenticated;
