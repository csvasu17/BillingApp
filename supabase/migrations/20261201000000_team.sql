-- ============================================================================
--  Team: owners and admins invite people by email; the invitee joins after
--  signing in with that email.
--
--  An invitation is bound to an email address. The link (/invite/<token>) is
--  only a convenience for sharing on WhatsApp or email: whoever opens it must
--  still be signed in with the invited address, which Supabase Auth has
--  proved by the one-time code. People who sign in with an invited address
--  also see the invitation on /welcome and the dashboard without the link.
--
--  Only a hash of the token is stored. The link is shown once, when the
--  invitation is created or renewed.
--
--  Membership changes go through the functions below only, so the rules
--  (admins manage staff, owners manage everyone, a business always keeps at
--  least one owner) can't be bypassed with a direct table write.
-- ============================================================================

create table public.org_invitations (
  id          uuid primary key default gen_random_uuid(),
  org_id      uuid not null references public.organizations (id) on delete cascade,
  email       text not null check (email = lower(email) and length(email) <= 254
                                   and email ~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'),
  role        public.member_role not null check (role in ('admin', 'staff')),
  token_hash  text not null unique,
  invited_by  uuid references auth.users (id) on delete set null,
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null default now() + interval '7 days',
  accepted_at timestamptz,
  accepted_by uuid references auth.users (id) on delete set null,
  revoked_at  timestamptz
);
-- One open invitation per address per business; inviting again renews it.
create unique index org_invitations_open_idx on public.org_invitations (org_id, email)
  where accepted_at is null and revoked_at is null;
create index org_invitations_email_idx on public.org_invitations (email)
  where accepted_at is null and revoked_at is null;

-- RLS on, no policies, no grants: read and written through the functions below.
alter table public.org_invitations enable row level security;
revoke all on public.org_invitations from anon, authenticated;

-- Membership rows: no more direct writes from the browser.
drop policy members_insert on public.organization_members;
drop policy members_update on public.organization_members;
drop policy members_delete on public.organization_members;
revoke insert, update, delete on public.organization_members from authenticated;

-- ---- helpers -------------------------------------------------------------------

-- The signed-in user's email, only once Supabase Auth has confirmed it.
create function private.my_email()
returns text language sql stable security definer set search_path = '' as $$
  select lower(email) from auth.users where id = auth.uid() and email_confirmed_at is not null
$$;

-- "ravi@example.com" -> "r***@example.com"
create function private.mask_email(p_email text)
returns text language sql immutable set search_path = '' as $$
  select left(split_part(p_email, '@', 1), 1) || '***@' || split_part(p_email, '@', 2)
$$;

create function private.invitation_token_hash(p_token text)
returns text language sql immutable set search_path = '' as $$
  select encode(sha256(convert_to(p_token, 'UTF8')), 'hex')
$$;

-- ---- for owners and admins ----------------------------------------------------------

-- Members (with their sign-in email) and open invitations.
create function public.list_team(p_org_id uuid)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
begin
  if not private.has_org_role(p_org_id, '{owner,admin}') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  return jsonb_build_object(
    'members', coalesce((
      select jsonb_agg(jsonb_build_object('user_id', m.user_id, 'email', u.email, 'role', m.role, 'joined_at', m.created_at)
                       order by array_position(array['owner', 'admin', 'staff'], m.role::text), lower(u.email))
        from public.organization_members m
        join auth.users u on u.id = m.user_id
       where m.org_id = p_org_id), '[]'::jsonb),
    'invitations', coalesce((
      select jsonb_agg(jsonb_build_object('id', i.id, 'email', i.email, 'role', i.role, 'created_at', i.created_at,
                                          'expires_at', i.expires_at, 'expired', i.expires_at <= now())
                       order by i.created_at desc)
        from public.org_invitations i
       where i.org_id = p_org_id and i.accepted_at is null and i.revoked_at is null), '[]'::jsonb));
end $$;

-- Owners invite admins or staff; admins invite staff. Inviting an address that
-- already has an open invitation renews it (new link, new 7 days).
-- Returns { result: invited | renewed | already_member, invitation_id, token, expires_at }.
-- The token is returned only here.
create function public.invite_member(p_org_id uuid, p_email text, p_role public.member_role)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_email   text := lower(trim(p_email));
  v_caller  public.member_role;
  v_open    public.org_invitations;
  v_renew   boolean;
  v_token   text;
  v_inv     public.org_invitations;
begin
  select role into v_caller from public.organization_members where org_id = p_org_id and user_id = auth.uid();
  if v_caller is null or v_caller = 'staff' then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if p_role is null or p_role = 'owner' then
    raise exception 'invite people as admin or staff' using errcode = '22023';
  end if;
  if v_caller = 'admin' and p_role <> 'staff' then
    raise exception 'only owners can invite admins' using errcode = '42501';
  end if;
  if v_email is null or length(v_email) > 254 or v_email !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' then
    raise exception 'invalid email address' using errcode = '22023';
  end if;

  if exists (select 1 from public.organization_members m join auth.users u on u.id = m.user_id
              where m.org_id = p_org_id and lower(u.email) = v_email) then
    return jsonb_build_object('result', 'already_member');
  end if;

  select * into v_open from public.org_invitations
   where org_id = p_org_id and email = v_email and accepted_at is null and revoked_at is null
   for update;
  v_renew := found;
  if v_renew and v_caller = 'admin' and v_open.role <> 'staff' then
    raise exception 'only owners can change an admin invitation' using errcode = '42501';
  end if;
  if not v_renew and (select count(*) from public.org_invitations
                       where org_id = p_org_id and accepted_at is null and revoked_at is null and expires_at > now()) >= 50 then
    raise exception 'too many open invitations' using errcode = '54000';
  end if;

  v_token := replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
  insert into public.org_invitations (org_id, email, role, token_hash, invited_by)
  values (p_org_id, v_email, p_role, private.invitation_token_hash(v_token), auth.uid())
  on conflict (org_id, email) where accepted_at is null and revoked_at is null
  do update set role = excluded.role, token_hash = excluded.token_hash, invited_by = excluded.invited_by,
                created_at = now(), expires_at = now() + interval '7 days'
  returning * into v_inv;

  return jsonb_build_object('result', case when v_renew then 'renewed' else 'invited' end,
                            'invitation_id', v_inv.id, 'token', v_token, 'expires_at', v_inv.expires_at);
end $$;

-- Owners cancel any open invitation; admins cancel staff invitations.
create function public.revoke_invitation(p_invitation_id uuid)
returns boolean language plpgsql security definer set search_path = '' as $$
declare
  v_inv    public.org_invitations;
  v_caller public.member_role;
begin
  select * into v_inv from public.org_invitations where id = p_invitation_id for update;
  if found then
    select role into v_caller from public.organization_members where org_id = v_inv.org_id and user_id = auth.uid();
  end if;
  if v_caller is null or v_caller = 'staff' or (v_caller = 'admin' and v_inv.role <> 'staff') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  update public.org_invitations set revoked_at = now()
   where id = p_invitation_id and accepted_at is null and revoked_at is null;
  return found;
end $$;

-- Owners only. A business always keeps at least one owner.
create function public.set_member_role(p_org_id uuid, p_user_id uuid, p_role public.member_role)
returns void language plpgsql security definer set search_path = '' as $$
declare v_old public.member_role;
begin
  if not private.has_org_role(p_org_id, '{owner}') then
    raise exception 'only owners can change roles' using errcode = '42501';
  end if;
  if p_role is null then raise exception 'role is required' using errcode = '22023'; end if;
  perform 1 from public.organizations where id = p_org_id for update;   -- serialises the owner count
  select role into v_old from public.organization_members where org_id = p_org_id and user_id = p_user_id;
  if not found then raise exception 'not a member of this business' using errcode = 'P0002'; end if;
  if v_old = 'owner' and p_role <> 'owner'
     and (select count(*) from public.organization_members where org_id = p_org_id and role = 'owner') = 1 then
    raise exception 'a business needs at least one owner' using errcode = '23514';
  end if;
  update public.organization_members set role = p_role where org_id = p_org_id and user_id = p_user_id;
end $$;

-- Owners remove anyone, admins remove staff, everyone can leave. Never the last owner.
create function public.remove_member(p_org_id uuid, p_user_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare
  v_caller public.member_role;
  v_target public.member_role;
begin
  select role into v_caller from public.organization_members where org_id = p_org_id and user_id = auth.uid();
  if v_caller is null then raise exception 'not allowed' using errcode = '42501'; end if;
  perform 1 from public.organizations where id = p_org_id for update;
  select role into v_target from public.organization_members where org_id = p_org_id and user_id = p_user_id;
  if not found then return; end if;
  if p_user_id <> auth.uid() and not (v_caller = 'owner' or (v_caller = 'admin' and v_target = 'staff')) then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if v_target = 'owner'
     and (select count(*) from public.organization_members where org_id = p_org_id and role = 'owner') = 1 then
    raise exception 'a business needs at least one owner' using errcode = '23514';
  end if;
  delete from public.organization_members where org_id = p_org_id and user_id = p_user_id;
end $$;

-- ---- for the invitee ------------------------------------------------------------------

-- Open invitations for the signed-in user's confirmed email, to businesses they aren't in yet.
create function public.my_invitations()
returns table (id uuid, org_id uuid, org_name text, role public.member_role, invited_by_email text, expires_at timestamptz)
language sql stable security definer set search_path = '' as $$
  select i.id, i.org_id, o.name, i.role, u.email::text, i.expires_at
    from public.org_invitations i
    join public.organizations o on o.id = i.org_id
    left join auth.users u on u.id = i.invited_by
   where i.email = private.my_email()
     and i.accepted_at is null and i.revoked_at is null and i.expires_at > now()
     and not exists (select 1 from public.organization_members m where m.org_id = i.org_id and m.user_id = auth.uid())
   order by i.created_at desc
$$;

-- What /invite/<token> shows. The token is the credential for seeing the
-- business name; joining also needs the matching email.
create function public.invitation_by_token(p_token text)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare
  v_inv    public.org_invitations;
  v_member boolean;
begin
  if auth.uid() is null then raise exception 'not authenticated' using errcode = '42501'; end if;
  if p_token is null or p_token !~ '^[0-9a-f]{64}$' then return jsonb_build_object('status', 'not_found'); end if;
  select * into v_inv from public.org_invitations where token_hash = private.invitation_token_hash(p_token);
  if not found then return jsonb_build_object('status', 'not_found'); end if;

  v_member := exists (select 1 from public.organization_members where org_id = v_inv.org_id and user_id = auth.uid());
  return jsonb_build_object(
    'status', case when v_inv.revoked_at is not null then 'revoked'
                   when v_inv.accepted_at is not null then 'accepted'
                   when v_inv.expires_at <= now() then 'expired'
                   else 'pending' end,
    'org_id', case when v_member then v_inv.org_id end,
    'org_name', (select name from public.organizations where id = v_inv.org_id),
    'role', v_inv.role,
    'email_hint', private.mask_email(v_inv.email),
    'for_me', v_inv.email = private.my_email(),
    'already_member', v_member);
end $$;

-- Join by invitation id (from my_invitations) or by the link's token.
-- Returns { result: joined | wrong_email | expired | revoked | not_found, org_id?, email_hint? }.
create function public.accept_invitation(p_invitation_id uuid default null, p_token text default null)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_inv public.org_invitations;
  v_me  text := private.my_email();
begin
  if auth.uid() is null then raise exception 'not authenticated' using errcode = '42501'; end if;
  if p_token is not null then
    if p_token !~ '^[0-9a-f]{64}$' then return jsonb_build_object('result', 'not_found'); end if;
    select * into v_inv from public.org_invitations where token_hash = private.invitation_token_hash(p_token) for update;
  else
    select * into v_inv from public.org_invitations where id = p_invitation_id for update;
  end if;
  if not found then return jsonb_build_object('result', 'not_found'); end if;

  if v_me is null or v_inv.email <> v_me then
    -- By id, someone else's invitation simply doesn't exist for this user.
    if p_token is null then return jsonb_build_object('result', 'not_found'); end if;
    return jsonb_build_object('result', 'wrong_email', 'email_hint', private.mask_email(v_inv.email));
  end if;
  if v_inv.accepted_at is not null then
    return case when v_inv.accepted_by = auth.uid()
                then jsonb_build_object('result', 'joined', 'org_id', v_inv.org_id)
                else jsonb_build_object('result', 'not_found') end;
  end if;
  if v_inv.revoked_at is not null then return jsonb_build_object('result', 'revoked'); end if;
  if v_inv.expires_at <= now() then return jsonb_build_object('result', 'expired'); end if;

  -- Already a member (say, the owner invited their own other address): keep the existing role.
  insert into public.organization_members (org_id, user_id, role) values (v_inv.org_id, auth.uid(), v_inv.role)
  on conflict (org_id, user_id) do nothing;
  update public.org_invitations set accepted_at = now(), accepted_by = auth.uid() where id = v_inv.id;
  return jsonb_build_object('result', 'joined', 'org_id', v_inv.org_id);
end $$;

-- ---- grants ---------------------------------------------------------------------------
revoke execute on function private.my_email(), private.mask_email(text), private.invitation_token_hash(text) from public;

revoke execute on function
  public.list_team(uuid),
  public.invite_member(uuid, text, public.member_role),
  public.revoke_invitation(uuid),
  public.set_member_role(uuid, uuid, public.member_role),
  public.remove_member(uuid, uuid),
  public.my_invitations(),
  public.invitation_by_token(text),
  public.accept_invitation(uuid, text)
from public, anon;
grant execute on function
  public.list_team(uuid),
  public.invite_member(uuid, text, public.member_role),
  public.revoke_invitation(uuid),
  public.set_member_role(uuid, uuid, public.member_role),
  public.remove_member(uuid, uuid),
  public.my_invitations(),
  public.invitation_by_token(text),
  public.accept_invitation(uuid, text)
to authenticated;
