import 'server-only';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { requireEnv } from '@/lib/env';

let client: SupabaseClient | undefined;

/**
 * Next 14 patches fetch and stores GET responses in its Data Cache unless told
 * not to, even on force-dynamic pages and GET route handlers. Database reads
 * must never come from that cache (a stale invoice, or a stale opt-out), so
 * every Supabase request goes out with cache: 'no-store'.
 */
export const uncachedFetch: typeof fetch = (input, init) => fetch(input, { ...init, cache: 'no-store' });

/**
 * Service-role client. Bypasses RLS, so use it only in server code that has
 * already authorised the caller (or verified a webhook signature).
 */
export function getSupabaseAdmin(): SupabaseClient {
  client ??= createClient(requireEnv('NEXT_PUBLIC_SUPABASE_URL'), requireEnv('SUPABASE_SERVICE_ROLE_KEY'), {
    auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
    global: { fetch: uncachedFetch },
  });
  return client;
}
