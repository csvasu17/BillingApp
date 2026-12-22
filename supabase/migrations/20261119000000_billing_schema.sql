-- ============================================================================
--  WhatsApp Invoice & Recurring Fee Automation: core schema
--  Target: Supabase (Postgres 15+)
--
--  Conventions
--   * Every tenant-owned row has org_id. Child rows point at parents through
--     composite FKs (org_id, id). RLS only checks the row's own org_id, so a
--     plain FK would let a client attach its invoice to another tenant's
--     customer_id. The composite FK closes that hole.
--   * Money is integer paise (bigint). No floats, no numeric rupees.
--   * "A calendar day in India" is a `date` computed in the org's timezone.
--     Instants are timestamptz.
--   * Clients (authenticated) get RLS plus column-level grants. State changes
--     (issue, void, pay) go through SECURITY DEFINER functions. Workers and
--     webhooks use the service_role key and call service-only RPCs.
--   * anon gets nothing. Public pay/invoice pages are rendered server-side.
-- ============================================================================

create schema if not exists private;   -- not exposed through PostgREST

-- ---------------------------------------------------------------- types ----
create type public.member_role         as enum ('owner', 'admin', 'staff');
create type public.billing_interval    as enum ('week', 'month', 'year');
create type public.subscription_status as enum ('active', 'paused', 'cancelled');
create type public.invoice_status      as enum ('draft', 'issued', 'partially_paid', 'paid', 'void');
create type public.payment_method      as enum ('razorpay', 'cash', 'upi_manual', 'bank_transfer', 'cheque');
create type public.message_direction   as enum ('outbound', 'inbound');
create type public.message_kind        as enum ('invoice', 'reminder', 'receipt', 'manual', 'inbound');
create type public.message_status      as enum (
  'queued',     -- in the outbox, waiting for the dispatcher
  'sending',    -- claimed by a worker (leased)
  'accepted',   -- Meta API returned a wamid
  'sent', 'delivered', 'read', 'failed',   -- from Meta status webhooks
  'skipped',    -- not sent: no opt-in, opted out, invoice already paid/void
  'received'    -- inbound message
);

