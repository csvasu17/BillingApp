'use client';

import { useFormState, useFormStatus } from 'react-dom';
import { createBusinessAction, type WelcomeState } from './actions';

export function WelcomeForm() {
  const [state, action] = useFormState<WelcomeState, FormData>(createBusinessAction, {});
  const fieldClass = 'mt-1 w-full rounded-lg border border-line bg-page px-3 py-2.5 focus:outline-none focus:ring-2 focus:ring-accent';
  return (
    <form action={action} className="space-y-4" noValidate>
      <div>
        <label htmlFor="name" className="block text-sm font-semibold">
          Business name
        </label>
        <input
          id="name"
          name="name"
          required
          maxLength={200}
          autoComplete="organization"
          placeholder="e.g. Bright Tuition Classes"
          aria-invalid={state.field === 'name' ? true : undefined}
          className={fieldClass}
        />
        <p className="mt-1 text-xs text-muted">Customers see this on invoices and WhatsApp messages.</p>
      </div>
      <div>
        <label htmlFor="business_type" className="block text-sm font-semibold">
          Type of business
        </label>
        <select id="business_type" name="business_type" defaultValue="" className={fieldClass}>
          <option value="">Choose…</option>
          <option value="coaching">Coaching / tuition</option>
          <option value="gym">Gym / fitness</option>
          <option value="b2b">B2B services</option>
          <option value="other">Other</option>
        </select>
      </div>
      {state.error && (
        <p role="alert" className="text-sm text-warn">
          {state.error}
        </p>
      )}
      <Submit />
    </form>
  );
}

function Submit() {
  const { pending } = useFormStatus();
  return (
    <button type="submit" disabled={pending} className="w-full rounded-lg bg-accent px-4 py-3 font-semibold text-on-accent disabled:opacity-60">
      {pending ? 'Creating…' : 'Create business'}
    </button>
  );
}
