/** Why a remote MCP request failed. Callers branch on `code`; `message` is plain, and never holds an address, a token or the service's own words. */
export type RemoteMcpErrorCode =
  | 'blocked_address' | 'not_https' | 'wrong_origin' | 'redirect' | 'too_large' | 'timeout' | 'network'
  | 'http' | 'sign_in_needed' | 'sign_in_failed' | 'unsupported' | 'protocol' | 'cancelled' | 'storage' | 'not_found' | 'field_missing';

const MESSAGES: Record<RemoteMcpErrorCode, string> = {
  blocked_address: 'That address is on a private or local network, so Clubhouse won’t connect to it.',
  not_https: 'The service must use https.',
  wrong_origin: 'That address isn’t on the server’s own site, so the sign-in wasn’t sent.',
  redirect: 'The service sent Clubhouse to another address. Clubhouse doesn’t follow that. Use the final address instead.',
  too_large: 'The answer was too large.',
  timeout: 'The service took too long to answer.',
  network: 'Couldn’t reach the service.',
  http: 'The service answered with an error.',
  sign_in_needed: 'The sign-in has ended. Reconnect to use this service again.',
  sign_in_failed: 'Sign-in didn’t finish. Try again.',
  unsupported: 'This service doesn’t support the kind of sign-in Clubhouse uses.',
  protocol: 'The service gave an answer Clubhouse couldn’t read.',
  cancelled: 'Cancelled.',
  storage: 'This computer can’t store the sign-in securely, so nothing was saved.',
  not_found: 'That server is no longer set up for this agent.',
  field_missing: 'The answer doesn’t have the field to watch.',
};

export class RemoteMcpError extends Error {
  readonly telemetryName = 'RemoteMcpError';
  constructor(readonly code: RemoteMcpErrorCode, message = MESSAGES[code], readonly detail: { status?: number; retryAfterMs?: number; rpcCode?: number } = {}) {
    super(message);
  }
}

export function remoteMcpErrorCode(err: unknown): RemoteMcpErrorCode | undefined {
  return err instanceof RemoteMcpError ? err.code : undefined;
}

/** What to show a person: our own words, or a general line for anything unexpected. */
export function remoteMcpProblem(err: unknown): string {
  return err instanceof RemoteMcpError ? err.message : 'Something went wrong with this service. Try again.';
}
