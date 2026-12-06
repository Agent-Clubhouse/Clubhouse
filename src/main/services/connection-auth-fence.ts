/**
 * In-service commit precondition error thrown when a remote controller's
 * authorization is revoked before a store write commits (#4664).
 */
export class ConnectionsAuthorizationRevokedError extends Error {
  readonly code = 'connections_authorization_revoked' as const;

  constructor() {
    super('authorization_revoked');
    this.name = 'ConnectionsAuthorizationRevokedError';
  }
}

export function isConnectionsAuthRevokedError(err: unknown): err is ConnectionsAuthorizationRevokedError {
  return err instanceof ConnectionsAuthorizationRevokedError
    || (!!err && typeof err === 'object' && (err as { code?: unknown }).code === 'connections_authorization_revoked');
}
