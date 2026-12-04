import { timingSafeEqual } from 'crypto';

/**
 * Whether `received` is the expected nonce, compared in constant time. Anything
 * that isn't a string of the same byte length fails before comparing.
 */
export function nonceMatches(received: unknown, expected: string): boolean {
  if (typeof received !== 'string') return false;
  const a = Buffer.from(received, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}
