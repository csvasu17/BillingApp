-- ============================================================================
--  Settings page support.
--
--  Credentials are written only by the app (service_role) after it has
--  1. checked through the user's own session that they are an owner/admin, and
--  2. proved the credentials work: a Razorpay API call with the key pair, or a
--     Graph API read of the phone number with the access token.
--  Step 2 is why these aren't callable by authenticated users directly: an
--  owner could otherwise claim another business's WhatsApp phone_number_id and
--  receive its customers' STOP replies and delivery statuses.
--
--  Secrets arrive already sealed (AES-256-GCM, lib/crypto.ts). The database
--  never sees them in plaintext.
-- ============================================================================

-- Reminder days must be sensible: 30 days before due at most, 60 after.
alter table public.organizations
  add constraint organizations_reminder_offsets_range
  check (array_position(reminder_offsets, null) is null
         and -30 <= all (reminder_offsets) and 60 >= all (reminder_offsets));

-- Saves the Razorpay key id and sealed secrets. A null secret keeps the stored
-- one (the form leaves secret fields blank to mean "unchanged").
-- Returns how many invoices were handed back to the dispatcher:
--   * link creation that was parked (no Razorpay yet, bad keys, 10 failed tries)
--   * link cancellation that gave up (cancel_failed)
create function public.save_razorpay_credentials(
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
   where org_id = p_org_id and status = 'issued' and razorpay_payment_link_id is null
     and (link_next_attempt_at is null or link_attempts >= 10);
  get diagnostics v_links = row_count;

  update public.invoices
     set payment_link_status = 'cancelling', link_next_attempt_at = now() - interval '1 second',
         link_attempts = 0, link_last_error = null
   where org_id = p_org_id and payment_link_status = 'cancel_failed';
  get diagnostics v_cancels = row_count;

  return v_links + v_cancels;
end $$;

-- Connects the business's own WhatsApp number, or with p_phone_number_id null
-- goes back to the platform's shared number (and forgets the token).
create function public.save_whatsapp_number(
  p_org_id uuid, p_phone_number_id text, p_display_phone text default null, p_token_enc text default null)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if p_phone_number_id is null then
    update public.organizations set wa_phone_number_id = null, wa_display_phone = null where id = p_org_id;
    if not found then raise exception 'organisation % not found', p_org_id using errcode = 'P0002'; end if;
    update public.org_credentials set wa_access_token_enc = null, updated_at = now() where org_id = p_org_id;
    return;
  end if;

  if p_phone_number_id !~ '^[0-9]{6,32}$' then
    raise exception 'invalid WhatsApp phone number id' using errcode = '22023';
  end if;
  if p_token_enc is null then
    raise exception 'an access token is required' using errcode = '22023';
  end if;

  begin
    update public.organizations
       set wa_phone_number_id = p_phone_number_id, wa_display_phone = left(p_display_phone, 40)
     where id = p_org_id;
    if not found then raise exception 'organisation % not found', p_org_id using errcode = 'P0002'; end if;
  exception when unique_violation then
    raise exception 'this WhatsApp number is already connected to another business' using errcode = '23505';
  end;

  insert into public.org_credentials (org_id, wa_access_token_enc) values (p_org_id, p_token_enc)
  on conflict (org_id) do update set wa_access_token_enc = excluded.wa_access_token_enc, updated_at = now();
end $$;

revoke execute on function
  public.save_razorpay_credentials(uuid, text, text, text),
  public.save_whatsapp_number(uuid, text, text, text)
  from public, anon, authenticated;
grant execute on function
  public.save_razorpay_credentials(uuid, text, text, text),
  public.save_whatsapp_number(uuid, text, text, text)
  to service_role;
