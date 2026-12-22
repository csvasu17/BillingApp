import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { AppError } from '@/lib/errors';
import type { Session } from '@/lib/membership';

// Sign-in with an emailed one-time code (Supabase Auth OTP). The same email
// also carries a link to /auth/confirm, for people who'd rather tap than type.
// New emails get an account automatically; /welcome then creates their business.

export interface LoginState {
  step: 'email' | 'code';
  email: string;
  next: string;
  message?: string;
  error?: string;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const BUSINESS_TYPES = ['coaching', 'gym', 'b2b', 'other'] as const;

/**
 * Where to go after signing in. Only paths on this site: a `next` of
 * "//evil.com" or "https://evil.com" would turn the login page into an open
 * redirect for phishing links.
 */
export function safeNext(raw: unknown, fallback = '/dashboard'): string {
  if (typeof raw !== 'string' || !raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) return fallback;
  try {
    const url = new URL(raw, 'http://site.invalid');
    if (url.origin !== 'http://site.invalid') return fallback;
    if (url.pathname === '/login' || url.pathname.startsWith('/auth/')) return fallback;
    const out = url.pathname + url.search;
    // Normalising can create a leading "//" ("/.//evil.com" -> "//evil.com"), which browsers read as another site.
    return out.startsWith('//') ? fallback : out;
  } catch {
    return fallback;
  }
}

/** Step 1: email the code (and link). */
export async function sendLoginCode(supabase: SupabaseClient, form: FormData, appUrl: string): Promise<LoginState> {
  const email = text(form, 'email').toLowerCase();
  const next = safeNext(form.get('next'));
  if (!EMAIL.test(email) || email.length > 254) return { step: 'email', email, next, error: 'Enter a valid email address.' };

  const { error } = await supabase.auth.signInWithOtp({
    email,
    options: { shouldCreateUser: true, emailRedirectTo: `${appUrl}/auth/confirm?next=${encodeURIComponent(next)}` },
  });
  if (error) {
    if (error.status === 429 || error.code === 'over_email_send_rate_limit') {
      return { step: 'email', email, next, error: 'Too many codes asked for. Wait a minute, then try again.' };
    }
    console.error('login: signInWithOtp failed', error.status, error.code, error.message);
    return { step: 'email', email, next, error: 'Couldn’t send the code. Please try again.' };
  }
  return { step: 'code', email, next, message: `We emailed a code to ${email}. It works for a few minutes.` };
}

/** Step 2: check the code. On success the session cookie is set and the caller redirects to `next`. */
export async function verifyLoginCode(supabase: SupabaseClient, form: FormData): Promise<LoginState | { redirectTo: string }> {
  const email = text(form, 'email').toLowerCase();
  const next = safeNext(form.get('next'));
  const token = text(form, 'code').replace(/\s+/g, '');
  if (!EMAIL.test(email)) return { step: 'email', email: '', next, error: 'Enter your email again.' };
  if (!/^[0-9]{6,10}$/.test(token)) return { step: 'code', email, next, error: 'Enter the code from the email (digits only).' };

  const { data, error } = await supabase.auth.verifyOtp({ email, token, type: 'email' });
  if (error || !data.session) {
    if (error && error.status !== 400 && error.status !== 401 && error.status !== 403) {
      console.error('login: verifyOtp failed', error.status, error.code, error.message);
    }
    return { step: 'code', email, next, error: 'That code is wrong or has expired. Check the latest email, or send a new code.' };
  }
  return { redirectTo: next };
}

/** The emailed link: /auth/confirm?token_hash=…&type=email&next=… (checked only when the user presses Continue). */
export async function confirmEmailLink(supabase: SupabaseClient, tokenHash: string, type: string): Promise<boolean> {
  if (!/^[A-Za-z0-9_-]{10,200}$/.test(tokenHash)) return false;
  if (type !== 'email' && type !== 'magiclink' && type !== 'signup') return false;
  const { data, error } = await supabase.auth.verifyOtp({ token_hash: tokenHash, type: type === 'signup' ? 'signup' : 'email' });
  return !error && Boolean(data.session);
}

/** First sign-in: create the user's business (they become its owner). Returns the new business id. */
export async function createBusiness(session: Session, form: FormData): Promise<{ orgId: string } | { error: string; field?: string }> {
  const name = text(form, 'name').replace(/\s+/g, ' ');
  const type = text(form, 'business_type') || null;
  if (!name) return { error: 'Enter your business name.', field: 'name' };
  if (name.length > 200) return { error: 'Keep the name under 200 characters.', field: 'name' };
  if (type && !(BUSINESS_TYPES as readonly string[]).includes(type)) return { error: 'Pick one of the options.', field: 'business_type' };

  const { data, error } = await session.supabase.rpc('create_organization', { p_name: name, p_business_type: type });
  if (error) {
    if (error.code === '42501') throw new AppError(401, 'Your session has expired. Please sign in again.');
    console.error('welcome: create_organization failed', error.message);
    return { error: 'Couldn’t create the business. Please try again.' };
  }
  const id = (data as { id?: string } | null)?.id;
  if (!id) return { error: 'Couldn’t create the business. Please try again.' };
  return { orgId: id };
}

function text(form: FormData, key: string): string {
  const v = form.get(key);
  return typeof v === 'string' ? v.trim() : '';
}
