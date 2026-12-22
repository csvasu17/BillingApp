'use client';

import { useFormState, useFormStatus } from 'react-dom';
import { joinAction, type JoinState } from './actions';

/** A "Join" button for one invitation, by link token or by invitation id. */
export function JoinForm({ token, invitationId, label, className }: { token?: string; invitationId?: string; label: string; className?: string }) {
  const [state, action] = useFormState<JoinState, FormData>(joinAction, {});
  return (
    <form action={action} className="space-y-2">
      {token && <input type="hidden" name="token" value={token} />}
      {invitationId && <input type="hidden" name="invitationId" value={invitationId} />}
      <Submit label={label} className={className} />
      {state.error && (
        <p role="alert" className="text-sm text-warn">
          {state.error}
        </p>
      )}
    </form>
  );
}

function Submit({ label, className }: { label: string; className?: string }) {
  const { pending } = useFormStatus();
  return (
    <button type="submit" disabled={pending} className={className ?? 'w-full rounded-lg bg-accent px-4 py-3 font-semibold text-on-accent disabled:opacity-60'}>
      {pending ? 'Joining…' : label}
    </button>
  );
}
