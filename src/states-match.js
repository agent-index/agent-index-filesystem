/**
 * statesMatch — constant-time comparison of two OAuth state values.
 *
 * Kept in its own module (no imports beyond node:crypto) so an adapter can use it without
 * loading sign-in.js, which loads env.js and undici (~150 ms per exec process; OneDrive
 * review round 1, item 2). sign-in.js re-exports it, so existing imports are unchanged.
 */
import { timingSafeEqual } from 'node:crypto';

export function statesMatch(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  if (x.length !== y.length) return false;
  return timingSafeEqual(x, y);
}
