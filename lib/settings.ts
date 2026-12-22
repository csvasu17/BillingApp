import 'server-only';
import { credentialContext, openSecret, sealSecret } from '@/lib/crypto';
import { appUrl } from '@/lib/env';
import { AppError } from '@/lib/errors';
import { loadOrgCredentials, maybeRow } from '@/lib/invoices';
import { loadCurrentOrg, requireRole, type Role, type Session } from '@/lib/membership';
import { razorpayClient, RazorpayError } from '@/lib/razorpay';
import { getSupabaseAdmin } from '@/lib/supabase/admin';
import { fetchPhoneNumber, WhatsAppError } from '@/lib/whatsapp';

// Settings for one business: profile (written through the user's session, so
// RLS and column grants decide), Razorpay keys and WhatsApp number (verified
// live, sealed, then written with the service role by the settings migration's
// functions). Every function here takes the signed-in user's client; the
// server actions in app/settings/actions.ts are thin wrappers.

export type { Role, Session } from '@/lib/membership';

export interface ActionResult {
  ok: boolean;
  message: string;
  fieldErrors?: Record<string, string>;
}

export interface SettingsOrg {
  id: string;
  name: string;
  business_type: string | null;
  legal_name: string | null;
  gstin: string | null;
  state_code: string | null;
  address: string | null;
  invoice_prefix: string;
  default_due_days: number;
  reminder_offsets: number[];
  razorpay_key_id: string | null;
  razorpay_webhook_token: string;
  wa_phone_number_id: string | null;
  wa_display_phone: string | null;
}

export interface SettingsView {
  orgs: { id: string; name: string; role: Role }[];
  /** Goes to the browser, so without the webhook token. */
  org: Omit<SettingsOrg, 'razorpay_webhook_token'>;
  role: Role;
  canEdit: boolean;
  razorpay: { keyId: string | null; mode: 'test' | 'live' | null; hasKeySecret: boolean; hasWebhookSecret: boolean; webhookUrl: string };
  whatsapp: { phoneNumberId: string | null; displayPhone: string | null; hasToken: boolean; sharedAvailable: boolean };
}

const ORG_COLUMNS =
  'id, name, business_type, legal_name, gstin, state_code, address, invoice_prefix, default_due_days, reminder_offsets, ' +
  'razorpay_key_id, razorpay_webhook_token, wa_phone_number_id, wa_display_phone';
const GSTIN = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/;
const RAZORPAY_KEY_ID = /^rzp_(test|live)_[A-Za-z0-9]{6,40}$/;
const BUSINESS_TYPES = ['coaching', 'gym', 'b2b', 'other'];
export const REMINDER_RANGE = { min: -30, max: 60, count: 8 } as const;

/** Null when the user belongs to no business yet. */
export async function loadSettings(session: Session, orgId?: string): Promise<SettingsView | null> {
  const current = await loadCurrentOrg<SettingsOrg>(session, ORG_COLUMNS, orgId);
  if (!current) return null;
  const { orgs, org, role } = current;
  const canEdit = role === 'owner' || role === 'admin';
  const creds = canEdit ? await loadOrgCredentials(org.id) : null;
  const { razorpay_webhook_token: webhookToken, ...publicOrg } = org;

  return {
    orgs,
    org: publicOrg,
    role,
    canEdit,
    razorpay: {
      keyId: org.razorpay_key_id,
      mode: org.razorpay_key_id ? (org.razorpay_key_id.startsWith('rzp_live_') ? 'live' : 'test') : null,
      hasKeySecret: Boolean(creds?.razorpay_key_secret_enc),
      hasWebhookSecret: Boolean(creds?.razorpay_webhook_secret_enc),
      // Staff don't need it, and it shouldn't sit in their browser.
      webhookUrl: canEdit ? `${appUrl()}/api/webhooks/razorpay?t=${webhookToken}` : '',
    },
    whatsapp: {
      phoneNumberId: org.wa_phone_number_id,
      displayPhone: org.wa_display_phone,
      hasToken: Boolean(creds?.wa_access_token_enc),
      sharedAvailable: Boolean(process.env.WHATSAPP_PHONE_NUMBER_ID && process.env.WHATSAPP_ACCESS_TOKEN),
    },
  };
}

