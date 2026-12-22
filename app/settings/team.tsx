'use client';

import { useFormState, useFormStatus } from 'react-dom';
import type { Role } from '@/lib/membership';
import type { ActionResult } from '@/lib/settings';
import type { InviteResult, TeamView } from '@/lib/team';
import { inviteMemberAction, teamChangeAction } from './actions';
import { useConfirm, type ConfirmOptions } from '../confirm-dialog';
import { Actions, CopyBox, Field } from './forms';

const ROLE_LABEL: Record<Role, string> = { owner: 'Owner', admin: 'Admin', staff: 'Staff' };

/**
 * Owners and admins: members, invitations, and an invite form.
 * One form state for the list's buttons, so a message survives the row it
 * came from disappearing (removed member, cancelled invitation).
 */
export function TeamSection({ orgId, orgName, role, team }: { orgId: string; orgName: string; role: Role; team: TeamView }) {
  const [inviteState, inviteAction] = useFormState<InviteResult | null, FormData>(inviteMemberAction, null);
  const [changeState, changeAction] = useFormState<ActionResult | null, FormData>(teamChangeAction, null);
  const isOwner = role === 'owner';
  const ownerCount = team.members.filter((m) => m.role === 'owner').length;
  const e = inviteState?.fieldErrors ?? {};

  return (
    <section className="set-section" aria-labelledby="team-title">
      <h2 id="team-title">Team</h2>
      <p className="set-hint">
        <b>Staff</b> import customers and send reminders. <b>Admins</b> can also change these settings and invite staff. <b>Owners</b> can do
        everything, including making admins.
      </p>

      {changeState && (
        <p className={changeState.ok ? 'set-status set-status--ok set-team-status' : 'set-status set-status--err set-team-status'} role={changeState.ok ? 'status' : 'alert'}>
          {changeState.message}
        </p>
      )}

      <ul className="set-team" aria-label="Members">
        {team.members.map((m) => {
          const canRemove = !m.isMe && (isOwner || (role === 'admin' && m.role === 'staff'));
          // A business always keeps an owner (the database enforces it too), so the
          // last owner gets neither a role change nor Leave, just the reason.
          const lastOwner = m.role === 'owner' && ownerCount === 1;
          return (
            <li key={m.userId}>
              <div className="set-team-who">
                <span className="set-team-email">{m.email}</span>
                {m.isMe && <span className="set-hint"> (you)</span>}
                {(!isOwner || lastOwner) && <span className="set-team-role">{ROLE_LABEL[m.role]}</span>}
                {lastOwner && m.isMe && (
                  <span className="set-hint set-team-note">You’re the only owner. Make someone else an owner before you leave or change your role.</span>
                )}
              </div>
              <div className="set-team-actions">
                {isOwner && !lastOwner && (
                  <form action={changeAction} className="set-team-inline">
                    <input type="hidden" name="op" value="role" />
                    <input type="hidden" name="orgId" value={orgId} />
                    <input type="hidden" name="userId" value={m.userId} />
                    <label className="sr-only" htmlFor={`role-${m.userId}`}>
                      Role for {m.email}
                    </label>
                    <select id={`role-${m.userId}`} name="role" defaultValue={m.role} key={m.role}>
                      <option value="owner">Owner</option>
                      <option value="admin">Admin</option>
                      <option value="staff">Staff</option>
                    </select>
                    <SmallSubmit label="Change role" pending="Saving…" ariaLabel={`Change role for ${m.email}`} />
                  </form>
                )}
                {(canRemove || (m.isMe && !lastOwner)) && (
                  <form action={changeAction}>
                    <input type="hidden" name="op" value="remove" />
                    <input type="hidden" name="orgId" value={orgId} />
                    <input type="hidden" name="userId" value={m.userId} />
                    <SmallSubmit
                      label={m.isMe ? 'Leave' : 'Remove'}
                      pending={m.isMe ? 'Leaving…' : 'Removing…'}
                      ariaLabel={m.isMe ? `Leave ${orgName}` : `Remove ${m.email}`}
                      confirm={
                        m.isMe
                          ? { title: `Leave ${orgName}?`, body: 'You’ll lose access straight away and need a new invitation to come back.', confirmLabel: 'Leave', danger: true }
                          : { title: `Remove ${m.email}?`, body: `They’ll lose access to ${orgName} straight away. You can invite them again later.`, confirmLabel: 'Remove', danger: true }
                      }
                    />
                  </form>
                )}
              </div>
            </li>
          );
        })}
      </ul>

      <h3>Invite someone</h3>
      <p className="set-hint">You get a link to send them on WhatsApp or email. They sign in with the email you enter here, then join.</p>
      <form action={inviteAction} noValidate key={inviteState?.link ?? 'invite'}>
        <input type="hidden" name="orgId" value={orgId} />
        <div className="set-row set-fields">
          <Field name="email" label="Their email" type="email" autoComplete="off" inputMode="email" error={e.email} />
          <div className="set-field">
            <label htmlFor="invite-role">Role</label>
            <select id="invite-role" name="role" defaultValue="staff" aria-invalid={e.role ? true : undefined}>
              <option value="staff">Staff</option>
              {isOwner && <option value="admin">Admin</option>}
            </select>
            {e.role && <p className="set-error">{e.role}</p>}
          </div>
        </div>
        <Actions state={inviteState?.link ? null : inviteState} label="Create invitation" pendingLabel="Creating…" />
      </form>
      {inviteState?.ok && inviteState.link && <InviteLink result={inviteState} orgName={orgName} />}

      {team.invitations.length > 0 && (
        <>
          <h3>Waiting to join</h3>
          <ul className="set-team" aria-label="Open invitations">
            {team.invitations.map((inv) => {
              const mine = isOwner || inv.role === 'staff';
              return (
                <li key={inv.id}>
                  <div className="set-team-who">
                    <span className="set-team-email">{inv.email}</span>
                    <span className="set-team-role">{ROLE_LABEL[inv.role]}</span>
                    <span className={inv.expired ? 'set-error' : 'set-hint'}>
                      {inv.expired ? 'Link expired' : `Link works until ${new Date(inv.expiresAt).toLocaleDateString('en-IN', { day: 'numeric', month: 'short' })}`}
                    </span>
                  </div>
                  {mine && (
                    <div className="set-team-actions">
                      <form action={inviteAction}>
                        <input type="hidden" name="orgId" value={orgId} />
                        <input type="hidden" name="email" value={inv.email} />
                        <input type="hidden" name="role" value={inv.role} />
                        <SmallSubmit label="New link" pending="Making…" ariaLabel={`New invitation link for ${inv.email}`} />
                      </form>
                      <form action={changeAction}>
                        <input type="hidden" name="op" value="revoke" />
                        <input type="hidden" name="invitationId" value={inv.id} />
                        <SmallSubmit
                          label="Cancel invite"
                          pending="Cancelling…"
                          ariaLabel={`Cancel the invitation for ${inv.email}`}
                          confirm={{ title: `Cancel the invitation for ${inv.email}?`, body: 'The link you sent stops working. You can invite them again later.', confirmLabel: 'Cancel invitation', danger: true }}
                        />
                      </form>
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        </>
      )}
    </section>
  );
}

/** Staff: no team management, but they can leave. */
export function LeaveSection({ orgId, orgName, userId }: { orgId: string; orgName: string; userId: string }) {
  const [state, action] = useFormState<ActionResult | null, FormData>(teamChangeAction, null);
  return (
    <section className="set-section" aria-labelledby="team-title">
      <h2 id="team-title">Team</h2>
      <p className="set-hint">Owners and admins invite people and change roles.</p>
      <form action={action} className="set-actions">
        <input type="hidden" name="op" value="remove" />
        <input type="hidden" name="orgId" value={orgId} />
        <input type="hidden" name="userId" value={userId} />
        <SmallSubmit
          label={`Leave ${orgName}`}
          pending="Leaving…"
          confirm={{ title: `Leave ${orgName}?`, body: 'You’ll lose access straight away and need a new invitation to come back.', confirmLabel: 'Leave', danger: true }}
        />
        {state && !state.ok && (
          <p className="set-status set-status--err" role="alert">
            {state.message}
          </p>
        )}
      </form>
    </section>
  );
}

function InviteLink({ result, orgName }: { result: InviteResult; orgName: string }) {
  const share = `You're invited to help run ${orgName} on our billing app. Sign in with ${result.email} using this link: ${result.link}`;
  return (
    <div className="set-invite-result" role="status">
      <p className="set-status set-status--ok">{result.message}</p>
      <CopyBox value={result.link!} />
      <a className="set-button set-button--secondary" href={`https://wa.me/?text=${encodeURIComponent(share)}`} target="_blank" rel="noopener noreferrer">
        Share on WhatsApp
      </a>
    </div>
  );
}

/** A form's submit button; with `confirm`, it asks first in an in-app dialog and submits on "yes". */
function SmallSubmit({ label, pending, ariaLabel, confirm }: { label: string; pending: string; ariaLabel?: string; confirm?: ConfirmOptions }) {
  const status = useFormStatus();
  const [ask, dialog] = useConfirm();
  return (
    <>
      {dialog}
      <button
        type="submit"
        className="set-button set-button--secondary"
        disabled={status.pending}
        aria-label={ariaLabel && !status.pending ? ariaLabel : undefined}
        onClick={async (ev) => {
          if (!confirm) return;
          ev.preventDefault();
          const button = ev.currentTarget;
          if (await ask(confirm)) button.form?.requestSubmit(button);
        }}
      >
        {status.pending ? pending : label}
      </button>
    </>
  );
}
