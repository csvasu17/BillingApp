'use client';

import { useEffect, useRef, useState } from 'react';
import { useFormState, useFormStatus } from 'react-dom';
import type { LoginState } from '@/lib/auth';
import { loginAction } from './actions';

export function LoginForm({ next, notice }: { next: string; notice?: string }) {
  const [state, action] = useFormState<LoginState, FormData>(loginAction, { step: 'email', email: '', next });
  // "Use a different email" goes back to step 1 without a server round trip.
  const [editing, setEditing] = useState(false);
  const step = editing ? 'email' : state.step;
  const codeInput = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setEditing(false);
    if (state.step === 'code') codeInput.current?.focus();
  }, [state]);

  return (
    <form action={action} className="space-y-4" noValidate>
      <input type="hidden" name="next" value={state.next} />
      <input type="hidden" name="step" value={step} />

      {notice && !state.error && !state.message && (
        <p role="alert" className="rounded-lg bg-warn-soft px-3 py-2 text-sm text-warn">
          {notice}
        </p>
      )}

      {step === 'email' ? (
        <div>
          <label htmlFor="email" className="block text-sm font-semibold">
            Work email
          </label>
          <input
            id="email"
            name="email"
            type="email"
            autoComplete="email"
            inputMode="email"
            required
            defaultValue={state.email}
            aria-invalid={state.error ? true : undefined}
            aria-describedby={state.error ? 'login-error' : undefined}
            className="mt-1 w-full rounded-lg border border-line bg-page px-3 py-2.5 focus:outline-none focus:ring-2 focus:ring-accent"
          />
        </div>
      ) : (
        <>
          <input type="hidden" name="email" value={state.email} />
          {state.message && (
            <p role="status" className="text-sm text-muted">
              {state.message}
            </p>
          )}
          <div>
            <label htmlFor="code" className="block text-sm font-semibold">
              Code from the email
            </label>
            <input
              ref={codeInput}
              id="code"
              name="code"
              inputMode="numeric"
              autoComplete="one-time-code"
              pattern="[0-9]*"
              maxLength={10}
              required
              aria-invalid={state.error ? true : undefined}
              aria-describedby={state.error ? 'login-error' : undefined}
              className="mt-1 w-full rounded-lg border border-line bg-page px-3 py-2.5 text-lg tracking-[0.3em] tabular-nums focus:outline-none focus:ring-2 focus:ring-accent"
            />
          </div>
        </>
      )}

      {state.error && (
        <p id="login-error" role="alert" className="text-sm text-warn">
          {state.error}
        </p>
      )}

      <Submit label={step === 'email' ? 'Email me a sign-in code' : 'Sign in'} />

      {step === 'code' && (
        <div className="flex flex-wrap justify-between gap-2 text-sm">
          <button type="button" onClick={() => setEditing(true)} className="font-medium text-accent underline">
            Use a different email
          </button>
          <ResendButton />
        </div>
      )}
    </form>
  );
}

function Submit({ label }: { label: string }) {
  const { pending } = useFormStatus();
  return (
    <button
      type="submit"
      disabled={pending}
      className="w-full rounded-lg bg-accent px-4 py-3 font-semibold text-on-accent disabled:cursor-progress disabled:opacity-60"
    >
      {pending ? 'Please wait…' : label}
    </button>
  );
}

/** Sends step 1 again with the same email. */
function ResendButton() {
  const { pending } = useFormStatus();
  return (
    <button
      type="submit"
      name="resend"
      value="1"
      disabled={pending}
      formNoValidate
      className="font-medium text-accent underline disabled:opacity-60"
    >
      Send a new code
    </button>
  );
}
