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

/** The one value given for each of these, and `invalid_query` for any other name or a second value. */
export function queryValues<Name extends string>(query: URLSearchParams, names: readonly Name[]): Partial<Record<Name, string>> {
  const values: Partial<Record<Name, string>> = {};
  for (const [key, value] of query) {
    if (!names.includes(key as Name) || query.getAll(key).length > 1) return invalidQuery();
    values[key as Name] = value;
  }
  return values;
}

/** An answer no larger than the caller will read. */
export function cappedOk(body: unknown, maxBytes: number): ParityReply {
  return Buffer.byteLength(JSON.stringify(body), 'utf8') > maxBytes ? refuse(413, 'response_too_large') : { status: 200, body };
}
