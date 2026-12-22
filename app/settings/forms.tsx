'use client';

import { useState, type ReactNode } from 'react';
import { useFormState, useFormStatus } from 'react-dom';
import type { ActionResult, SettingsView } from '@/lib/settings';
import { connectRazorpayAction, connectWhatsAppAction, saveProfileAction, switchToSharedNumberAction } from './actions';

// ---- business details ------------------------------------------------------------

export function ProfileForm({ org, canEdit }: { org: SettingsView['org']; canEdit: boolean }) {
  const [state, action] = useFormState(saveProfileAction, null);
  const e = state?.fieldErrors ?? {};
  return (
    <form action={action} className="set-section" aria-labelledby="profile-title" noValidate>
      <h2 id="profile-title">Business details</h2>
      <p className="set-hint">These appear on every invoice and in WhatsApp messages.</p>
      <input type="hidden" name="orgId" value={org.id} />
      {/* Re-mounted after a save so the fields show the saved, normalised values. */}
      <fieldset key={JSON.stringify(org)} disabled={!canEdit} className="set-fields">
        <Field name="name" label="Business name" error={e.name} defaultValue={org.name} required maxLength={200} />
        <Field name="legal_name" label="Legal name" hint="If different, e.g. the LLP or company name." error={e.legal_name} defaultValue={org.legal_name ?? ''} maxLength={200} />
        <div className="set-field">
          <label htmlFor="business_type">Type of business</label>
          <select id="business_type" name="business_type" defaultValue={org.business_type ?? ''} aria-invalid={e.business_type ? true : undefined}>
            <option value="">Not set</option>
            <option value="coaching">Coaching / tuition</option>
            <option value="gym">Gym / fitness</option>
            <option value="b2b">B2B services</option>
            <option value="other">Other</option>
          </select>
          {e.business_type && <p className="set-error">{e.business_type}</p>}
        </div>
        <div className="set-row">
          <Field name="gstin" label="GSTIN" hint="Leave blank if not GST-registered: invoices then carry no GST." error={e.gstin} defaultValue={org.gstin ?? ''} maxLength={20} autoCapitalize="characters" spellCheck={false} />
          <Field name="state_code" label="State code" hint="2 digits, e.g. 27. Filled from the GSTIN if blank." error={e.state_code} defaultValue={org.state_code ?? ''} inputMode="numeric" maxLength={2} />
        </div>
        <TextArea name="address" label="Address" error={e.address} defaultValue={org.address ?? ''} />
        <div className="set-row">
          <Field name="invoice_prefix" label="Invoice prefix" hint="Up to 4 letters or digits. Applies to invoices issued from now on." error={e.invoice_prefix} defaultValue={org.invoice_prefix} maxLength={4} autoCapitalize="characters" />
          <Field name="default_due_days" label="Days to pay" hint="Due date = issue date + this many days." error={e.default_due_days} defaultValue={String(org.default_due_days)} inputMode="numeric" />
        </div>
        <Field
          name="reminder_offsets"
          label="WhatsApp reminder days"
          hint="Days from the due date, comma separated: -3 = 3 days before, 0 = on the day, 7 = a week late. Leave blank for no reminders."
          error={e.reminder_offsets}
          defaultValue={org.reminder_offsets.join(', ')}
        />
      </fieldset>
      {canEdit && <Actions state={state} label="Save details" />}
    </form>
  );
}

// ---- Razorpay --------------------------------------------------------------------

