import { createHash, timingSafeEqual } from 'node:crypto';

// Hashing first gives equal-length inputs, so timingSafeEqual leaks nothing, not even the length.
const digest = (s: string) => createHash('sha256').update(s).digest();

/** Constant-time string comparison for secrets and tokens. */
export function sameSecret(a: string, b: string): boolean {
  return timingSafeEqual(digest(a), digest(b));
}
