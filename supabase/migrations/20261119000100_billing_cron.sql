-- ============================================================================
--  Schedules. pg_cron is the clock. Pure-DB work runs in SQL. Work that calls
--  Razorpay or Meta is handed to the Next.js dispatcher through pg_net.
--
--  One-time setup per environment (do NOT commit these values):
--    select vault.create_secret('https://app.yourdomain.in', 'app_url');
--    select vault.create_secret('<64+ random chars>',        'cron_secret');
--  Set the same cron_secret as CRON_SECRET in the Next.js env.
--
--  pg_cron times are UTC. IST = UTC+05:30.
-- ============================================================================
create extension if not exists pg_cron;
create extension if not exists pg_net;

-- Calls the dispatcher only when there's work, so idle minutes cost no
-- serverless invocations.
create or replace function private.kick_dispatcher()
returns void language plpgsql security definer set search_path = '' as $$
begin
  if exists (select 1 from public.message_logs where status = 'queued' and next_attempt_at <= now())
  or exists (select 1 from public.invoices
              where status = 'issued' and razorpay_payment_link_id is null and link_next_attempt_at <= now()
                and link_attempts < 10)   -- same cap as claim_invoices_needing_links
  or exists (select 1 from public.invoices
              where status in ('paid', 'void') and razorpay_payment_link_id is not null
                and (payment_link_status in ('created', 'partially_paid')
                     or (payment_link_status = 'cancelling' and link_next_attempt_at < now())))
  then
    perform net.http_post(
      url     := (select decrypted_secret from vault.decrypted_secrets where name = 'app_url') || '/api/jobs/dispatch',
      headers := jsonb_build_object(
                   'Content-Type',  'application/json',
                   'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'cron_secret')),
      body    := '{}'::jsonb,
      timeout_milliseconds := 30000);
  end if;
end $$;
revoke execute on function private.kick_dispatcher() from public;

-- Hourly at :05. Idempotent: unique (subscription_id, period_start).
select cron.schedule('billing-generate-invoices', '5 * * * *',  $$select private.generate_due_invoices()$$);
-- 10:00 IST. Nobody wants a fee reminder at 6 am.
select cron.schedule('billing-enqueue-reminders', '30 4 * * *', $$select private.enqueue_due_reminders()$$);
-- Every minute. Drains the outbox, creates and cancels payment links.
select cron.schedule('billing-dispatch',          '* * * * *',  $$select private.kick_dispatcher()$$);
-- 02:45 IST.
select cron.schedule('billing-housekeeping',      '15 21 * * *', $$select private.housekeeping()$$);
