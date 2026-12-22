import 'server-only';
import { appUrl } from '@/lib/env';
import { AppError } from '@/lib/errors';
import { isUuid, type Role, type Session } from '@/lib/membership';
import type { ActionResult } from '@/lib/settings';

// Team: who can use a business, and invitations for new people. Everything
// goes through the team migration's functions with the user's own session,
// so the database decides who may do what (admins manage staff, owners manage
// everyone, a business always keeps an owner). This file turns their answers
// into messages.

export interface TeamMember {
  userId: string;
  email: string;
  role: Role;
  joinedAt: string;
  isMe: boolean;
}

export interface TeamInvitation {
  id: string;
  email: string;
  role: Role;
  createdAt: string;
  expiresAt: string;
  expired: boolean;
}

export interface TeamView {
  members: TeamMember[];
  invitations: TeamInvitation[];
}

export interface InviteResult extends ActionResult {
  /** The join link, shown once: only a hash of its token is stored. */
  link?: string;
  email?: string;
}

export interface MyInvitation {
  id: string;
  orgId: string;
  orgName: string;
  role: Role;
  invitedBy: string | null;
  expiresAt: string;
}

export type InvitationPreview =
  | { status: 'not_found' }
  | {
      status: 'pending' | 'expired' | 'accepted' | 'revoked';
      orgId: string | null; // only once the user is a member
      orgName: string;
      role: Role;
      emailHint: string;
      forMe: boolean;
      alreadyMember: boolean;
    };

export type AcceptResult =
  | { joined: true; orgId: string }
  | { joined: false; reason: 'wrong_email' | 'expired' | 'revoked' | 'not_found'; message: string };

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const TOKEN = /^[0-9a-f]{64}$/;
export const INVITE_ROLES = ['staff', 'admin'] as const;

// ---- owners and admins -------------------------------------------------------------

/** Null when the user may not manage this business's team (staff, or not a member). */
export async function loadTeam(session: Session, orgId: string): Promise<TeamView | null> {
  const { data, error } = await session.supabase.rpc('list_team', { p_org_id: orgId });
  if (error) {
    if (error.code === '42501') return null;
    throw new Error(`list_team failed: ${error.message}`);
  }
  const raw = data as {
    members: { user_id: string; email: string | null; role: Role; joined_at: string }[];
    invitations: { id: string; email: string; role: Role; created_at: string; expires_at: string; expired: boolean }[];
  };
  return {
    members: raw.members.map((m) => ({ userId: m.user_id, email: m.email ?? '(no email)', role: m.role, joinedAt: m.joined_at, isMe: m.user_id === session.userId })),
    invitations: raw.invitations.map((i) => ({ id: i.id, email: i.email, role: i.role, createdAt: i.created_at, expiresAt: i.expires_at, expired: i.expired })),
  };
}

export async function inviteMember(session: Session, form: FormData): Promise<InviteResult> {
  const orgId = requireOrgId(form);
  const email = text(form, 'email').toLowerCase();
  const role = text(form, 'role') || 'staff';
  if (!EMAIL.test(email) || email.length > 254) return { ok: false, message: 'Please fix the highlighted fields.', fieldErrors: { email: 'Enter a valid email address.' } };
  if (!(INVITE_ROLES as readonly string[]).includes(role)) return { ok: false, message: 'Please fix the highlighted fields.', fieldErrors: { role: 'Pick staff or admin.' } };

  const { data, error } = await session.supabase.rpc('invite_member', { p_org_id: orgId, p_email: email, p_role: role });
  if (error) {
    if (error.code === '42501') {
      const message = /owners/.test(error.message) ? 'Only owners can invite admins or change an admin’s invitation.' : 'You can’t invite people to this business.';
      return { ok: false, message };
    }
    if (error.code === '54000') return { ok: false, message: 'There are 50 open invitations already. Cancel some first.' };
    if (error.code === '22023') return { ok: false, message: 'Please fix the highlighted fields.', fieldErrors: { email: 'Enter a valid email address.' } };
    throw new Error(`invite_member failed: ${error.message}`);
  }
  const res = data as { result: 'invited' | 'renewed' | 'already_member'; token?: string };
  if (res.result === 'already_member') return { ok: false, message: `${email} is already in this business.` };
  const link = `${appUrl()}/invite/${res.token}`;
  const what = res.result === 'renewed' ? 'Invitation sent again with a new link (the old one no longer works).' : 'Invitation created.';
  return {
    ok: true,
    message: `${what} Send ${email} this link. They sign in with that email to join. It works for 7 days.`,
    link,
    email,
  };
}

export async function revokeInvitation(session: Session, form: FormData): Promise<ActionResult> {
  const id = text(form, 'invitationId');
  if (!isUuid(id)) throw new AppError(400, 'Missing invitation id.');
  const { data, error } = await session.supabase.rpc('revoke_invitation', { p_invitation_id: id });
  if (error) {
    if (error.code === '42501') return { ok: false, message: 'You can’t cancel this invitation.' };
    throw new Error(`revoke_invitation failed: ${error.message}`);
  }
  return data ? { ok: true, message: 'Invitation cancelled. Its link no longer works.' } : { ok: true, message: 'That invitation was already used or cancelled.' };
}

