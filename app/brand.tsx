import { APP_NAME } from '@/lib/brand';

/** The logo (same drawing as app/icon.svg) and the product name. */
export function BrandMark({ href, className = '' }: { href?: string; className?: string }) {
  const inner = (
    <>
      <svg aria-hidden="true" viewBox="0 0 32 32" className="h-7 w-7 shrink-0">
        <rect width="32" height="32" rx="7" fill="#0b6e4f" />
        <path d="M10 7h12v18l-2-1.5-2 1.5-2-1.5-2 1.5-2-1.5-2 1.5z" fill="#fff" />
        <path d="M13 12h6M13 15.5h6M13 19h4" stroke="#0b6e4f" strokeWidth="1.6" strokeLinecap="round" />
      </svg>
      <span>{APP_NAME}</span>
    </>
  );
  const cls = `inline-flex items-center gap-2 text-base font-bold text-ink no-underline ${className}`;
  return href ? (
    <a href={href} className={cls}>
      {inner}
    </a>
  ) : (
    <p className={cls}>{inner}</p>
  );
}
