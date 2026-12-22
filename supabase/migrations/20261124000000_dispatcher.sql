-- ============================================================================
--  Dispatcher support: record the outcome of payment-link jobs.
--
--  Link creation and cancellation are claimed with a 5-minute lease
--  (claim_invoices_needing_links / claim_links_to_cancel). These functions
--  replace the lease with the real outcome: done, retry at a time the
--  dispatcher chooses, or park.
--
--  Parked = link_next_attempt_at null, so neither the claim nor
--  private.kick_dispatcher picks the invoice up again. link_last_error says
--  why. Staff retry a parked creation from the UI through
--  POST /api/invoices/create-link, which doesn't use the queue.
-- ============================================================================

-- p_retry_in_seconds null = park.
create function public.defer_link_creation(p_invoice_id uuid, p_error text, p_retry_in_seconds int default null)
returns void language sql security definer set search_path = '' as $$
  update public.invoices
     set link_last_error      = p_error,
         link_next_attempt_at = case when p_retry_in_seconds is not null
                                     then now() + make_interval(secs => p_retry_in_seconds) end
   where id = p_invoice_id and razorpay_payment_link_id is null
$$;

-- Same claim as before, but counts cancel attempts in link_attempts so the
-- dispatcher can back off and give up. Creation is finished once a link
-- exists, so the counter is free to reuse: it restarts at 1 when the
-- cancellation starts.
create or replace function public.claim_links_to_cancel(p_limit int default 25)
returns setof public.invoices language sql security definer set search_path = '' as $$
  update public.invoices i
     set payment_link_status  = 'cancelling',
         link_next_attempt_at = now() + interval '5 minutes',
         link_attempts        = case when i.payment_link_status = 'cancelling' then i.link_attempts + 1 else 1 end
   where i.id in (
     select id from public.invoices
      where status in ('paid', 'void') and razorpay_payment_link_id is not null
        and (payment_link_status in ('created', 'partially_paid')
             or (payment_link_status = 'cancelling' and link_next_attempt_at < now()))
      limit p_limit
      for update skip locked)
  returning i.*
$$;

-- Outcome of one cancellation:
--   p_link_status set     -> done; the link's final status at Razorpay
--   p_retry_in_seconds    -> try again later
--   neither               -> gave up: 'cancel_failed'. The link may still be
--                            payable, so the dashboard must surface these.
-- Only touches rows still 'cancelling': if the paid webhook already moved the
-- status on, that newer status wins.
create function public.finish_link_cancel(
  p_invoice_id uuid, p_link_status text, p_error text default null, p_retry_in_seconds int default null)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if p_link_status is not null and p_link_status not in ('cancelled', 'expired', 'paid') then
    -- A live status here would put the invoice straight back in the cancel queue.
    raise exception 'finish_link_cancel: % is not a final link status', p_link_status;
  end if;

  update public.invoices
     set payment_link_status  = case when p_link_status is not null then p_link_status
                                     when p_retry_in_seconds is not null then 'cancelling'
                                     else 'cancel_failed' end,
         link_next_attempt_at = case when p_link_status is null and p_retry_in_seconds is not null
                                     then now() + make_interval(secs => p_retry_in_seconds) end,
         link_last_error      = p_error
   where id = p_invoice_id and payment_link_status = 'cancelling';
end $$;

revoke execute on function
  public.defer_link_creation(uuid, text, int),
  public.claim_links_to_cancel(int),
  public.finish_link_cancel(uuid, text, text, int)
from public, anon, authenticated;
grant execute on function
  public.defer_link_creation(uuid, text, int),
  public.claim_links_to_cancel(int),
  public.finish_link_cancel(uuid, text, text, int)
to service_role;