create domain public.e164_phone     as text check (value ~ '^\+[1-9][0-9]{7,14}$');
create domain public.gstin          as text check (value ~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$');
create domain public.gst_state_code as text check (value ~ '^[0-9]{2}$');

-- ============================================================================
--  TABLES
-- ============================================================================

-- ------------------------------------------------------- organizations ----
create table public.organizations (
  id                 uuid primary key default gen_random_uuid(),
  name               text not null check (length(name) between 1 and 200),
  business_type      text check (business_type in ('coaching', 'gym', 'b2b', 'other')),

  -- GST identity. gstin null = unregistered (below threshold): no tax is charged.
  legal_name         text,
  gstin              public.gstin,
  state_code         public.gst_state_code,          -- e.g. '27' Maharashtra
  address            text,

  -- invoicing defaults
  -- GST rule 46: serial number must be unique per FY and at most 16 chars.
  -- PREFIX(<=4) + '/' + '26-27' + '/' + 00001 = 16 chars.
  invoice_prefix     text not null default 'INV' check (invoice_prefix ~ '^[A-Z0-9]{1,4}$'),
  default_due_days   int  not null default 7 check (default_due_days between 0 and 90),
  timezone           text not null default 'Asia/Kolkata',
  reminder_offsets   int[] not null default '{-2,0,3,7}'      -- days relative to due_date
                     check (cardinality(reminder_offsets) <= 8),

  -- integrations (non-secret parts only; secrets live in org_credentials)
  razorpay_key_id        text,
  razorpay_webhook_token text not null unique default replace(gen_random_uuid()::text, '-', ''),
  wa_phone_number_id     text unique,   -- null = send from the platform's shared number
  wa_display_phone       text,

  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- Secrets: RLS on with no policies, and no grants, so only service_role reads it.
-- Store ciphertext (AES-256-GCM with a key held in the app env or Supabase Vault).
create table public.org_credentials (
  org_id                      uuid primary key references public.organizations (id) on delete cascade,
  razorpay_key_secret_enc     text,
  razorpay_webhook_secret_enc text,
  wa_access_token_enc         text,
  updated_at                  timestamptz not null default now()
);

create table public.organization_members (
  org_id     uuid not null references public.organizations (id) on delete cascade,
  user_id    uuid not null references auth.users (id) on delete cascade,
  role       public.member_role not null default 'staff',
  created_at timestamptz not null default now(),
  primary key (org_id, user_id)
);
create index organization_members_user_idx on public.organization_members (user_id);

-- ------------------------------------------------------------ customers ----
-- The payer. For coaching centres that is usually the parent. The student goes
-- on subscriptions.beneficiary_name, so one parent with two kids is one
-- customer with two subscriptions. Phone is deliberately not unique.
create table public.customers (
  id                 uuid primary key default gen_random_uuid(),
  org_id             uuid not null references public.organizations (id) on delete cascade,
  name               text not null check (length(name) between 1 and 200),
  phone_e164         public.e164_phone not null,
  email              text,
  gstin              public.gstin,              -- B2B customers
  state_code         public.gst_state_code,     -- drives place of supply (CGST+SGST vs IGST)
  billing_address    text,
  notes              text,

  -- WhatsApp consent. Meta requires opt-in before business-initiated messages.
  wa_opt_in_at       timestamptz,
  wa_opt_in_source   text,                      -- 'form' | 'in_person' | 'import' | 'whatsapp_reply'
  wa_opted_out_at    timestamptz,               -- set when the customer replies STOP
  wa_last_inbound_at timestamptz,               -- opens Meta's 24h customer-service window

  archived_at        timestamptz,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  unique (org_id, id)
);
create index customers_org_phone_idx on public.customers (org_id, phone_e164);
create index customers_org_name_idx  on public.customers (org_id, lower(name));

-- ------------------------------------------------------ recurring_plans ----
-- A fee template: "JEE Batch A, monthly, Rs 3,000" or "Gym quarterly".
create table public.recurring_plans (
  id              uuid primary key default gen_random_uuid(),
  org_id          uuid not null references public.organizations (id) on delete cascade,
  name            text not null check (length(name) between 1 and 200),
  description     text,
  amount_paise    bigint not null check (amount_paise > 0),           -- pre-tax
  interval_unit   public.billing_interval not null default 'month',
  interval_count  int not null default 1 check (interval_count between 1 and 12),  -- 3 x month = quarterly
  hsn_sac         text,
  gst_rate        numeric(5,2) not null default 0 check (gst_rate between 0 and 40),
  due_days        int check (due_days between 0 and 90),              -- null = org default
  is_active       boolean not null default true,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  unique (org_id, id)
);
create index recurring_plans_org_idx on public.recurring_plans (org_id) where is_active;

-- -------------------------------------------------------- subscriptions ----
-- A customer enrolled on a plan. This is the table the billing cron walks.
-- Billing dates come from billing_anchor + n intervals, never from "last date +
-- 1 month". That avoids drift: Jan 31 -> Feb 28 -> Mar 31, not Mar 28.
create table public.subscriptions (
  id                     uuid primary key default gen_random_uuid(),
  org_id                 uuid not null references public.organizations (id) on delete cascade,
  customer_id            uuid not null,
  plan_id                uuid not null,
  beneficiary_name       text,                        -- student or member name
  amount_override_paise  bigint check (amount_override_paise > 0),   -- negotiated fee
  status                 public.subscription_status not null default 'active',
  billing_anchor         date not null,
  cycles_billed          int  not null default 0,     -- maintained by trigger and cron
  next_billing_on        date not null,               -- maintained by trigger and cron
  ends_on                date,                        -- course end: stop billing after this
  auto_send              boolean not null default true,
  last_billing_error     text,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now(),
  unique (org_id, id),
  foreign key (org_id, customer_id) references public.customers (org_id, id),
  foreign key (org_id, plan_id)     references public.recurring_plans (org_id, id)
);
create index subscriptions_due_idx      on public.subscriptions (next_billing_on) where status = 'active';
create index subscriptions_customer_idx on public.subscriptions (org_id, customer_id);
create index subscriptions_plan_idx     on public.subscriptions (org_id, plan_id);

-- ------------------------------------------------------------- invoices ----
-- One row per (org, FY). Incremented inside the issuing transaction, so a
-- rollback leaves no gap in the numbering (GST wants consecutive serials).
create table public.invoice_counters (
  org_id       uuid not null references public.organizations (id) on delete cascade,
  fiscal_year  text not null,           -- '26-27'
  last_number  int  not null default 0,
  primary key (org_id, fiscal_year)
);

create table public.invoices (
  id                       uuid primary key default gen_random_uuid(),
  org_id                   uuid not null references public.organizations (id) on delete cascade,
  customer_id              uuid not null,
  subscription_id          uuid,                     -- null = one-off invoice
  invoice_number           text,                     -- assigned when issued, never for drafts
  status                   public.invoice_status not null default 'draft',

  issue_date               date,
  due_date                 date,
  period_start             date,
  period_end               date,

  -- Snapshot taken at issue time. Later edits to the customer don't rewrite history.
  bill_to                  jsonb not null default '{}'::jsonb,
  place_of_supply          public.gst_state_code,

  subtotal_paise           bigint not null default 0,
  cgst_paise               bigint not null default 0,
  sgst_paise               bigint not null default 0,
  igst_paise               bigint not null default 0,
  total_paise              bigint not null default 0,
  amount_paid_paise        bigint not null default 0,

  -- Razorpay Payment Link (reference_id sent to Razorpay = invoices.id)
  razorpay_payment_link_id text unique,
  razorpay_short_url       text,
  payment_link_status      text,     -- created | partially_paid | paid | cancelling | cancelled | expired
  link_attempts            int not null default 0,
  link_next_attempt_at     timestamptz,              -- also the worker lease
  link_last_error          text,

  -- Unguessable token for https://<app>/p/<token> (pay redirect plus PDF).
  public_token             text not null unique default replace(gen_random_uuid()::text, '-', ''),

  notes                    text,
  issued_at                timestamptz,
  paid_at                  timestamptz,
  voided_at                timestamptz,
  void_reason              text,
  created_by               uuid references auth.users (id) default auth.uid(),
  created_at               timestamptz not null default now(),
  updated_at               timestamptz not null default now(),

  unique (org_id, id),
  unique (org_id, invoice_number),
  foreign key (org_id, customer_id)     references public.customers (org_id, id),
  foreign key (org_id, subscription_id) references public.subscriptions (org_id, id),
  check (status = 'draft' or invoice_number is not null),
  check (invoice_number is null or length(invoice_number) <= 16),
  check (total_paise = subtotal_paise + cgst_paise + sgst_paise + igst_paise),
  check (igst_paise = 0 or (cgst_paise = 0 and sgst_paise = 0)),
  check (amount_paid_paise >= 0),
  check (period_end is null or period_start is null or period_end >= period_start)
);
-- Makes the cron idempotent: at most one live invoice per subscription period.
create unique index invoices_one_per_period
  on public.invoices (subscription_id, period_start) where status <> 'void';
create index invoices_org_status_due_idx on public.invoices (org_id, status, due_date);
create index invoices_customer_idx       on public.invoices (org_id, customer_id);
create index invoices_open_due_idx       on public.invoices (due_date) where status in ('issued', 'partially_paid');
create index invoices_link_pending_idx   on public.invoices (link_next_attempt_at)
  where status = 'issued' and razorpay_payment_link_id is null;

create table public.invoice_items (
  id                uuid primary key default gen_random_uuid(),
  org_id            uuid not null,
  invoice_id        uuid not null,
  description       text not null check (length(description) between 1 and 500),
  hsn_sac           text,
  quantity          numeric(10,2) not null default 1 check (quantity > 0),
  unit_price_paise  bigint not null check (unit_price_paise >= 0),
  gst_rate          numeric(5,2) not null default 0 check (gst_rate between 0 and 40),
  amount_paise      bigint generated always as (round(quantity * unit_price_paise)::bigint) stored,
  sort_order        int not null default 0,
  foreign key (org_id, invoice_id) references public.invoices (org_id, id) on delete cascade
);
create index invoice_items_invoice_idx on public.invoice_items (invoice_id);

-- ------------------------------------------------------------- payments ----
create table public.payments (
  id                   uuid primary key default gen_random_uuid(),
  org_id               uuid not null,
  invoice_id           uuid not null,
  amount_paise         bigint not null check (amount_paise > 0),
  method               public.payment_method not null,
  razorpay_payment_id  text unique,          -- webhook idempotency
  razorpay_order_id    text,
  reference            text,                 -- UTR / cheque number for manual entries
  paid_at              timestamptz not null default now(),
  recorded_by          uuid references auth.users (id) default auth.uid(),
  raw                  jsonb,
  created_at           timestamptz not null default now(),
  foreign key (org_id, invoice_id) references public.invoices (org_id, id),
  check ((method = 'razorpay') = (razorpay_payment_id is not null))
);
create index payments_invoice_idx on public.payments (invoice_id);
create index payments_org_paid_idx on public.payments (org_id, paid_at desc);

-- --------------------------------------------------------- message_logs ----
-- Two jobs in one table:
--  1. Transactional outbox: rows are inserted 'queued' in the same transaction
--     as the business event (invoice issued, payment captured), so a message is
--     never lost and never enqueued for a rolled-back event.
--  2. Audit log: Meta status webhooks move rows forward, inbound messages land here.
create table public.message_logs (
  id               uuid primary key default gen_random_uuid(),
  org_id           uuid not null references public.organizations (id) on delete cascade,
  customer_id      uuid,
  invoice_id       uuid,
  direction        public.message_direction not null default 'outbound',
  kind             public.message_kind not null,
  dedupe_key       text,                  -- 'inv:<id>:new' | 'inv:<id>:rem:3' | 'inv:<id>:receipt'
  phone_e164       public.e164_phone not null,   -- counterpart number
  template_name    text,
  template_lang    text not null default 'en',
  payload          jsonb not null default '{}'::jsonb,  -- render inputs (out) or raw message (in)
  body_preview     text,

  status           public.message_status not null default 'queued',
  wa_message_id    text unique,           -- wamid.*
  attempt_count    int not null default 0,
  next_attempt_at  timestamptz default now(),
  locked_until     timestamptz,
  error_code       int,
  error_message    text,
  pricing_category text,                  -- from Meta status.pricing (utility, marketing, ...)

  sent_at          timestamptz,
  delivered_at     timestamptz,
  read_at          timestamptz,
  failed_at        timestamptz,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),

  unique (org_id, dedupe_key),
  foreign key (org_id, customer_id) references public.customers (org_id, id),
  foreign key (org_id, invoice_id)  references public.invoices (org_id, id)
);
create index message_logs_outbox_idx  on public.message_logs (next_attempt_at) where status = 'queued';
create index message_logs_org_time_idx on public.message_logs (org_id, created_at desc);
create index message_logs_invoice_idx on public.message_logs (invoice_id);

-- ------------------------------------------------------- webhook_events ----
-- Raw inbox for every webhook. The unique (provider, event_id) is the dedupe
-- guard. It is written in the same transaction as the side effects.
create table public.webhook_events (
  id           bigint generated always as identity primary key,
  provider     text not null check (provider in ('razorpay', 'whatsapp')),
  event_id     text not null,        -- Razorpay: x-razorpay-event-id. Meta: sha256(body)
  event_type   text,
  org_id       uuid references public.organizations (id) on delete set null,
  payload      jsonb not null,
  received_at  timestamptz not null default now(),
  processed_at timestamptz,
  error        text,
  unique (provider, event_id)
);

-- ============================================================================
--  HELPERS (private schema, SECURITY DEFINER, empty search_path)
-- ============================================================================

-- SECURITY DEFINER bypasses RLS on organization_members, which avoids the
-- infinite recursion you get when a members policy queries members.
create function private.user_org_ids()
returns setof uuid language sql stable security definer set search_path = '' as $$
  select org_id from public.organization_members where user_id = (select auth.uid())
$$;

create function private.user_org_ids_with_role(p_roles public.member_role[])
returns setof uuid language sql stable security definer set search_path = '' as $$
  select org_id from public.organization_members
  where user_id = (select auth.uid()) and role = any (p_roles)
$$;

create function private.has_org_role(p_org uuid, p_roles public.member_role[])
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.organization_members
    where org_id = p_org and user_id = (select auth.uid()) and role = any (p_roles))
