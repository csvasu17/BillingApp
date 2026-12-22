/**
 * A plain form, so signing out works even before the page's JavaScript loads.
 * `next`: where to go after signing in again (e.g. back to an invitation).
 */
export function SignOutButton({ className, next, label = 'Sign out' }: { className?: string; next?: string; label?: string }) {
  return (
    <form action="/auth/signout" method="post">
      {next && <input type="hidden" name="next" value={next} />}
      <button type="submit" className={className}>
        {label}
      </button>
    </form>
  );
}
