-- ============================================================================
--  New payment link when the amount due changes.
--
--  A Razorpay link charges a fixed amount (accept_partial is off). When staff
--  record a part payment by hand (cash, bank transfer), the open link still
--  asks for the old amount, so the customer could overpay. Now:
--
--   1. The amount a link charges is stored (invoices.link_amount_paise).
--   2. An open invoice whose link amount no longer matches what is due joins
--      the cancel queue, like a paid or voided invoice.
--   3. Once Razorpay confirms the cancel, the link is retired (kept in
--      retired_payment_links so late webhooks still find the invoice) and
--      the invoice goes back to the creation queue for the new amount.
--
--  The customer's WhatsApp messages link to /p/<token>, which always forwards
--  to the current link, so nothing needs re-sending.
--
--  Razorpay wants reference_id unique per account, cancelled links included,
--  so each new link gets the next generation: <invoice id>, <id>-r1, <id>-r2 ...
--
--  Also fixed: an invoice part-paid by hand before it ever got a link never got
--  one (the creation queue only took 'issued' invoices).
-- ============================================================================

alter table public.invoices
  add column link_amount_paise bigint,                 -- what the current link charges
  add column link_generation   int not null default 0 check (link_generation between 0 and 99);

-- Links made before this migration: an issued invoice with nothing paid got a
-- link for its full total. Part-paid ones are unknown and stay as they are.
update public.invoices set link_amount_paise = total_paise
 where razorpay_payment_link_id is not null and status = 'issued' and amount_paid_paise = 0;

create table public.retired_payment_links (
  link_id      text primary key,
  org_id       uuid not null,
  invoice_id   uuid not null,
  amount_paise bigint,
  final_status text,
  retired_at   timestamptz not null default now(),
  foreign key (org_id, invoice_id) references public.invoices (org_id, id) on delete cascade
);
create index retired_payment_links_invoice_idx on public.retired_payment_links (invoice_id);
alter table public.retired_payment_links enable row level security;   -- no policies = service_role only
revoke all on public.retired_payment_links from anon, authenticated;

drop index public.invoices_link_pending_idx;
create index invoices_link_pending_idx on public.invoices (link_next_attempt_at)
  where status in ('issued', 'partially_paid') and razorpay_payment_link_id is null;

-- ---- helpers -------------------------------------------------------------------

-- The reference_id sent to Razorpay for an invoice's n-th link.
create function private.link_reference(p_invoice_id uuid, p_generation int)
returns text language sql immutable set search_path = '' as $$
  select case when p_generation = 0 then p_invoice_id::text else p_invoice_id::text || '-r' || p_generation end
$$;

-- The invoice's link must be cancelled: paid another way, voided, or charging
-- the wrong amount.
create function private.link_should_go(p_status public.invoice_status, p_link_amount bigint, p_total bigint, p_paid bigint)
returns boolean language sql immutable set search_path = '' as $$
  select p_status in ('paid', 'void')
      or (p_status in ('issued', 'partially_paid') and p_link_amount is not null and p_link_amount <> p_total - p_paid)
$$;

