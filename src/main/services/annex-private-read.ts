import type { DispatchResult } from './annex-control';

interface PrivateJsonResponse {
  readonly destroyed: boolean;
  statusCode: number;
  setHeader(name: string, value: string): unknown;
  end(body: string): unknown;
}

/** Separate factory holds only main-owned assertions, never response text. */
export function combinePrivateReadAssertions(...assertions: Array<(() => void) | undefined>): () => void {
  return () => { for (const assertion of assertions) assertion?.(); };
}

/** Opt-in only. Serialize first, then assert immediately before the first native body write. */
export function sendPrivateJson(response: PrivateJsonResponse, status: number, body: unknown,
  assertRecoveryCurrent: NonNullable<DispatchResult['assertRecoveryCurrent']>): boolean {
  if (response.destroyed) return false;
  const serialized = JSON.stringify(body);
  if (typeof serialized !== 'string') throw new Error('private_read_response_unavailable');
  if (response.destroyed) return false;
  response.statusCode = status;
  response.setHeader('Content-Type', 'application/json');
  if (response.destroyed) return false;
  try { assertRecoveryCurrent(); }
  catch {
    // telemetry-exempt: retired read authority/file witness; never log the body or the raw failure.
    if (response.destroyed) return false;
    response.statusCode = 403;
    response.end('{"error":"authorization_revoked"}');
    return false;
  }
  if (response.destroyed) return false;
  response.end(serialized);
  return true;
}