export function RazorpayForm({ orgId, razorpay, canEdit }: { orgId: string; razorpay: SettingsView['razorpay']; canEdit: boolean }) {
  const [state, action] = useFormState(connectRazorpayAction, null);
  const e = state?.fieldErrors ?? {};
  const connected = Boolean(razorpay.keyId && razorpay.hasKeySecret && razorpay.hasWebhookSecret);
  return (
    <form action={action} className="set-section" aria-labelledby="rzp-title" noValidate>
      <h2 id="rzp-title">
        Razorpay
        {/* Not connected blocks every payment link, so it is shown as a problem, not a neutral state. */}
        <Badge tone={connected ? (razorpay.mode === 'live' ? 'ok' : 'warn') : 'err'}>
          {connected ? (razorpay.mode === 'live' ? 'Connected' : 'Test mode') : 'Not connected'}
        </Badge>
      </h2>
      <p className="set-hint">Payments go straight to your own Razorpay account. We only create payment links and read their status.</p>
      {canEdit && (
        <ol className="set-steps">
          <li>
            In the Razorpay Dashboard, open <b>Account &amp; Settings → API Keys</b> and generate a key. Paste the Key Id and Key Secret below.
          </li>
          <li>
            Open <b>Account &amp; Settings → Webhooks → Add New Webhook</b>. Use this URL:
            <CopyBox value={razorpay.webhookUrl} />
            Choose any secret, tick the events <code>payment_link.paid</code>, <code>payment_link.partially_paid</code>,{' '}
            <code>payment_link.cancelled</code> and <code>payment_link.expired</code>, and paste the same secret below.
          </li>
        </ol>
      )}
      <input type="hidden" name="orgId" value={orgId} />
      <fieldset disabled={!canEdit} className="set-fields">
        <Field name="key_id" label="Key Id" error={e.key_id} defaultValue={razorpay.keyId ?? ''} placeholder="rzp_live_…" spellCheck={false} autoComplete="off" />
        <SecretField name="key_secret" label="Key Secret" saved={razorpay.hasKeySecret} error={e.key_secret} />
        <SecretField name="webhook_secret" label="Webhook Secret" saved={razorpay.hasWebhookSecret} error={e.webhook_secret} />
      </fieldset>
      {canEdit && razorpay.keyId && (
        <p className="set-hint">
          Switching to a different Razorpay account? Payment links already sent stay on the old account, and their payments are recorded only while its webhook still works.
        </p>
      )}
      {canEdit && <Actions state={state} label="Check keys and save" pendingLabel="Checking with Razorpay…" />}
    </form>
  );
}

// ---- WhatsApp ---------------------------------------------------------------------

export function WhatsAppForm({ orgId, whatsapp, canEdit }: { orgId: string; whatsapp: SettingsView['whatsapp']; canEdit: boolean }) {
  const [state, action] = useFormState(connectWhatsAppAction, null);
  const [sharedState, sharedAction] = useFormState(switchToSharedNumberAction, null);
  const e = state?.fieldErrors ?? {};
  const own = Boolean(whatsapp.phoneNumberId);
  return (
    <section className="set-section" aria-labelledby="wa-title">
      <h2 id="wa-title">
        WhatsApp number
        <Badge tone={own ? 'ok' : whatsapp.sharedAvailable ? 'off' : 'warn'}>{own ? 'Your own number' : 'Shared number'}</Badge>
      </h2>
      {/* Same size as the other sections' introductions. */}
      {own ? (
        <p className="set-hint">
          Messages go out from <b>{whatsapp.displayPhone ?? whatsapp.phoneNumberId}</b> (phone number ID {whatsapp.phoneNumberId}).
          {!whatsapp.hasToken && <span className="set-error"> The access token is missing, so messages will fail. Connect the number again.</span>}
        </p>
      ) : whatsapp.sharedAvailable ? (
        <p className="set-hint">Messages go out from our shared business number, with your business name in the text. You can switch to your own number at any time.</p>
      ) : (
        <p className="set-error">No shared number is set up on this server. Connect your own number to send messages.</p>
      )}
      {/* After a successful switch the switch form is gone, so its result is shown here. */}
      {sharedState?.ok && !own && (
        <p className="set-status set-status--ok" role="status">
          {sharedState.message}
        </p>
      )}

      {canEdit && (
        <form action={action} noValidate>
          <h3>{own ? 'Change number or token' : 'Use your own number'}</h3>
          <ul className="set-steps">
            <li>The number must be added to our Meta app through WhatsApp Embedded Signup, so its delivery updates and STOP replies reach us.</li>
            <li>
              Its WhatsApp Business account needs the approved templates <code>invoice_new</code>, <code>payment_reminder</code> and{' '}
              <code>payment_receipt</code>.
            </li>
            <li>Use a permanent System User token with the whatsapp_business_messaging permission. Temporary tokens stop working after 24 hours.</li>
          </ul>
          <input type="hidden" name="orgId" value={orgId} />
          <fieldset key={whatsapp.phoneNumberId ?? 'shared'} className="set-fields">
            <Field name="phone_number_id" label="Phone number ID" hint="WhatsApp Manager → API setup. Not the phone number itself." error={e.phone_number_id} defaultValue={whatsapp.phoneNumberId ?? ''} inputMode="numeric" autoComplete="off" />
            <SecretField name="access_token" label="Access token" saved={false} error={e.access_token} />
          </fieldset>
          <Actions state={state} label={own ? 'Check and update' : 'Check and connect'} pendingLabel="Checking with Meta…" />
        </form>
      )}

      {canEdit && own && whatsapp.sharedAvailable && (
        <form action={sharedAction} className="set-secondary">
          <input type="hidden" name="orgId" value={orgId} />
          <Actions state={sharedState} label="Go back to the shared number" pendingLabel="Switching…" secondary />
        </form>
      )}
    </section>
  );
}

