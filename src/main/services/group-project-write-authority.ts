/** Original main-owned group write admission. Never serialized or accepted from a request body. */
import { AsyncLocalStorage } from 'async_hooks';
import type { SettingsCommitPrecondition } from './settings-store';
import type { GroupProjectMembership } from '../../shared/group-project-types';

export interface GroupWriteAuthority {
  /** Original effective pairing and host incarnation, derived by the authenticated route. */
  key: string;
  assertOperation(): void;
  /** This HTTP/control request, separate from the operation retained across human review. */
  assertRequest(): void;
  /** Host-derived identity fence for verified privilege-reducing departure cleanup only. */
  assertDepartureIdentity?(): void;
}

export interface GroupWriteScope {
  groupProjectId: string;
  check(): void;
  effects: Set<string>;
  active: boolean;
  targetPrepared?: boolean;
  /** Main-only, one newly allocated native group; never a wire-supplied identity. */
  creation?: {
    published: boolean;
    notifications: Array<() => void>;
    /** Main-owned receipts for this new group's membership source, recorded before claim observers. */
    provisionalMembershipClaims?: Set<string>;
  };
  bindMembership?(membership: GroupProjectMembership, address: string): void;
  membershipChanged?(membership: GroupProjectMembership): void;
  confirmDepartures?(addresses: readonly string[], membership: GroupProjectMembership): void;
  departureCheck?(address: string): void;
}

const writes = new AsyncLocalStorage<GroupWriteScope>();
export function withoutGroupWriteScope<T>(run: () => T): T { return writes.exit(run); }

export function withGroupWriteScope<T>(scope: GroupWriteScope, run: () => Promise<T>): Promise<T> {
  return writes.run(scope, async () => {
    try { scope.check(); return await run(); }
    finally { scope.active = false; }
  });
}

export function currentGroupWriteScope(id: string): GroupWriteScope | undefined {
  const scope = writes.getStore();
  if (!scope) return undefined;
  if (!scope.active) throw new Error('The original group write scope is retired.');
  if (scope.creation && !scope.groupProjectId) return undefined;
  if (scope.groupProjectId !== id) throw new Error('The original group write does not authorize another target.');
  return scope;
}

export function assertGroupWriteCurrent(id: string): void { currentGroupWriteScope(id)?.check(); }

/** Called after preparation, immediately before a native change can become observable. */
export function beforeGroupWriteEffect(id: string, effect: string): void {
  const scope = currentGroupWriteScope(id);
  if (!scope) return;
  scope.check();
  // An admitted filesystem syscall can settle after its authority changes.
  // Retain uncertainty rather than claiming a subsequent error rolled it back.
  scope.effects.add(effect);
}

export function groupWritePrecondition(id: string, effect: string): SettingsCommitPrecondition | undefined {
  const scope = currentGroupWriteScope(id);
  if (!scope) return undefined;
  const check = () => {
    if (!scope.active || scope.groupProjectId !== id) throw new Error('The original group write scope is retired.');
    scope.check(); scope.effects.add(effect);
  };
  return { prepare: async () => { if (!scope.active) throw new Error('The original group write scope is retired.'); scope.check(); }, check };
}

/** Bind creation authority exactly once to the host-generated id. */
export function bindGroupCreation(id: string): GroupWriteScope | undefined {
  const scope = writes.getStore();
  if (!scope) return undefined;
  if (!scope.active || !scope.creation || scope.groupProjectId) throw new Error('The original group creation scope is unavailable.');
  scope.check(); scope.groupProjectId = id; return scope;
}
export function ownsGroupCreation(id: string): boolean {
  const scope = writes.getStore();
  return !!scope?.active && !!scope.creation && scope.groupProjectId === id;
}
export function deferGroupCreationNotification(id: string, notify: () => void): boolean {
  const scope = writes.getStore();
  if (!scope?.creation || scope.groupProjectId !== id || scope.creation.published) return false;
  scope.check(); scope.creation.notifications.push(notify); return true;
}

/** Only Off on an actually departed address can use the independent identity fence. */
export function departedRoleRevocationPrecondition(id: string, address: string): SettingsCommitPrecondition | undefined {
  const scope = currentGroupWriteScope(id);
  if (!scope?.departureCheck) return undefined;
  const check = () => {
    if (currentGroupWriteScope(id) !== scope) throw new Error('The departure cleanup scope changed.');
    scope.departureCheck!(address);
    scope.effects.add('role-cleanup');
  };
  // The host callback refuses unverified departures; callers cannot mint one from args.
  try { scope.departureCheck(address); } catch { /* telemetry-exempt: an unverified departure is refused by returning no cleanup */ return undefined; }
  return { prepare: async () => { check(); }, check };
}
