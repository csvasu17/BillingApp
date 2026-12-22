-- ============================================================================
--  Inbound WhatsApp messages (Meta webhook, POST /api/webhooks/whatsapp).
--
--  Logs the message against every matching customer and handles consent:
--    STOP / UNSUBSCRIBE / OPT OUT -> opted out; queued messages are skipped
--    START / SUBSCRIBE / OPT IN   -> opted in again (source 'whatsapp_reply')
--  Any message also opens Meta's 24-hour customer-service window
--  (wa_last_inbound_at).
--
--  Which business is the customer talking to?
--    1. A reply to one of our messages (context wamid): that message's business.
--    2. A business's own WhatsApp number: that business.
--    3. The shared platform number: every business on it with this customer.
--       A STOP there opts out of all of them, which errs on the side of the
--       customer.
--
--  Idempotent: Meta redelivers webhooks, so each message is applied once per
--  business, keyed on 'in:<wamid>'. Consent changes are ordered by message
--  time, so a late redelivery of an old STOP can't undo a newer START.
-- ============================================================================
create function public.apply_wa_inbound(
  p_phone_number_id text,     -- our number the message was sent to
  p_is_platform     boolean,  -- true if that is the shared platform number
  p_from            text,     -- customer's number as Meta sends it (digits, no '+')
  p_wamid           text,
  p_ts              timestamptz,
  p_text            text,     -- message text or button text; null for media
  p_context_wamid   text default null,
  p_payload         jsonb default '{}'::jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_phone  text := '+' || regexp_replace(coalesce(p_from, ''), '[^0-9]', '', 'g');
  v_word   text := regexp_replace(upper(regexp_replace(trim(coalesce(p_text, '')), '\s+', ' ', 'g')), '[.!]+$', '');
  v_action text;
  v_ctx    uuid;
  v_n      int := 0;
  r        record;
begin
  if v_phone !~ '^\+[1-9][0-9]{7,14}$' or p_wamid is null then
    return jsonb_build_object('action', 'ignored', 'customers', 0);
  end if;

  v_action := case
    when v_word in ('STOP', 'STOP ALL', 'UNSUBSCRIBE', 'OPT OUT', 'OPTOUT') then 'opt_out'
    when v_word in ('START', 'SUBSCRIBE', 'OPT IN', 'OPTIN')                then 'opt_in'
    else 'message' end;

  if p_context_wamid is not null then
    select org_id into v_ctx from public.message_logs where wa_message_id = p_context_wamid;
  end if;

  for r in
    select c.id, c.org_id
      from public.customers c
      join public.organizations o on o.id = c.org_id
     where c.phone_e164 = v_phone and c.archived_at is null
       and case when v_ctx is not null then c.org_id = v_ctx
                when p_is_platform    then o.wa_phone_number_id is null
                else o.wa_phone_number_id = p_phone_number_id end
       for update of c
  loop
    insert into public.message_logs
      (org_id, customer_id, direction, kind, dedupe_key, phone_e164, payload, body_preview, status, next_attempt_at, sent_at)
    values
      (r.org_id, r.id, 'inbound', 'inbound', 'in:' || p_wamid, v_phone, p_payload, left(p_text, 500), 'received', null, p_ts)
    on conflict (org_id, dedupe_key) do nothing;
    continue when not found;               -- redelivery, already applied
    v_n := v_n + 1;

    update public.customers c set
      wa_last_inbound_at = greatest(c.wa_last_inbound_at, p_ts),
      wa_opted_out_at    = case
        when v_action = 'opt_out' and p_ts > coalesce(c.wa_opt_in_at, '-infinity') then coalesce(c.wa_opted_out_at, p_ts)
        when v_action = 'opt_in'  and p_ts > coalesce(c.wa_opted_out_at, '-infinity') then null
        else c.wa_opted_out_at end,
      wa_opt_in_at       = case
        when v_action = 'opt_in' and p_ts > coalesce(c.wa_opted_out_at, '-infinity') then p_ts
        else c.wa_opt_in_at end,
      wa_opt_in_source   = case
        when v_action = 'opt_in' and p_ts > coalesce(c.wa_opted_out_at, '-infinity') then 'whatsapp_reply'
        else c.wa_opt_in_source end
     where c.id = r.id;

    if v_action = 'opt_out' then
      update public.message_logs set status = 'skipped', error_message = 'customer opted out'
       where customer_id = r.id and direction = 'outbound' and status = 'queued';
    end if;
  end loop;

  return jsonb_build_object('action', v_action, 'customers', v_n);
end $$;

revoke execute on function public.apply_wa_inbound(text, boolean, text, text, timestamptz, text, text, jsonb)
  from public, anon, authenticated;
grant execute on function public.apply_wa_inbound(text, boolean, text, text, timestamptz, text, text, jsonb)
  to service_role;