-- Moves an open invoice's dead link aside and queues a new one.
create function private.retire_payment_link(p_invoice_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare v_inv public.invoices;
begin
  select * into v_inv from public.invoices where id = p_invoice_id for update;
  if v_inv.razorpay_payment_link_id is null then return; end if;
  insert into public.retired_payment_links (link_id, org_id, invoice_id, amount_paise, final_status)
  values (v_inv.razorpay_payment_link_id, v_inv.org_id, v_inv.id, v_inv.link_amount_paise, v_inv.payment_link_status)
  on conflict (link_id) do nothing;
  update public.invoices
     set razorpay_payment_link_id = null, razorpay_short_url = null, payment_link_status = null,
         link_amount_paise = null, link_generation = link_generation + 1,
         link_attempts = 0, link_next_attempt_at = now(), link_last_error = null
   where id = p_invoice_id;
end $$;

-- ---- creation queue: part-paid invoices too ----------------------------------------
create or replace function public.claim_invoices_needing_links(p_limit int default 25)
returns setof public.invoices language sql security definer set search_path = '' as $$
  update public.invoices i
     set link_next_attempt_at = now() + interval '5 minutes',
         link_attempts        = i.link_attempts + 1
   where i.id in (
     select id from public.invoices
      where status in ('issued', 'partially_paid') and razorpay_payment_link_id is null
        and link_next_attempt_at <= now() and link_attempts < 10
      order by link_next_attempt_at
      limit p_limit
      for update skip locked)
  returning i.*
$$;

-- Now also records the amount the link charges.
drop function public.attach_payment_link(uuid, text, text);
create function public.attach_payment_link(p_invoice_id uuid, p_link_id text, p_short_url text, p_amount_paise bigint default null)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_inv  public.invoices;
  v_auto boolean := true;
begin
  update public.invoices
     set razorpay_payment_link_id = p_link_id, razorpay_short_url = p_short_url, link_amount_paise = p_amount_paise,
         payment_link_status = 'created', link_last_error = null, link_next_attempt_at = null
   where id = p_invoice_id and razorpay_payment_link_id is null
  returning * into v_inv;
  if not found then return; end if;          -- another worker got there first

  if v_inv.subscription_id is not null then
    select auto_send into v_auto from public.subscriptions where id = v_inv.subscription_id;
  end if;
  if v_auto then
    -- Deduped: a replacement link doesn't send the invoice again.
    perform private.enqueue_invoice_message(v_inv.id, 'invoice', 'invoice_new', 'inv:' || v_inv.id || ':new');
  end if;
end $$;

-- ---- cancel queue: wrong-amount links too ---------------------------------------------
create or replace function public.claim_links_to_cancel(p_limit int default 25)
returns setof public.invoices language sql security definer set search_path = '' as $$
  update public.invoices i
     set payment_link_status  = 'cancelling',
         link_next_attempt_at = now() + interval '5 minutes',
         link_attempts        = case when i.payment_link_status = 'cancelling' then i.link_attempts + 1 else 1 end
   where i.id in (
     select id from public.invoices
      where razorpay_payment_link_id is not null
        and private.link_should_go(status, link_amount_paise, total_paise, amount_paid_paise)
        and (payment_link_status in ('created', 'partially_paid')
             or (payment_link_status = 'cancelling' and link_next_attempt_at < now()))
      limit p_limit
      for update skip locked)
  returning i.*
$$;

-- As before; and when the invoice is still open (the amount changed), a
-- cancelled link is retired and a new one queued. If the customer paid the
-- old link first ('paid'), the webhook records it and nothing is replaced.
create or replace function public.finish_link_cancel(
  p_invoice_id uuid, p_link_status text, p_error text default null, p_retry_in_seconds int default null)
returns void language plpgsql security definer set search_path = '' as $$
declare v_inv public.invoices;
begin
  if p_link_status is not null and p_link_status not in ('cancelled', 'expired', 'paid') then
    raise exception 'finish_link_cancel: % is not a final link status', p_link_status;
  end if;

  update public.invoices
     set payment_link_status  = case when p_link_status is not null then p_link_status
                                     when p_retry_in_seconds is not null then 'cancelling'
                                     else 'cancel_failed' end,
         link_next_attempt_at = case when p_link_status is null and p_retry_in_seconds is not null
                                     then now() + make_interval(secs => p_retry_in_seconds) end,
         link_last_error      = p_error
   where id = p_invoice_id and payment_link_status = 'cancelling'
  returning * into v_inv;

  if found and v_inv.payment_link_status in ('cancelled', 'expired') and v_inv.status in ('issued', 'partially_paid') then
    perform private.retire_payment_link(p_invoice_id);
  end if;
end $$;

-- ---- Razorpay webhook: generations and retired links ----------------------------------
create or replace function public.apply_razorpay_event(p_org_id uuid, p_event_id text, p_payload jsonb)
returns text language plpgsql security definer set search_path = '' as $$
declare
  v_event   text  := p_payload ->> 'event';
  v_link    jsonb := p_payload #> '{payload,payment_link,entity}';
  v_pay     jsonb := p_payload #> '{payload,payment,entity}';
  v_inv     public.invoices;
  v_retired public.retired_payment_links;
begin
  insert into public.webhook_events (provider, event_id, event_type, org_id, payload)
  values ('razorpay', p_event_id, v_event, p_org_id, p_payload)
  on conflict (provider, event_id) do nothing;
  if not found then return 'duplicate'; end if;

  if v_link is null then
    update public.webhook_events set processed_at = now(), error = 'ignored: not a payment_link event'
     where provider = 'razorpay' and event_id = p_event_id;
    return 'ignored';
  end if;

  -- The current link, by id AND org (a valid signature for org A can't touch
  -- org B). Fallback on reference_id: a customer can pay within seconds of link
  -- creation, before attach_payment_link has committed the link id.
  select * into v_inv from public.invoices
   where org_id = p_org_id
     and (razorpay_payment_link_id = v_link ->> 'id'
          or (razorpay_payment_link_id is null
              and private.link_reference(id, link_generation) = v_link ->> 'reference_id'))
   for update;
  if not found then
    -- An earlier link of an invoice whose amount changed.
    select * into v_retired from public.retired_payment_links where link_id = v_link ->> 'id' and org_id = p_org_id;
    if found then
      select * into v_inv from public.invoices where id = v_retired.invoice_id for update;
    end if;
  end if;
  if v_inv.id is null then
    update public.webhook_events set processed_at = now(), error = 'unknown payment link'
     where provider = 'razorpay' and event_id = p_event_id;
    return 'unknown_link';
  end if;

  if v_event in ('payment_link.paid', 'payment_link.partially_paid') and v_pay is not null then
    insert into public.payments
      (org_id, invoice_id, amount_paise, method, razorpay_payment_id, razorpay_order_id, paid_at, raw, recorded_by)
    values
      (v_inv.org_id, v_inv.id, (v_pay ->> 'amount')::bigint, 'razorpay', v_pay ->> 'id',
       v_pay ->> 'order_id', to_timestamp((v_pay ->> 'created_at')::bigint), v_pay, null)
    on conflict (razorpay_payment_id) do nothing;   -- trigger updates invoice and enqueues receipt
  end if;

  if v_retired.link_id is not null then
    update public.retired_payment_links set final_status = v_link ->> 'status' where link_id = v_retired.link_id;
  else
    update public.invoices
       set razorpay_payment_link_id = coalesce(razorpay_payment_link_id, v_link ->> 'id'),
           payment_link_status      = v_link ->> 'status'
     where id = v_inv.id;
  end if;
  update public.webhook_events set processed_at = now() where provider = 'razorpay' and event_id = p_event_id;
  return 'ok';
end $$;

-- ---- re-arming after new keys: part-paid invoices too ------------------------------------
create or replace function public.save_razorpay_credentials(
  p_org_id uuid, p_key_id text, p_key_secret_enc text, p_webhook_secret_enc text)
returns int language plpgsql security definer set search_path = '' as $$
declare
  v_links   int;
  v_cancels int;
begin
  if p_key_id is null or p_key_id !~ '^rzp_(test|live)_[A-Za-z0-9]{6,40}$' then
    raise exception 'invalid Razorpay key id' using errcode = '22023';
  end if;

  update public.organizations set razorpay_key_id = p_key_id where id = p_org_id;
  if not found then raise exception 'organisation % not found', p_org_id using errcode = 'P0002'; end if;

  insert into public.org_credentials (org_id, razorpay_key_secret_enc, razorpay_webhook_secret_enc)
  values (p_org_id, p_key_secret_enc, p_webhook_secret_enc)
  on conflict (org_id) do update set
    razorpay_key_secret_enc     = coalesce(excluded.razorpay_key_secret_enc, org_credentials.razorpay_key_secret_enc),
    razorpay_webhook_secret_enc = coalesce(excluded.razorpay_webhook_secret_enc, org_credentials.razorpay_webhook_secret_enc),
    updated_at                  = now();

  if not exists (select 1 from public.org_credentials
                  where org_id = p_org_id and razorpay_key_secret_enc is not null and razorpay_webhook_secret_enc is not null) then
    raise exception 'both the key secret and the webhook secret are required' using errcode = '22023';
  end if;

  -- Parked = no lease time, or out of attempts. A row on a live lease
  -- (time set, attempts left) belongs to a worker right now; leave it.
  update public.invoices
     set link_next_attempt_at = now(), link_attempts = 0, link_last_error = null
   where org_id = p_org_id and status in ('issued', 'partially_paid') and razorpay_payment_link_id is null
     and (link_next_attempt_at is null or link_attempts >= 10);
  get diagnostics v_links = row_count;

  update public.invoices
     set payment_link_status = 'cancelling', link_next_attempt_at = now() - interval '1 second',
         link_attempts = 0, link_last_error = null
   where org_id = p_org_id and payment_link_status = 'cancel_failed';
  get diagnostics v_cancels = row_count;

  return v_links + v_cancels;
end $$;

-- ---- the minute cron: same rules as the claims ---------------------------------------------
create function private.has_dispatch_work()
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.message_logs where status = 'queued' and next_attempt_at <= now())
      or exists (select 1 from public.invoices
                  where status in ('issued', 'partially_paid') and razorpay_payment_link_id is null
                    and link_next_attempt_at <= now() and link_attempts < 10)
      or exists (select 1 from public.invoices
                  where razorpay_payment_link_id is not null
                    and private.link_should_go(status, link_amount_paise, total_paise, amount_paid_paise)
                    and (payment_link_status in ('created', 'partially_paid')
                         or (payment_link_status = 'cancelling' and link_next_attempt_at < now())))
$$;

create or replace function private.kick_dispatcher()
returns void language plpgsql security definer set search_path = '' as $$
begin
  if private.has_dispatch_work() then
    perform net.http_post(
      url     := (select decrypted_secret from vault.decrypted_secrets where name = 'app_url') || '/api/jobs/dispatch',
      headers := jsonb_build_object(
                   'Content-Type',  'application/json',
                   'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'cron_secret')),
      body    := '{}'::jsonb,
      timeout_milliseconds := 30000);
  end if;
end $$;

revoke execute on function
  private.link_reference(uuid, int),
  private.link_should_go(public.invoice_status, bigint, bigint, bigint),
  private.retire_payment_link(uuid),
  private.has_dispatch_work(),
  private.kick_dispatcher()
from public;

revoke execute on function public.attach_payment_link(uuid, text, text, bigint) from public, anon, authenticated;
grant  execute on function public.attach_payment_link(uuid, text, text, bigint) to service_role;