// ---- pieces -----------------------------------------------------------------------

type InputProps = Omit<React.InputHTMLAttributes<HTMLInputElement>, 'name'> & { name: string; label: string; hint?: string; error?: string };

export function Field({ name, label, hint, error, ...rest }: InputProps) {
  return (
    <div className="set-field">
      <label htmlFor={name}>{label}</label>
      <input id={name} name={name} aria-invalid={error ? true : undefined} aria-describedby={describedBy(name, hint, error)} {...rest} />
      <HintAndError name={name} hint={hint} error={error} />
    </div>
  );
}

function SecretField({ name, label, saved, error }: { name: string; label: string; saved: boolean; error?: string }) {
  return (
    <Field
      name={name}
      label={label}
      type="password"
      autoComplete="new-password"
      spellCheck={false}
      placeholder={saved ? 'Saved. Leave blank to keep it.' : ''}
      hint={saved ? 'Stored encrypted. It is never shown again.' : undefined}
      error={error}
    />
  );
}

function TextArea({ name, label, error, defaultValue }: { name: string; label: string; error?: string; defaultValue: string }) {
  return (
    <div className="set-field">
      <label htmlFor={name}>{label}</label>
      <textarea id={name} name={name} rows={3} maxLength={500} defaultValue={defaultValue} aria-invalid={error ? true : undefined} aria-describedby={describedBy(name, undefined, error)} />
      <HintAndError name={name} error={error} />
    </div>
  );
}

function HintAndError({ name, hint, error }: { name: string; hint?: string; error?: string }) {
  return (
    <>
      {hint && <p className="set-hint" id={`${name}-hint`}>{hint}</p>}
      {error && <p className="set-error" id={`${name}-error`}>{error}</p>}
    </>
  );
}

const describedBy = (name: string, hint?: string, error?: string) =>
  [hint && `${name}-hint`, error && `${name}-error`].filter(Boolean).join(' ') || undefined;

export function Actions({ state, label, pendingLabel = 'Saving…', secondary }: { state: ActionResult | null; label: string; pendingLabel?: string; secondary?: boolean }) {
  return (
    <div className="set-actions">
      <Submit label={label} pendingLabel={pendingLabel} secondary={secondary} />
      {state && (
        <p className={state.ok ? 'set-status set-status--ok' : 'set-status set-status--err'} role={state.ok ? 'status' : 'alert'}>
          {state.message}
        </p>
      )}
    </div>
  );
}

function Submit({ label, pendingLabel, secondary }: { label: string; pendingLabel: string; secondary?: boolean }) {
  const { pending } = useFormStatus();
  return (
    <button type="submit" className={secondary ? 'set-button set-button--secondary' : 'set-button'} disabled={pending} aria-disabled={pending}>
      {pending ? pendingLabel : label}
    </button>
  );
}

export function Badge({ tone, children }: { tone: 'ok' | 'warn' | 'err' | 'off'; children: ReactNode }) {
  return <span className={`set-badge set-badge--${tone}`}>{children}</span>;
}

export function CopyBox({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <span className="set-copy">
      <code>{value}</code>
      <button
        type="button"
        className="set-button set-button--secondary"
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value);
            setCopied(true);
            setTimeout(() => setCopied(false), 2000);
          } catch {
            /* clipboard blocked: the URL is selectable */
          }
        }}
      >
        {copied ? 'Copied' : 'Copy'}
      </button>
    </span>
  );
}
