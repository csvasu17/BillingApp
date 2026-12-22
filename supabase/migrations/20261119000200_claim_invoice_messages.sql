-- Lets the Razorpay webhook send the receipt it just caused immediately, instead
-- of waiting up to a minute for the dispatcher. Same lease semantics as
-- claim_outbound_messages, scoped to one invoice.
create function public.claim_invoice_messages(p_invoice_id uuid, p_kinds public.message_kind[] default null)
returns setof public.message_logs language sql security definer set search_path = '' as $$
  update public.message_logs m
     set status = 'sending', locked_until = now() + interval '2 minutes',
         attempt_count = m.attempt_count + 1
   where m.id in (
     select id from public.message_logs
      where invoice_id = p_invoice_id
        and status = 'queued' and next_attempt_at <= now()
        and (p_kinds is null or kind = any (p_kinds))
      for update skip locked)
  returning m.*
$$;

revoke execute on function public.claim_invoice_messages(uuid, public.message_kind[]) from public, anon, authenticated;
grant  execute on function public.claim_invoice_messages(uuid, public.message_kind[]) to service_role;
