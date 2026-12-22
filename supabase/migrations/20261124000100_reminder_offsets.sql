-- Default reminder schedule: 3 days before the due date, on the due date, then
-- 3 and 7 days overdue (was 2 days before). Each business can still set its
-- own days in organizations.reminder_offsets.
alter table public.organizations alter column reminder_offsets set default '{-3,0,3,7}';

-- Move businesses still on the old default. Ones that chose their own days keep them.
update public.organizations set reminder_offsets = '{-3,0,3,7}' where reminder_offsets = '{-2,0,3,7}';
