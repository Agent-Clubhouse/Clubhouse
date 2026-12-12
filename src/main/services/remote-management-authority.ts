/** Extra refusal-only authority for one authenticated remote management call.
 * Local grants, human approvals and target checks remain with the ordinary tools.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { SettingsCommitPrecondition } from './settings-store';

export class RemoteManagementAuthorityError extends Error {
  readonly telemetryName = 'RemoteManagementAuthorityError';
  constructor() { super('The calling Dispatcher or its connection changed before this effect. No further management effect was authorized.'); }
}
interface Owner { current(): void; dispose?(): void; scopes: number }
interface Scope { owner: Owner; active: boolean }
const authority = new AsyncLocalStorage<Scope>();

export function withRemoteManagementAuthority<T>(current: () => void, work: () => Promise<T>, dispose?: () => void): Promise<T> {
  return runScope({ current, dispose, scopes: 0 }, work);
}
async function runScope<T>(owner: Owner, work: () => Promise<T>): Promise<T> {
  const scope: Scope = { owner, active: true };
  owner.scopes++;
  try { return await authority.run(scope, work); }
  finally {
    scope.active = false;
    if (--owner.scopes === 0) owner.dispose?.();
  }
}

export function captureRemoteManagementAuthority(): (() => void) | undefined {
  const scope = authority.getStore();
  if (!scope) return undefined;
  return () => {
    if (!scope.active) throw new RemoteManagementAuthorityError();
    scope.owner.current();
  };
}
export function assertRemoteManagementAuthority(): void { captureRemoteManagementAuthority()?.(); }

/** A queued writer retains the original scope even if drained by another call. */
export function remoteManagementPrecondition(original?: SettingsCommitPrecondition): SettingsCommitPrecondition | undefined {
  const current = captureRemoteManagementAuthority();
  if (!current) return original;
  return {
    ...(original?.atomicCommitted && { atomicCommitted: original.atomicCommitted }),
    prepare: async () => { current(); await original?.prepare(); current(); },
    check: () => { original?.check(); current(); },
  };
}

/** The ordinary restart may finish after its tool reports waiting_for_turn_end.
 * Transfer only that explicitly owned promise; it keeps the same authority and
 * the local restart's existing lifetime. Detached descendants find it closed.
 */
export function withRemoteManagementContinuation<T>(work: () => Promise<T>): Promise<T> {
  const scope = authority.getStore();
  if (!scope) return work();
  assertRemoteManagementAuthority();
  return runScope(scope.owner, work);
}

/** Only for an accepted native runtime's independent lifetime, or recording /
 * restoring an already observed effect. Request preparation and requested
 * mutations stay scoped. Creation still invokes its captured beforeCreate
 * fence; leaving the ambient context must never replace that native check.
 */
export function outsideRemoteManagementCall<T>(work: () => T): T {
  return authority.exit(work);
}
