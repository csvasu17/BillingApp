import { createServerClient } from '@supabase/ssr';
import { NextResponse, type NextRequest } from 'next/server';

/**
 * Staff pages only (see `config.matcher`): refreshes the Supabase session
 * cookie, which server components can't write, and sends signed-out visitors
 * to /login. Customer pay links (/p/…) and webhooks never come through here.
 */
export async function middleware(request: NextRequest) {
  let response = NextResponse.next({ request });

  const supabase = createServerClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet) {
        for (const { name, value } of cookiesToSet) request.cookies.set(name, value);
        response = NextResponse.next({ request });
        for (const { name, value, options } of cookiesToSet) response.cookies.set(name, value, options);
      },
    },
  });

  // getUser() asks Supabase Auth, so a revoked or forged session cookie doesn't pass.
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (user) return response;

  // Server actions answer with data, not pages; let the action itself report "please sign in".
  if (request.method !== 'GET' && request.method !== 'HEAD') return response;

  const login = request.nextUrl.clone();
  login.pathname = '/login';
  login.search = '';
  login.searchParams.set('next', request.nextUrl.pathname + request.nextUrl.search);
  const redirect = NextResponse.redirect(login);
  // Keep any cookie changes (e.g. a cleared expired session).
  for (const cookie of response.cookies.getAll()) redirect.cookies.set(cookie);
  return redirect;
}

export const config = {
  matcher: ['/dashboard/:path*', '/settings/:path*', '/welcome/:path*', '/invite/:path*'],
};
