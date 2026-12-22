import { BrandMark } from './brand';
import { SignOutButton } from './sign-out-button';

const LINK =
  'inline-flex min-h-10 items-center whitespace-nowrap rounded-lg border border-line bg-card px-3 font-medium text-ink no-underline hover:border-accent aria-[current=page]:border-accent aria-[current=page]:font-semibold aria-[current=page]:text-accent';

/**
 * Top bar shared by the signed-in pages (dashboard, settings), so they read as
 * one app. `orgQuery` keeps the chosen business when moving between them.
 */
export function AppHeader({ current, orgQuery = '' }: { current: 'dashboard' | 'settings'; orgQuery?: string }) {
  return (
    <header className="dash mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-4 pt-4 text-sm text-ink">
      <BrandMark href={`/dashboard${orgQuery}`} />
      <nav aria-label="Main" className="flex flex-wrap gap-2">
        <a href={`/dashboard${orgQuery}`} aria-current={current === 'dashboard' ? 'page' : undefined} className={LINK}>
          Dashboard
        </a>
        <a href={`/settings${orgQuery}`} aria-current={current === 'settings' ? 'page' : undefined} className={LINK}>
          Settings
        </a>
        <SignOutButton className={LINK} />
      </nav>
    </header>
  );
}