$$;

create function private.org_today(p_org uuid)
returns date language sql stable security definer set search_path = '' as $$
  select (now() at time zone o.timezone)::date from public.organizations o where o.id = p_org
$$;

create function private.add_interval(p_anchor date, p_unit public.billing_interval, p_n int)
returns date language sql immutable set search_path = '' as $$
  select (p_anchor + case p_unit
            when 'week'  then make_interval(weeks  => p_n)
            when 'month' then make_interval(months => p_n)
            when 'year'  then make_interval(years  => p_n)
          end)::date
$$;

create function private.fiscal_year(p_d date)
returns text language sql immutable set search_path = '' as $$
  -- Indian FY runs Apr-Mar: 2026-11-19 -> '26-27', 2027-02-01 -> '26-27'
  select case when extract(month from p_d) >= 4
              then to_char(p_d, 'YY') || '-' || to_char(p_d + interval '1 year', 'YY')
              else to_char(p_d - interval '1 year', 'YY') || '-' || to_char(p_d, 'YY')
         end
$$;

create function private.wa_status_rank(s public.message_status)
returns int language sql immutable set search_path = '' as $$
  select case s when 'queued' then 0 when 'sending' then 1 when 'accepted' then 2
                when 'sent' then 3 when 'delivered' then 4 when 'read' then 5
                when 'failed' then 6 else -1 end
$$;

create function private.touch_updated_at()
returns trigger language plpgsql set search_path = '' as $$
begin
  new.updated_at := now();
  return new;
end $$;

-- --------------------------------------------------- invoice numbering ----
create function private.next_invoice_number(p_org uuid, p_issue_date date)
returns text language plpgsql security definer set search_path = '' as $$
declare
  v_fy     text := private.fiscal_year(p_issue_date);
  v_n      int;
  v_prefix text;
begin
  insert into public.invoice_counters as c (org_id, fiscal_year, last_number)
  values (p_org, v_fy, 1)
  on conflict (org_id, fiscal_year) do update set last_number = c.last_number + 1
  returning c.last_number into v_n;           -- row lock serialises concurrent issuers

  select invoice_prefix into v_prefix from public.organizations where id = p_org;
  return v_prefix || '/' || v_fy || '/' || lpad(v_n::text, greatest(5, length(v_n::text)), '0');
end $$;