// ---- business profile ----------------------------------------------------------

export async function saveProfile(session: Session, form: FormData): Promise<ActionResult> {
  const orgId = await requireAdmin(session, form);
  const errors: Record<string, string> = {};

  const name = text(form, 'name');
  if (!name) errors.name = 'Enter the business name.';
  else if (name.length > 200) errors.name = 'Keep it under 200 characters.';

  const legalName = text(form, 'legal_name') || null;
  if (legalName && legalName.length > 200) errors.legal_name = 'Keep it under 200 characters.';

  const businessType = text(form, 'business_type') || null;
  if (businessType && !BUSINESS_TYPES.includes(businessType)) errors.business_type = 'Pick one of the options.';

  const gstin = text(form, 'gstin').toUpperCase().replace(/\s+/g, '') || null;
  let stateCode = text(form, 'state_code') || null;
  if (gstin && !GSTIN.test(gstin)) errors.gstin = 'That doesn’t look like a GSTIN (15 characters, e.g. 27ABCDE1234F1Z5).';
  if (stateCode && !/^[0-9]{2}$/.test(stateCode)) errors.state_code = 'Use the 2-digit GST state code, e.g. 27 for Maharashtra.';
  if (gstin && GSTIN.test(gstin) && !errors.state_code) {
    if (!stateCode) stateCode = gstin.slice(0, 2); // a GSTIN starts with its state code
    else if (stateCode !== gstin.slice(0, 2)) errors.state_code = `Your GSTIN is registered in state ${gstin.slice(0, 2)}.`;
  }

  const address = text(form, 'address') || null;
  if (address && address.length > 500) errors.address = 'Keep it under 500 characters.';

  const prefix = text(form, 'invoice_prefix').toUpperCase();
  if (!/^[A-Z0-9]{1,4}$/.test(prefix)) errors.invoice_prefix = 'Use 1 to 4 letters or digits, e.g. INV.';

  const dueDays = Number(text(form, 'default_due_days'));
  if (!Number.isInteger(dueDays) || dueDays < 0 || dueDays > 90) errors.default_due_days = 'Use a whole number of days from 0 to 90.';

  const offsets = parseReminderOffsets(text(form, 'reminder_offsets'));
  if (typeof offsets === 'string') errors.reminder_offsets = offsets;

  if (Object.keys(errors).length) return { ok: false, message: 'Please fix the highlighted fields.', fieldErrors: errors };

  const { data, error } = await session.supabase
    .from('organizations')
    .update({
      name,
      legal_name: legalName,
      business_type: businessType,
      gstin,
      state_code: stateCode,
      address,
      invoice_prefix: prefix,
      default_due_days: dueDays,
      reminder_offsets: offsets,
    })
    .eq('id', orgId)
    .select('id');
  if (error) {
    console.error('settings: profile update failed', error.message);
    return { ok: false, message: 'Couldn’t save the business details. Please try again.' };
  }
  if (!data?.length) throw new AppError(403, 'Only owners and admins can change settings.'); // RLS said no
  return { ok: true, message: 'Business details saved.' };
}

/**
 * "-3, 0, 3, 7" -> [-3, 0, 3, 7] (sorted, unique). Days relative to the due
 * date: negative = before. Returns an error message instead when invalid.
 */
