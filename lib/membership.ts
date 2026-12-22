import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { AppError } from '@/lib/errors';
import { maybeRow } from '@/lib/invoices';

export type Role = 'owner' | 'admin' | 'staff';

/** The signed-in user's Supabase client (RLS applies) and their id. */
export interface Session {
  supabase: SupabaseClient;
  userId: string;
}

export interface CurrentOrg<T> {
  orgs: { id: string; name: string; role: Role }[];
  org: T;
  role: Role;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (s: string) => UUID.test(s);

/**
 * The businesses the user belongs to, and the one to show: `orgId` if they
 * are a member, else the first (by name) they administer, else the first.
 * Null when they belong to none. Both reads go through RLS.
 */
export async function loadCurrentOrg<T extends { id: string; name: string }>(
  session: Session,
  columns: string,
  orgId?: string,
): Promise<CurrentOrg<T> | null> {
  const { data: members, error } = await session.supabase
    .from('organization_members')
    .select('org_id, role')
    .eq('user_id', session.userId);
  if (error) throw new Error(`Loading memberships failed: ${error.message}`);
  const roles = new Map((members ?? []).map((m) => [m.org_id as string, m.role as Role]));
  if (roles.size === 0) return null;

  const { data: rows, error: orgError } = await session.supabase.from('organizations').select(columns).in('id', [...roles.keys()]);
  if (orgError) throw new Error(`Loading organisations failed: ${orgError.message}`);
  const list = ((rows ?? []) as unknown as T[]).filter((o) => roles.has(o.id)).sort((a, b) => a.name.localeCompare(b.name));
  if (list.length === 0) return null;

  const isAdmin = (id: string) => roles.get(id) === 'owner' || roles.get(id) === 'admin';
  const org = list.find((o) => o.id === orgId) ?? list.find((o) => isAdmin(o.id)) ?? list[0]!;
  return { orgs: list.map((o) => ({ id: o.id, name: o.name, role: roles.get(o.id)! })), org, role: roles.get(org.id)! };
}

/** The user's role in a business, read through RLS. Throws 403 unless it is one of `allowed`. */
export async function requireRole(session: Session, orgId: string, allowed: Role[], message = 'You don’t have access to this business.'): Promise<Role> {
  if (!isUuid(orgId)) throw new AppError(400, 'Missing business id.');
  const member = await maybeRow<{ role: Role }>(
    session.supabase.from('organization_members').select('role').eq('org_id', orgId).eq('user_id', session.userId).maybeSingle(),
    'membership',
  );
  if (!member || !allowed.includes(member.role)) throw new AppError(403, message);
  return member.role;
}
