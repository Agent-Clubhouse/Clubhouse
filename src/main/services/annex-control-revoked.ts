/**
 * Thrown by a controller's control fence when its access ended during an await (#4524).
 * Its message stays `authorization_revoked`, the wire code callers already forward, but
 * callers decide by class, never by that text. Dependency-free so suites that mock
 * `annex-sockets` still see the real class.
 */
export class ControlRevokedError extends Error {
  readonly code = 'authorization_revoked' as const;
  constructor() { super('authorization_revoked'); this.name = 'ControlRevokedError'; }
}
