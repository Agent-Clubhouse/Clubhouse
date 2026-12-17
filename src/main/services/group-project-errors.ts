export type GroupProjectErrorCode =
  | 'agent_not_found'
  | 'not_host'
  | 'unlinked_members_pending'
  | 'invalid_body'
  | 'invalid_scope'
  | 'network_unavailable';

export class GroupProjectError extends Error {
  constructor(
    readonly code: GroupProjectErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'GroupProjectError';
  }
}
