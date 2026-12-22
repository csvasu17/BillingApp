import 'server-only';
import { cookies } from 'next/headers';
import { createServerClient } from '@supabase/ssr';
import { requireEnv } from '@/lib/env';
import { uncachedFetch } from '@/lib/supabase/admin';

/** Supabase client acting as the signed-in user (anon key + session cookie), so RLS applies. */
export function createSupabaseServerClient() {
  const cookieStore = cookies();
  return createServerClient(requireEnv('NEXT_PUBLIC_SUPABASE_URL'), requireEnv('NEXT_PUBLIC_SUPABASE_ANON_KEY'), {
    global: { fetch: uncachedFetch },
    cookies: {
      getAll() {
        return cookieStore.getAll();
      },
      setAll(cookiesToSet) {
        try {
          for (const { name, value, options } of cookiesToSet) cookieStore.set(name, value, options);
        } catch {
          // Called from a context that can't set cookies; middleware refreshes the session instead.
        }
      },
    },
  });
}