export async function changeRole(session: Session, form: FormData): Promise<ActionResult> {
  const orgId = requireOrgId(form);
  const userId = text(form, 'userId');
  const role = text(form, 'role');
  if (!isUuid(userId)) throw new AppError(400, 'Missing member id.');
  if (!['owner', 'admin', 'staff'].includes(role)) return { ok: false, message: 'Pick owner, admin or staff.' };
  const { error } = await session.supabase.rpc('set_member_role', { p_org_id: orgId, p_user_id: userId, p_role: role });
  if (error) return teamError(error, 'set_member_role');
  return { ok: true, message: `Role changed to ${role}.` };
}

/** Removes a member, or with the user's own id, leaves the business. */
export async function removeMember(session: Session, form: FormData): Promise<ActionResult & { left?: boolean }> {
  const orgId = requireOrgId(form);
  const userId = text(form, 'userId');
  if (!isUuid(userId)) throw new AppError(400, 'Missing member id.');
  const { error } = await session.supabase.rpc('remove_member', { p_org_id: orgId, p_user_id: userId });
  if (error) return teamError(error, 'remove_member');
  const left = userId === session.userId;
  return { ok: true, message: left ? 'You left the business.' : 'Removed. They can no longer open this business.', left };
}

// ---- the person invited ---------------------------------------------------------------

/** Open invitations for the signed-in user's email. */
export async function myInvitations(session: Session): Promise<MyInvitation[]> {
  const { data, error } = await session.supabase.rpc('my_invitations');
  if (error) throw new Error(`my_invitations failed: ${error.message}`);
  return ((data ?? []) as { id: string; org_id: string; org_name: string; role: Role; invited_by_email: string | null; expires_at: string }[]).map((i) => ({
    id: i.id,
    orgId: i.org_id,
    orgName: i.org_name,
    role: i.role,
    invitedBy: i.invited_by_email,
    expiresAt: i.expires_at,
  }));
}

export async function previewInvitation(session: Session, token: string): Promise<InvitationPreview> {
  if (!TOKEN.test(token)) return { status: 'not_found' };
  const { data, error } = await session.supabase.rpc('invitation_by_token', { p_token: token });
  if (error) throw new Error(`invitation_by_token failed: ${error.message}`);
  const r = data as { status: string; org_id: string | null; org_name: string; role: Role; email_hint: string; for_me: boolean; already_member: boolean };
  if (r.status === 'not_found') return { status: 'not_found' };
  return {
    status: r.status as 'pending' | 'expired' | 'accepted' | 'revoked',
    orgId: r.org_id,
    orgName: r.org_name,
    role: r.role,
    emailHint: r.email_hint,
    forMe: r.for_me,
    alreadyMember: r.already_member,
  };
}

/** Join by the link's token or by invitation id (the list on /welcome and the dashboard). */
export async function acceptInvitation(session: Session, by: { token: string } | { invitationId: string }): Promise<AcceptResult> {
  const args = 'token' in by ? { p_token: TOKEN.test(by.token) ? by.token : '' } : { p_invitation_id: isUuid(by.invitationId) ? by.invitationId : null };
  if (('p_token' in args && !args.p_token) || ('p_invitation_id' in args && !args.p_invitation_id)) {
    return { joined: false, reason: 'not_found', message: ACCEPT_MESSAGES.not_found('') };
  }
  const { data, error } = await session.supabase.rpc('accept_invitation', args);
  if (error) {
    if (error.code === '42501') throw new AppError(401, 'Your session has expired. Please sign in again.');
    throw new Error(`accept_invitation failed: ${error.message}`);
  }
  const r = data as { result: string; org_id?: string; email_hint?: string };
  if (r.result === 'joined' && r.org_id) return { joined: true, orgId: r.org_id };
  const reason = (['wrong_email', 'expired', 'revoked'].includes(r.result) ? r.result : 'not_found') as 'wrong_email' | 'expired' | 'revoked' | 'not_found';
  return { joined: false, reason, message: ACCEPT_MESSAGES[reason](r.email_hint ?? '') };
}

const ACCEPT_MESSAGES: Record<'wrong_email' | 'expired' | 'revoked' | 'not_found', (hint: string) => string> = {
  wrong_email: (hint: string) => `This invitation is for ${hint || 'a different email'}. Sign in with that email to join.`,
  expired: () => 'This invitation has expired. Ask whoever invited you to send a new one.',
  revoked: () => 'This invitation was cancelled. Ask whoever invited you if you should still join.',
  not_found: () => 'This invitation link isn’t valid. Check you copied the whole link, or ask for a new one.',
};

// ---- helpers ------------------------------------------------------------------------------

function teamError(error: { code?: string; message: string }, fn: string): ActionResult {
  if (error.code === '23514') return { ok: false, message: 'A business needs at least one owner. Make someone else an owner first.' };
  if (error.code === '42501') return { ok: false, message: /owners/.test(error.message) ? 'Only owners can change roles.' : 'You can’t change this person’s access.' };
  if (error.code === 'P0002') return { ok: false, message: 'That person is no longer in this business.' };
  throw new Error(`${fn} failed: ${error.message}`);
}

function requireOrgId(form: FormData): string {
  const orgId = text(form, 'orgId');
  if (!isUuid(orgId)) throw new AppError(400, 'Missing business id.');
  return orgId;
}

function text(form: FormData, key: string): string {
  const v = form.get(key);
  return typeof v === 'string' ? v.trim() : '';
}