-- ------------------------------------------------------ invoice totals ----
create function private.recalc_invoice_totals(p_invoice_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_inv   public.invoices;
  v_org   public.organizations;
  v_sub   bigint;
  v_tax   bigint;
  v_inter boolean;
begin
  select * into v_inv from public.invoices where id = p_invoice_id for update;
  if not found then return; end if;           -- parent being deleted (cascade)
  if v_inv.status <> 'draft' then
    raise exception 'invoice % is %; its items are locked', v_inv.invoice_number, v_inv.status;
  end if;
  select * into v_org from public.organizations where id = v_inv.org_id;

  select coalesce(sum(amount_paise), 0),
         coalesce(sum(round(amount_paise * gst_rate / 100)), 0)::bigint
    into v_sub, v_tax
    from public.invoice_items where invoice_id = p_invoice_id;

  if v_org.gstin is null then v_tax := 0; end if;      -- unregistered: bill of supply
  v_inter := v_inv.place_of_supply is not null and v_inv.place_of_supply <> v_org.state_code;

  update public.invoices set
    subtotal_paise = v_sub,
    igst_paise     = case when v_inter then v_tax else 0 end,
    cgst_paise     = case when v_inter then 0 else v_tax / 2 end,
    sgst_paise     = case when v_inter then 0 else v_tax - v_tax / 2 end,
    total_paise    = v_sub + v_tax
  where id = p_invoice_id;
end $$;

create function private.on_invoice_items_changed()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'DELETE' then
    perform private.recalc_invoice_totals(old.invoice_id);
  else
    perform private.recalc_invoice_totals(new.invoice_id);
    if tg_op = 'UPDATE' and new.invoice_id <> old.invoice_id then
      perform private.recalc_invoice_totals(old.invoice_id);
    end if;
  end if;
  return null;
end $$;

-- ------------------------------------------- invoice immutability guard ----
create function private.guard_invoice_update()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if old.status <> 'draft' and (
       new.org_id         is distinct from old.org_id
    or new.customer_id    is distinct from old.customer_id
    or new.invoice_number is distinct from old.invoice_number
    or new.issue_date     is distinct from old.issue_date
    or new.bill_to        is distinct from old.bill_to
    or new.place_of_supply is distinct from old.place_of_supply
    or new.subtotal_paise is distinct from old.subtotal_paise
    or new.cgst_paise     is distinct from old.cgst_paise
    or new.sgst_paise     is distinct from old.sgst_paise
    or new.igst_paise     is distinct from old.igst_paise
    or new.total_paise    is distinct from old.total_paise) then
    raise exception 'issued invoice % is immutable; void it and issue a new one', old.invoice_number;
  end if;

  if new.status is distinct from old.status and not (
       (old.status = 'draft'          and new.status = 'issued')
    or (old.status = 'issued'         and new.status in ('partially_paid', 'paid', 'void'))
    or (old.status = 'partially_paid' and new.status = 'paid')) then
    raise exception 'illegal invoice transition % -> %', old.status, new.status;
  end if;

  new.updated_at := now();
  return new;
end $$;

-- ---------------------------------------------------- outbox enqueueing ----
create function private.enqueue_invoice_message(
  p_invoice_id uuid, p_kind public.message_kind, p_template text, p_dedupe_key text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_inv  public.invoices;
  v_cust public.customers;
  v_skip text;
begin
  select * into v_inv  from public.invoices  where id = p_invoice_id;
  select * into v_cust from public.customers where id = v_inv.customer_id;

  v_skip := case
    when v_cust.wa_opted_out_at is not null then 'customer opted out'
    when v_cust.wa_opt_in_at   is null      then 'no WhatsApp opt-in recorded'
  end;

  insert into public.message_logs
    (org_id, customer_id, invoice_id, kind, dedupe_key, phone_e164,
     template_name, payload, status, error_message)
  values
    (v_inv.org_id, v_cust.id, v_inv.id, p_kind, p_dedupe_key, v_cust.phone_e164,
     p_template, jsonb_build_object('invoice_id', v_inv.id),
     case when v_skip is null then 'queued' else 'skipped' end::public.message_status, v_skip)
  on conflict (org_id, dedupe_key) do nothing;
end $$;

-- ------------------------------------------------------- issue invoice ----
create function private.issue_invoice_internal(p_invoice_id uuid)
returns public.invoices language plpgsql security definer set search_path = '' as $$
declare
  v_inv   public.invoices;
  v_org   public.organizations;
  v_cust  public.customers;
  v_today date;
begin
  select * into v_inv from public.invoices where id = p_invoice_id for update;
  if not found then raise exception 'invoice % not found', p_invoice_id; end if;
  if v_inv.status <> 'draft' then return v_inv; end if;       -- idempotent

  select * into v_org  from public.organizations where id = v_inv.org_id;
  select * into v_cust from public.customers     where id = v_inv.customer_id;
  v_today := (now() at time zone v_org.timezone)::date;

  -- Fix place of supply first, then recompute tax (CGST+SGST vs IGST).
  update public.invoices
     set place_of_supply = coalesce(place_of_supply, v_cust.state_code, v_org.state_code)
   where id = p_invoice_id;
  perform private.recalc_invoice_totals(p_invoice_id);
  select * into v_inv from public.invoices where id = p_invoice_id;

  if v_inv.total_paise <= 0 then raise exception 'cannot issue an empty invoice'; end if;

  update public.invoices set
    status               = 'issued',
    invoice_number       = private.next_invoice_number(v_org.id, v_today),
    issue_date           = v_today,
    due_date             = coalesce(due_date, v_today + v_org.default_due_days),
    bill_to              = jsonb_build_object(
                             'name', v_cust.name, 'phone', v_cust.phone_e164, 'email', v_cust.email,
                             'gstin', v_cust.gstin, 'state_code', v_cust.state_code,
                             'address', v_cust.billing_address),
    issued_at            = now(),
    link_next_attempt_at = now()             -- hands it to the dispatcher
  where id = p_invoice_id
  returning * into v_inv;

  return v_inv;
end $$;

-- ------------------------------------------------------------ payments ----
create function private.on_payment_inserted()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_inv  public.invoices;
  v_paid bigint;
  v_new  public.invoice_status;
begin
  select * into v_inv from public.invoices where id = new.invoice_id for update;

  if v_inv.status = 'void' and new.method = 'razorpay' then
    -- Customer paid a link we were cancelling. Keep the money on record and
    -- leave the invoice void. The dashboard lists these for refund.
    return new;
  end if;
  if v_inv.status not in ('issued', 'partially_paid', 'paid') then
    raise exception 'cannot record a payment against a % invoice', v_inv.status;
  end if;

  select coalesce(sum(amount_paise), 0) into v_paid from public.payments where invoice_id = new.invoice_id;
  v_new := case when v_paid >= v_inv.total_paise then 'paid' else 'partially_paid' end;

  update public.invoices set
    amount_paid_paise = v_paid,
    status            = v_new,
    paid_at           = case when v_new = 'paid' then coalesce(paid_at, new.paid_at) else paid_at end
  where id = new.invoice_id;

  if v_new = 'paid' and v_inv.status <> 'paid' then
    perform private.enqueue_invoice_message(
      new.invoice_id, 'receipt', 'payment_receipt', 'inv:' || new.invoice_id || ':receipt');
    -- Stop any reminders that haven't gone out yet.
    update public.message_logs set status = 'skipped', error_message = 'invoice paid'
     where invoice_id = new.invoice_id and kind = 'reminder' and status = 'queued';
  end if;
  return new;
end $$;

-- ------------------------------------------------- subscription schedule ----
create function private.subscription_schedule()
returns trigger language plpgsql security definer set search_path = '' as $$
declare
  v_today date := private.org_today(new.org_id);
  v_unit  public.billing_interval;
  v_count int;
begin
  if tg_op = 'INSERT' then
    if new.billing_anchor < v_today - 31 then
      raise exception 'billing start date is more than a month in the past';
    end if;
    new.cycles_billed   := 0;
    new.next_billing_on := new.billing_anchor;

  elsif new.billing_anchor is distinct from old.billing_anchor then
    if new.billing_anchor < v_today then
      raise exception 'new billing date must be today or later';
    end if;
    new.cycles_billed   := 0;
    new.next_billing_on := new.billing_anchor;

  elsif new.plan_id is distinct from old.plan_id then
    -- Interval may change: re-anchor at the next due date.
    new.billing_anchor  := old.next_billing_on;
    new.cycles_billed   := 0;
    new.next_billing_on := old.next_billing_on;

  elsif old.status = 'paused' and new.status = 'active' then
    -- Skip the periods that passed while paused instead of back-billing them.
    select interval_unit, interval_count into v_unit, v_count
      from public.recurring_plans where id = new.plan_id;
    while new.next_billing_on < v_today loop
      new.cycles_billed   := new.cycles_billed + 1;
      new.next_billing_on := private.add_interval(new.billing_anchor, v_unit, v_count * new.cycles_billed);
    end loop;
  end if;

  new.updated_at := now();
  return new;
end $$;

-- ============================================================================
--  TRIGGERS
-- ============================================================================
create trigger organizations_touch   before update on public.organizations   for each row execute function private.touch_updated_at();
create trigger customers_touch       before update on public.customers       for each row execute function private.touch_updated_at();
create trigger recurring_plans_touch before update on public.recurring_plans for each row execute function private.touch_updated_at();
create trigger message_logs_touch    before update on public.message_logs    for each row execute function private.touch_updated_at();

create trigger subscriptions_schedule before insert or update on public.subscriptions
  for each row execute function private.subscription_schedule();
create trigger invoices_guard before update on public.invoices
  for each row execute function private.guard_invoice_update();
create trigger invoice_items_recalc after insert or update or delete on public.invoice_items
  for each row execute function private.on_invoice_items_changed();
create trigger payments_apply after insert on public.payments
  for each row execute function private.on_payment_inserted();

-- ============================================================================
--  CRON JOBS (pure SQL: called by pg_cron, see the _cron migration)
-- ============================================================================

-- Bills at most one period per subscription per run. It runs hourly, so a
-- missed run catches up without flooding a customer with invoices.
create function private.generate_due_invoices(p_limit int default 500)
returns int language plpgsql security definer set search_path = '' as $$
declare
  r          record;
  v_inv_id   uuid;
  v_today    date;
  v_next     date;
  v_amount   bigint;
  v_count    int := 0;
begin
  for r in
    select s.*, p.name as plan_name, p.amount_paise as plan_amount, p.interval_unit,
           p.interval_count, p.hsn_sac, p.gst_rate, p.due_days,
           o.timezone, o.default_due_days
      from public.subscriptions s
      join public.recurring_plans p on p.id = s.plan_id
      join public.organizations  o on o.id = s.org_id
     where s.status = 'active'
       and s.next_billing_on <= (now() at time zone o.timezone)::date
       and (s.ends_on is null or s.next_billing_on <= s.ends_on)
     order by s.next_billing_on
     limit p_limit
     for update of s skip locked
  loop
    begin   -- subtransaction: one bad subscription doesn't block the rest
      v_inv_id := null;
      v_today  := (now() at time zone r.timezone)::date;
      v_next   := private.add_interval(r.billing_anchor, r.interval_unit, r.interval_count * (r.cycles_billed + 1));
      v_amount := coalesce(r.amount_override_paise, r.plan_amount);

      insert into public.invoices
        (org_id, customer_id, subscription_id, period_start, period_end, due_date)
      values
        (r.org_id, r.customer_id, r.id, r.next_billing_on, v_next - 1,
         greatest(v_today, r.next_billing_on) + coalesce(r.due_days, r.default_due_days))
      on conflict (subscription_id, period_start) where status <> 'void' do nothing
      returning id into v_inv_id;

      if v_inv_id is not null then
        insert into public.invoice_items
          (org_id, invoice_id, description, hsn_sac, quantity, unit_price_paise, gst_rate)
        values
          (r.org_id, v_inv_id,
           r.plan_name || coalesce(' - ' || r.beneficiary_name, '')
             || ' (' || to_char(r.next_billing_on, 'DD Mon YYYY') || ' to ' || to_char(v_next - 1, 'DD Mon YYYY') || ')',
           r.hsn_sac, 1, v_amount, r.gst_rate);
        perform private.issue_invoice_internal(v_inv_id);
        v_count := v_count + 1;
      end if;

      update public.subscriptions
         set cycles_billed = cycles_billed + 1, next_billing_on = v_next, last_billing_error = null
       where id = r.id;
    exception when others then
      update public.subscriptions set last_billing_error = sqlerrm where id = r.id;
    end;
  end loop;
  return v_count;
end $$;

-- Daily. Exact-day match on purpose: if a run is missed, a stale "due in 2 days"
-- message is worse than no message.
create function private.enqueue_due_reminders()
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
  loop
    perform private.enqueue_invoice_message(r.id, 'reminder', 'payment_reminder', 'inv:' || r.id || ':rem:' || r.d);
    v_n := v_n + 1;
  end loop;
  return v_n;
end $$;

create function private.housekeeping()
returns void language plpgsql security definer set search_path = '' as $$
begin
  -- A worker died between calling Meta and recording the result, so the outcome
  -- is unknown. Meta has no idempotency key, so we don't auto-retry (that risks a
  -- duplicate). Mark failed and let staff resend from the UI.
  update public.message_logs
     set status = 'failed', failed_at = now(),
         error_message = 'worker lease expired before the send was confirmed; outcome unknown'
   where status = 'sending' and locked_until < now() - interval '10 minutes';

  delete from public.webhook_events where received_at < now() - interval '90 days';
end $$;

-- ============================================================================
--  RPCs: user-facing (authenticated). Each checks membership itself, because
--  SECURITY DEFINER bypasses RLS.
-- ============================================================================

create function public.create_organization(p_name text, p_business_type text default null)
returns public.organizations language plpgsql security definer set search_path = '' as $$
declare v_org public.organizations;
begin
  if auth.uid() is null then raise exception 'not authenticated' using errcode = '42501'; end if;
  insert into public.organizations (name, business_type) values (p_name, p_business_type) returning * into v_org;
  insert into public.organization_members (org_id, user_id, role) values (v_org.id, auth.uid(), 'owner');
  return v_org;
end $$;

create function public.issue_invoice(p_invoice_id uuid)
returns public.invoices language plpgsql security definer set search_path = '' as $$
declare v_org uuid;
begin
  select org_id into v_org from public.invoices where id = p_invoice_id;
  if v_org is null or not private.has_org_role(v_org, '{owner,admin,staff}') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  return private.issue_invoice_internal(p_invoice_id);
end $$;

create function public.void_invoice(p_invoice_id uuid, p_reason text)
returns public.invoices language plpgsql security definer set search_path = '' as $$
declare v_inv public.invoices;
begin
  select * into v_inv from public.invoices where id = p_invoice_id for update;
  if not found or not private.has_org_role(v_inv.org_id, '{owner,admin}') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if v_inv.status = 'void' then return v_inv; end if;
  if v_inv.status <> 'issued' then
    raise exception 'only unpaid issued invoices can be voided (this one is %)', v_inv.status;
  end if;
  if coalesce(trim(p_reason), '') = '' then raise exception 'a void reason is required'; end if;

  update public.invoices set status = 'void', voided_at = now(), void_reason = p_reason
   where id = p_invoice_id returning * into v_inv;
  update public.message_logs set status = 'skipped', error_message = 'invoice voided'
   where invoice_id = p_invoice_id and status = 'queued';
  return v_inv;     -- the dispatcher cancels the Razorpay link
end $$;

-- ============================================================================
--  RPCs: service-only (dispatcher and webhooks, called with service_role)
-- ============================================================================

-- Invoices that need a Razorpay link. Leases them for 5 minutes.
create function public.claim_invoices_needing_links(p_limit int default 25)
returns setof public.invoices language sql security definer set search_path = '' as $$
  update public.invoices i
     set link_next_attempt_at = now() + interval '5 minutes',
         link_attempts        = i.link_attempts + 1
   where i.id in (
     select id from public.invoices
      where status = 'issued' and razorpay_payment_link_id is null
        and link_next_attempt_at <= now() and link_attempts < 10
      order by link_next_attempt_at
      limit p_limit
      for update skip locked)
  returning i.*
$$;

-- Saves the link and enqueues the WhatsApp invoice in one transaction.
create function public.attach_payment_link(p_invoice_id uuid, p_link_id text, p_short_url text)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_inv  public.invoices;
  v_auto boolean := true;
begin
  update public.invoices
     set razorpay_payment_link_id = p_link_id, razorpay_short_url = p_short_url,
         payment_link_status = 'created', link_last_error = null, link_next_attempt_at = null
   where id = p_invoice_id and razorpay_payment_link_id is null
  returning * into v_inv;
  if not found then return; end if;          -- another worker got there first

  if v_inv.subscription_id is not null then
    select auto_send into v_auto from public.subscriptions where id = v_inv.subscription_id;
  end if;
  if v_auto then
    perform private.enqueue_invoice_message(v_inv.id, 'invoice', 'invoice_new', 'inv:' || v_inv.id || ':new');
  end if;
end $$;

-- Paid/void invoices whose link is still payable (paid in cash, or voided).
create function public.claim_links_to_cancel(p_limit int default 25)
returns setof public.invoices language sql security definer set search_path = '' as $$
  update public.invoices i
     set payment_link_status = 'cancelling', link_next_attempt_at = now() + interval '5 minutes'
   where i.id in (
     select id from public.invoices
      where status in ('paid', 'void') and razorpay_payment_link_id is not null
        and (payment_link_status in ('created', 'partially_paid')
             or (payment_link_status = 'cancelling' and link_next_attempt_at < now()))
      limit p_limit
      for update skip locked)
  returning i.*
$$;

create function public.claim_outbound_messages(p_limit int default 50)
returns setof public.message_logs language sql security definer set search_path = '' as $$
  update public.message_logs m
     set status = 'sending', locked_until = now() + interval '2 minutes',
         attempt_count = m.attempt_count + 1
   where m.id in (
     select id from public.message_logs
      where status = 'queued' and next_attempt_at <= now()
      order by next_attempt_at
      limit p_limit
      for update skip locked)
  returning m.*
$$;

-- p_retry_in_seconds null = no retry (permanent failure, or success).
create function public.complete_outbound_message(
  p_id uuid, p_wa_message_id text, p_error_code int default null,
  p_error text default null, p_retry_in_seconds int default null)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if p_wa_message_id is not null then
    update public.message_logs
       set status = 'accepted', wa_message_id = p_wa_message_id, locked_until = null
     where id = p_id and status = 'sending';
  elsif p_retry_in_seconds is not null then
    update public.message_logs
       set status = 'queued', next_attempt_at = now() + make_interval(secs => p_retry_in_seconds),
           error_code = p_error_code, error_message = p_error, locked_until = null
     where id = p_id and status = 'sending';
  else
    update public.message_logs
       set status = case when p_error is null and p_error_code is null then 'skipped' else 'failed' end::public.message_status,
           failed_at = case when p_error_code is not null then now() end,
           error_code = p_error_code, error_message = p_error, locked_until = null
     where id = p_id and status = 'sending';
  end if;
end $$;

-- Razorpay webhook: dedupe and side effects in one transaction. A crash rolls
-- back the dedupe row too, so Razorpay's retry is processed again.
create function public.apply_razorpay_event(p_org_id uuid, p_event_id text, p_payload jsonb)
returns text language plpgsql security definer set search_path = '' as $$
declare
  v_event text  := p_payload ->> 'event';
  v_link  jsonb := p_payload #> '{payload,payment_link,entity}';
  v_pay   jsonb := p_payload #> '{payload,payment,entity}';
  v_inv   public.invoices;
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

  -- Look up by link id AND org: a valid signature for org A can't touch org B.
  -- Fallback on reference_id (= invoices.id): a customer can pay within seconds
  -- of link creation, before attach_payment_link has committed the link id.
  select * into v_inv from public.invoices
   where org_id = p_org_id
     and (razorpay_payment_link_id = v_link ->> 'id'
          or (razorpay_payment_link_id is null and id::text = v_link ->> 'reference_id'))
   for update;
  if not found then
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

  update public.invoices
     set razorpay_payment_link_id = coalesce(razorpay_payment_link_id, v_link ->> 'id'),
         payment_link_status      = v_link ->> 'status'
   where id = v_inv.id;
  update public.webhook_events set processed_at = now() where provider = 'razorpay' and event_id = p_event_id;
  return 'ok';
end $$;

-- Meta status webhook. Statuses can arrive out of order (delivered before
-- sent), so a status only ever moves forward. Returns false if the wamid is
-- unknown yet (webhook beat the worker's write); the handler answers non-2xx
-- so Meta retries.
create function public.apply_wa_status(
  p_wa_message_id text, p_status text, p_ts timestamptz,
  p_error_code int default null, p_error text default null, p_pricing_category text default null)
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_new public.message_status;
begin
  if p_status not in ('sent', 'delivered', 'read', 'failed') then return true; end if;
  v_new := p_status::public.message_status;

  update public.message_logs m set
    status           = case when private.wa_status_rank(m.status) < private.wa_status_rank(v_new) then v_new else m.status end,
    sent_at          = case when v_new in ('sent', 'delivered', 'read') then coalesce(m.sent_at, p_ts) else m.sent_at end,
    delivered_at     = case when v_new in ('delivered', 'read') then coalesce(m.delivered_at, p_ts) else m.delivered_at end,
    read_at          = case when v_new = 'read'   then coalesce(m.read_at, p_ts)   else m.read_at end,
    failed_at        = case when v_new = 'failed' then coalesce(m.failed_at, p_ts) else m.failed_at end,
    error_code       = coalesce(p_error_code, m.error_code),
    error_message    = coalesce(p_error, m.error_message),
    pricing_category = coalesce(p_pricing_category, m.pricing_category)
  where m.wa_message_id = p_wa_message_id;
  return found;
end $$;

-- ============================================================================
--  ROW-LEVEL SECURITY
-- ============================================================================
alter table public.organizations        enable row level security;
alter table public.org_credentials      enable row level security;   -- no policies = service_role only
alter table public.organization_members enable row level security;
alter table public.customers            enable row level security;
alter table public.recurring_plans      enable row level security;
alter table public.subscriptions        enable row level security;
alter table public.invoice_counters     enable row level security;   -- no policies = service_role only
alter table public.invoices             enable row level security;
alter table public.invoice_items        enable row level security;
alter table public.payments             enable row level security;
alter table public.message_logs         enable row level security;
alter table public.webhook_events       enable row level security;   -- no policies = service_role only

-- Pattern: `org_id in (select private.user_org_ids())`. The sub-select is
-- evaluated once per query (initPlan), not once per row.

-- organizations: members read; owner/admin edit; create via RPC; never delete from the client
create policy org_select on public.organizations for select to authenticated
  using (id in (select private.user_org_ids()));
create policy org_update on public.organizations for update to authenticated
  using      (id in (select private.user_org_ids_with_role('{owner,admin}')))
  with check (id in (select private.user_org_ids_with_role('{owner,admin}')));

-- organization_members: members see the team; owners manage it; anyone may leave
create policy members_select on public.organization_members for select to authenticated
  using (org_id in (select private.user_org_ids()));
create policy members_insert on public.organization_members for insert to authenticated
  with check (org_id in (select private.user_org_ids_with_role('{owner}')));
create policy members_update on public.organization_members for update to authenticated
  using      (org_id in (select private.user_org_ids_with_role('{owner}')))
  with check (org_id in (select private.user_org_ids_with_role('{owner}')));
create policy members_delete on public.organization_members for delete to authenticated
  using (org_id in (select private.user_org_ids_with_role('{owner}')) or user_id = (select auth.uid()));

-- customers: any member reads/writes; only owner/admin delete (the FK blocks it if invoices exist)
create policy customers_select on public.customers for select to authenticated
  using (org_id in (select private.user_org_ids()));
create policy customers_insert on public.customers for insert to authenticated
  with check (org_id in (select private.user_org_ids()));
create policy customers_update on public.customers for update to authenticated
  using (org_id in (select private.user_org_ids())) with check (org_id in (select private.user_org_ids()));
create policy customers_delete on public.customers for delete to authenticated
  using (org_id in (select private.user_org_ids_with_role('{owner,admin}')));

-- recurring_plans: members read; owner/admin manage pricing
create policy plans_select on public.recurring_plans for select to authenticated
  using (org_id in (select private.user_org_ids()));
create policy plans_insert on public.recurring_plans for insert to authenticated
  with check (org_id in (select private.user_org_ids_with_role('{owner,admin}')));
create policy plans_update on public.recurring_plans for update to authenticated
  using      (org_id in (select private.user_org_ids_with_role('{owner,admin}')))
  with check (org_id in (select private.user_org_ids_with_role('{owner,admin}')));
create policy plans_delete on public.recurring_plans for delete to authenticated
  using (org_id in (select private.user_org_ids_with_role('{owner,admin}')));

-- subscriptions: any member enrols/pauses; owner/admin delete
create policy subs_select on public.subscriptions for select to authenticated
  using (org_id in (select private.user_org_ids()));
create policy subs_insert on public.subscriptions for insert to authenticated
  with check (org_id in (select private.user_org_ids()));
create policy subs_update on public.subscriptions for update to authenticated
  using (org_id in (select private.user_org_ids())) with check (org_id in (select private.user_org_ids()));
create policy subs_delete on public.subscriptions for delete to authenticated
  using (org_id in (select private.user_org_ids_with_role('{owner,admin}')));

-- invoices: members read and create drafts. Column grants plus the guard trigger
-- limit what can change. Only drafts can be deleted (no number used yet).
create policy invoices_select on public.invoices for select to authenticated
  using (org_id in (select private.user_org_ids()));
create policy invoices_insert on public.invoices for insert to authenticated
  with check (org_id in (select private.user_org_ids()));
create policy invoices_update on public.invoices for update to authenticated
  using (org_id in (select private.user_org_ids())) with check (org_id in (select private.user_org_ids()));
create policy invoices_delete on public.invoices for delete to authenticated
  using (org_id in (select private.user_org_ids()) and status = 'draft');

-- invoice_items: editable only while the parent is a draft
create policy items_select on public.invoice_items for select to authenticated
  using (org_id in (select private.user_org_ids()));
create policy items_insert on public.invoice_items for insert to authenticated
  with check (org_id in (select private.user_org_ids())
              and exists (select 1 from public.invoices i where i.id = invoice_id and i.status = 'draft'));
create policy items_update on public.invoice_items for update to authenticated
  using      (org_id in (select private.user_org_ids())
              and exists (select 1 from public.invoices i where i.id = invoice_id and i.status = 'draft'))
  with check (org_id in (select private.user_org_ids()));
create policy items_delete on public.invoice_items for delete to authenticated
  using (org_id in (select private.user_org_ids())
         and exists (select 1 from public.invoices i where i.id = invoice_id and i.status = 'draft'));

-- payments: members read and record manual (cash/UPI/cheque) payments only.
-- Razorpay payments come only from the verified webhook. No update/delete.
create policy payments_select on public.payments for select to authenticated
  using (org_id in (select private.user_org_ids()));
create policy payments_insert_manual on public.payments for insert to authenticated
  with check (org_id in (select private.user_org_ids()) and method <> 'razorpay');

-- message_logs: read-only for members. Workers write with service_role.
create policy messages_select on public.message_logs for select to authenticated
  using (org_id in (select private.user_org_ids()));

-- ============================================================================
--  GRANTS (defence in depth on top of RLS)
-- ============================================================================

-- anon: nothing.
revoke all on all tables in schema public from anon;

-- Service-only tables.
revoke all on public.org_credentials, public.invoice_counters, public.webhook_events from authenticated;

-- organizations: integration ids and the webhook token are set by the server only.
revoke insert, update on public.organizations from authenticated;
grant update (name, business_type, legal_name, gstin, state_code, address,
              invoice_prefix, default_due_days, timezone, reminder_offsets)
  on public.organizations to authenticated;

-- customers: opt-out and inbound timestamps come from WhatsApp, not staff.
revoke update on public.customers from authenticated;
grant update (name, phone_e164, email, gstin, state_code, billing_address, notes,
              wa_opt_in_at, wa_opt_in_source, archived_at)
  on public.customers to authenticated;

-- subscriptions: schedule columns are trigger- or cron-maintained.
revoke insert, update on public.subscriptions from authenticated;
grant insert (org_id, customer_id, plan_id, beneficiary_name, amount_override_paise,
              status, billing_anchor, ends_on, auto_send)
  on public.subscriptions to authenticated;
grant update (plan_id, beneficiary_name, amount_override_paise, status, billing_anchor, ends_on, auto_send)
  on public.subscriptions to authenticated;

-- invoices: clients can't set status, number, totals or link fields.
revoke insert, update on public.invoices from authenticated;
grant insert (org_id, customer_id, due_date, period_start, period_end, place_of_supply, notes)
  on public.invoices to authenticated;
grant update (customer_id, due_date, period_start, period_end, place_of_supply, notes)
  on public.invoices to authenticated;

-- invoice_items: amount_paise is generated.
revoke insert, update on public.invoice_items from authenticated;
grant insert (org_id, invoice_id, description, hsn_sac, quantity, unit_price_paise, gst_rate, sort_order)
  on public.invoice_items to authenticated;
grant update (description, hsn_sac, quantity, unit_price_paise, gst_rate, sort_order)
  on public.invoice_items to authenticated;

-- payments: insert manual rows only; no update/delete.
revoke insert, update, delete on public.payments from authenticated;
grant insert (org_id, invoice_id, amount_paise, method, reference, paid_at)
  on public.payments to authenticated;

-- message_logs: read only.
revoke insert, update, delete on public.message_logs from authenticated;

-- Functions. Supabase grants EXECUTE on public functions to anon and
-- authenticated by default, so revoke explicitly.
revoke all on schema private from public;
grant usage on schema private to authenticated, service_role;
revoke execute on all functions in schema private from public;
grant execute on function
  private.user_org_ids(),
  private.user_org_ids_with_role(public.member_role[]),
  private.has_org_role(uuid, public.member_role[])
  to authenticated;

revoke execute on function
  public.create_organization(text, text),
  public.issue_invoice(uuid),
  public.void_invoice(uuid, text)
  from public, anon;
grant execute on function
  public.create_organization(text, text),
  public.issue_invoice(uuid),
  public.void_invoice(uuid, text)
  to authenticated;

revoke execute on function
  public.claim_invoices_needing_links(int),
  public.attach_payment_link(uuid, text, text),
  public.claim_links_to_cancel(int),
  public.claim_outbound_messages(int),
  public.complete_outbound_message(uuid, text, int, text, int),
  public.apply_razorpay_event(uuid, text, jsonb),
  public.apply_wa_status(text, text, timestamptz, int, text, text)
  from public, anon, authenticated;
grant execute on function
  public.claim_invoices_needing_links(int),
  public.attach_payment_link(uuid, text, text),
  public.claim_links_to_cancel(int),
  public.claim_outbound_messages(int),
  public.complete_outbound_message(uuid, text, int, text, int),
  public.apply_razorpay_event(uuid, text, jsonb),
  public.apply_wa_status(text, text, timestamptz, int, text, text)
  to service_role;