export function parseReminderOffsets(input: string): number[] | string {
  const parts = input.split(/[\s,]+/).filter(Boolean);
  const days: number[] = [];
  for (const part of parts) {
    if (!/^[+-]?\d{1,3}$/.test(part)) return `“${part.slice(0, 10)}” isn’t a whole number of days.`;
    const d = Number(part);
    if (d < REMINDER_RANGE.min || d > REMINDER_RANGE.max) {
      return `Use days from ${REMINDER_RANGE.min} (before the due date) to ${REMINDER_RANGE.max} (after).`;
    }
    days.push(d === 0 ? 0 : d); // no -0
  }
  const unique = [...new Set(days)].sort((a, b) => a - b);
  if (unique.length > REMINDER_RANGE.count) return `At most ${REMINDER_RANGE.count} reminders.`;
  return unique;
}

// ---- Razorpay --------------------------------------------------------------------

export async function connectRazorpay(session: Session, form: FormData): Promise<ActionResult> {
  const orgId = await requireAdmin(session, form);
  const keyId = text(form, 'key_id');
  const keySecret = text(form, 'key_secret') || null; // blank = keep the saved one
  const webhookSecret = text(form, 'webhook_secret') || null;

  const admin = getSupabaseAdmin();
  const [current, creds] = await Promise.all([
    maybeRow<{ razorpay_key_id: string | null }>(
      admin.from('organizations').select('razorpay_key_id').eq('id', orgId).maybeSingle(),
      'organization',
    ),
    loadOrgCredentials(orgId),
  ]);
  if (!current) throw new AppError(404, 'Business not found.');

  const errors: Record<string, string> = {};
  if (!RAZORPAY_KEY_ID.test(keyId)) errors.key_id = 'Copy the Key Id from Razorpay. It starts with rzp_test_ or rzp_live_.';
  const keyChanged = current.razorpay_key_id !== keyId;
  if (!keySecret && (keyChanged || !creds?.razorpay_key_secret_enc)) errors.key_secret = 'Enter the key secret that goes with this Key Id.';
  if (!webhookSecret && !creds?.razorpay_webhook_secret_enc) errors.webhook_secret = 'Enter the secret you typed when adding the webhook in Razorpay.';
  if (keySecret && keySecret.length > 200) errors.key_secret = 'That’s too long to be a key secret.';
  if (webhookSecret && webhookSecret.length > 200) errors.webhook_secret = 'Keep the webhook secret under 200 characters.';
  if (Object.keys(errors).length) return { ok: false, message: 'Please fix the highlighted fields.', fieldErrors: errors };

  const secretToCheck = keySecret ?? openSecret(creds!.razorpay_key_secret_enc!, credentialContext(orgId, 'razorpay_key_secret'));
  try {
    await razorpayClient(keyId, secretToCheck).verifyCredentials();
  } catch (err) {
    if (err instanceof RazorpayError && (err.httpStatus === 401 || err.httpStatus === 400)) {
      const field = keySecret ? 'key_secret' : 'key_id';
      return { ok: false, message: 'Razorpay didn’t accept these keys.', fieldErrors: { [field]: 'Razorpay rejected this Key Id and secret. Check both and try again.' } };
    }
    console.error('settings: Razorpay key check failed', err instanceof Error ? err.message : err);
    return { ok: false, message: 'Couldn’t reach Razorpay to check the keys. Nothing was saved. Please try again.' };
  }

  const { data: rearmed, error } = await admin.rpc('save_razorpay_credentials', {
    p_org_id: orgId,
    p_key_id: keyId,
    p_key_secret_enc: keySecret && sealSecret(keySecret, credentialContext(orgId, 'razorpay_key_secret')),
    p_webhook_secret_enc: webhookSecret && sealSecret(webhookSecret, credentialContext(orgId, 'razorpay_webhook_secret')),
  });
  if (error) {
    console.error('settings: save_razorpay_credentials failed', error.message);
    return { ok: false, message: 'Couldn’t save the Razorpay keys. Please try again.' };
  }

  const mode = keyId.startsWith('rzp_live_') ? '' : ' in test mode';
  const n = Number(rearmed) || 0;
  const waiting = n ? ` ${n} invoice${n === 1 ? '' : 's'} waiting on Razorpay will be retried within a minute.` : '';
  return { ok: true, message: `Razorpay connected${mode}.${waiting}` };
}

