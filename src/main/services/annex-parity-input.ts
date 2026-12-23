/** How parity routes read what a request names and carries. Anything they can't read ends the route with a 400. */
import { isPlainRecord } from '../../shared/records';
import { isValidParityId } from '../../shared/remote-agent-parity';
import { answerWith, refuse } from './annex-parity-access';
import type { ParityReply } from './annex-parity-routes';

export const invalidId = (): never => answerWith(refuse(400, 'invalid_id'));
export const invalidBody = (): never => answerWith(refuse(400, 'invalid_body'));
export const invalidQuery = (): never => answerWith(refuse(400, 'invalid_query'));

function decodeId(raw: string, isValid: (id: string) => boolean): string | null {
  try {
    const decoded = decodeURIComponent(raw);
    return isValid(decoded) ? decoded : null;
  } catch {
    // telemetry-exempt: malformed percent-encoding is answered as invalid_id.
    return null;
  }
}

export const decodeParityId = (raw: string): string | null => decodeId(raw, isValidParityId);

/** The id in one part of the path, or `invalid_id`. */
export const idFrom = (raw: string, isValid: (id: string) => boolean = isValidParityId): string => decodeId(raw, isValid) ?? invalidId();

/** A body with no fields but these, or `invalid_body`. */
export function bodyFields(raw: unknown, allowed: readonly string[]): Record<string, unknown> {
  return isPlainRecord(raw) && Object.keys(raw).every((key) => allowed.includes(key)) ? raw : invalidBody();
}

/** Nothing, or a body with nothing in it. */
export function emptyBody(raw: unknown): void {
  if (raw !== undefined) bodyFields(raw, []);
}

/** The one value given for each of these, and `invalid_query` for any other name or a second value. */
export function queryValues<Name extends string>(query: URLSearchParams, names: readonly Name[]): Partial<Record<Name, string>> {
  const values: Partial<Record<Name, string>> = {};
  for (const [key, value] of query) {
    if (!names.includes(key as Name) || query.getAll(key).length > 1) return invalidQuery();
    values[key as Name] = value;
  }
  return values;
}

/** A whole number as it's normally written, or `invalid_query`. */
export function countFrom(raw: string | undefined, otherwise?: number): number {
  if (raw === undefined && otherwise !== undefined) return otherwise;
  const count = raw !== undefined && /^(0|[1-9][0-9]*)$/.test(raw) ? Number(raw) : NaN;
  return Number.isSafeInteger(count) ? count : invalidQuery();
}

export interface Page { offset: number; limit: number }

/** The part of a list that is asked for: from the start, and as long as is allowed, unless it says. */
export function pageFrom({ offset, limit }: { offset?: string; limit?: string }, maxLimit: number): Page {
  const page = { offset: countFrom(offset, 0), limit: countFrom(limit, maxLimit) };
  return page.limit >= 1 && page.limit <= maxLimit ? page : invalidQuery();
}

/** That part, and where the next one starts. */
export function pageOf<T>(all: readonly T[], { offset, limit }: Page): { items: T[]; total: number; offset: number; next: number | null } {
  const items = all.slice(offset, offset + limit);
  const end = offset + items.length;
  return { items, total: all.length, offset, next: end < all.length ? end : null };
}

export const jsonBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value), 'utf8');

/** What isn't larger than this, or `invalid_body`. */
export const noLarger = <T>(value: T, maxBytes: number): T => (jsonBytes(value) <= maxBytes ? value : invalidBody());

/** The names a plain object can't be asked for without surprises. */
const TRAPS: readonly string[] = ['__proto__', 'constructor', 'prototype'];
export const isSafeName = (name: string): boolean => !TRAPS.includes(name);

/**
 * Room for lists in an answer of at most `maxBytes`, starting from that answer with its lists empty.
 * A list is taken from the start for as long as it fits.
 */
export function roomIn(empty: unknown, maxBytes: number) {
  let left = maxBytes - jsonBytes(empty);
  let cut = false;
  function take<T>(entries: readonly T[], maxCount = Infinity, bytesOf = (entry: T) => jsonBytes(entry) + 1): T[] {
    const taken: T[] = [];
    for (const entry of entries) {
      const bytes = bytesOf(entry);
      if (taken.length >= maxCount || bytes > left) { cut = true; break; }
      left -= bytes;
      taken.push(entry);
    }
    return taken;
  }
  return {
    take,
    takeNamed: <T>(record: Record<string, T>, maxCount?: number): Record<string, T> => Object.fromEntries(
      take(Object.entries(record).filter(([name]) => isSafeName(name)), maxCount, ([name, value]) => jsonBytes(name) + jsonBytes(value) + 2),
    ),
    /** Whether something was left out. */
    wasCut: () => cut,
  };
}

/** Says in the answer that something was left out of it. */
export const okUnlessCut = (body: object, cut: boolean): ParityReply => ({ status: 200, body: cut ? { ...body, truncated: true } : body });

/** An answer no larger than the caller will read. */
export function cappedOk(body: unknown, maxBytes: number): ParityReply {
  return jsonBytes(body) > maxBytes ? refuse(413, 'response_too_large') : { status: 200, body };
}
