-- Lets POST/GET /api/cron/send-reminders queue today's reminders. It calls the
-- same function as the pg_cron job 'billing-enqueue-reminders', so the rules
-- for which invoice gets which reminder live in one place. Running both is
-- harmless: each reminder has a unique dedupe key ('inv:<id>:rem:<offset>').
-- Same rules as before. Now also skips reminders already queued, so the
-- returned count is the number of new reminders, not candidates. The unique
-- dedupe key still guards against two runs at the same moment.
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
  loop
    perform private.enqueue_invoice_message(r.id, 'reminder', 'payment_reminder', 'inv:' || r.id || ':rem:' || r.d);
    v_n := v_n + 1;
  end loop;
  return v_n;
end $$;

create function public.run_due_reminders()
returns int language sql security definer set search_path = '' as $$
  select private.enqueue_due_reminders()
$$;

revoke execute on function public.run_due_reminders() from public, anon, authenticated;
grant execute on function public.run_due_reminders() to service_role;