// ---- WhatsApp -------------------------------------------------------------------

export async function connectWhatsApp(session: Session, form: FormData): Promise<ActionResult> {
  const orgId = await requireAdmin(session, form);
  const phoneNumberId = text(form, 'phone_number_id').replace(/\s+/g, '');
  const accessToken = text(form, 'access_token');

  const errors: Record<string, string> = {};
  if (!/^[0-9]{6,32}$/.test(phoneNumberId)) errors.phone_number_id = 'Copy the Phone number ID (digits only) from WhatsApp Manager → API setup.';
  if (!accessToken) errors.access_token = 'Enter a permanent (System User) access token.';
  else if (accessToken.length > 1000 || /\s/.test(accessToken)) errors.access_token = 'That doesn’t look like an access token.';
  if (Object.keys(errors).length) return { ok: false, message: 'Please fix the highlighted fields.', fieldErrors: errors };

  let display: string;
  try {
    display = (await fetchPhoneNumber(phoneNumberId, accessToken)).display_phone_number;
  } catch (err) {
    if (err instanceof WhatsAppError && err.httpStatus >= 400 && err.httpStatus < 500 && err.httpStatus !== 429) {
      return {
        ok: false,
        message: 'Meta didn’t accept this phone number ID and token.',
        fieldErrors: { access_token: `Meta says: ${err.message.slice(0, 200)}` },
      };
    }
    console.error('settings: WhatsApp number check failed', err instanceof Error ? err.message : err);
    return { ok: false, message: 'Couldn’t reach Meta to check the number. Nothing was saved. Please try again.' };
  }

  const { error } = await getSupabaseAdmin().rpc('save_whatsapp_number', {
    p_org_id: orgId,
    p_phone_number_id: phoneNumberId,
    p_display_phone: display,
    p_token_enc: sealSecret(accessToken, credentialContext(orgId, 'wa_access_token')),
  });
  if (error) {
    if (error.code === '23505') {
      return { ok: false, message: 'This number is already in use.', fieldErrors: { phone_number_id: 'This WhatsApp number is already connected to another business.' } };
    }
    console.error('settings: save_whatsapp_number failed', error.message);
    return { ok: false, message: 'Couldn’t save the WhatsApp number. Please try again.' };
  }
  return { ok: true, message: `Connected ${display}. Invoices and reminders now go out from this number.` };
}

export async function switchToSharedNumber(session: Session, form: FormData): Promise<ActionResult> {
  const orgId = await requireAdmin(session, form);
  if (!process.env.WHATSAPP_PHONE_NUMBER_ID || !process.env.WHATSAPP_ACCESS_TOKEN) {
    return { ok: false, message: 'There’s no shared number set up on this server, so your own number has to stay connected.' };
  }
  const { error } = await getSupabaseAdmin().rpc('save_whatsapp_number', { p_org_id: orgId, p_phone_number_id: null });
  if (error) {
    console.error('settings: switching to the shared number failed', error.message);
    return { ok: false, message: 'Couldn’t switch numbers. Please try again.' };
  }
  return { ok: true, message: 'Switched to the shared number. Your access token has been deleted.' };
}

// ---- helpers --------------------------------------------------------------------

/** The form's orgId, once the signed-in user is confirmed as its owner or admin (read through RLS). */
async function requireAdmin(session: Session, form: FormData): Promise<string> {
  const orgId = text(form, 'orgId');
  await requireRole(session, orgId, ['owner', 'admin'], 'Only owners and admins can change settings.');
  return orgId;
}

function text(form: FormData, key: string): string {
  const v = form.get(key);
  return typeof v === 'string' ? v.trim() : '';
}
