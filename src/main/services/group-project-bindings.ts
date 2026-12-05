/**
 * Group-project records that name another computer, bound to the pairing they
 * were made or received under (see pairing-bindings). A pairing that ends
 * leaves them saved and shown, but they stop acting.
 */
import { parseAgentAddress } from '../../shared/agent-address';
import type { GroupProject, GroupProjectMembership } from '../../shared/group-project-types';
import { currentSettingsOrigin } from './settings-audit';
import { bindCreatedRecords, rebindRecord, recordActive, recordBound, remotePeers, switchOffRecords } from './pairing-bindings';

const memberKey = (groupProjectId: string, address: string) => `${groupProjectId}\0${address}`;
const remoteMachine = (address: string): string | undefined => remotePeers([parseAgentAddress(address).machine])[0];

/** A member on another computer, on the host's record. A member on the host itself is always active here. */
export function groupMemberActive(groupProjectId: string, address: string): boolean {
  const machine = remoteMachine(address);
  return !machine || recordActive('group-member', memberKey(groupProjectId, address), [machine]);
}

/** A person acting in a window on this computer: the only one who may turn a switched-off member back on, or remove it. */
export function personInLocalWindow(): boolean {
  const origin = currentSettingsOrigin();
  return origin.surface === 'ui' && !origin.actorId;
}

/** A member on another computer that is switched off now. A member on the host itself never is. */
export function groupMemberInactive(groupProjectId: string, address: string): boolean {
  return !!remoteMachine(address) && !groupMemberActive(groupProjectId, address);
}

/** Whether a member on another computer already has a binding, active or not: re-adding it never turns it on. */
export function groupMemberBound(groupProjectId: string, address: string): boolean {
  const machine = remoteMachine(address);
  return !!machine && recordBound('group-member', memberKey(groupProjectId, address), [machine]);
}

/**
 * Switched-off members on other computers are never removed or changed by a
 * write that isn't a person's own, in a window on this computer: their rows
 * stay exactly as saved, and so does their exclusion.
 */
export function keepInactiveMembers(groupProjectId: string, current: GroupProjectMembership, next: GroupProjectMembership): GroupProjectMembership {
  const inactive = current.explicit.filter((e) => groupMemberInactive(groupProjectId, e.address));
  if (inactive.length === 0) return next;
  const held = new Set(inactive.map((e) => e.address));
  const rows = <T extends { address: string }>(list: readonly T[]) => JSON.stringify(list.filter((e) => held.has(e.address)));
  // Left exactly as saved: nothing to restore, and the write keeps its own order.
  if (rows(next.explicit) === rows(current.explicit) && rows(next.excluded) === rows(current.excluded)) return next;
  return {
    ...next,
    explicit: [...next.explicit.filter((e) => !held.has(e.address)), ...current.explicit.filter((e) => held.has(e.address))],
    excluded: [...next.excluded.filter((x) => !held.has(x.address)), ...current.excluded.filter((x) => held.has(x.address))],
  };
}

/**
 * Bind members on other computers that `next` adds to the pairing with them now.
 * Only rows new to the record are bound, and a member that already has a
 * binding keeps it. A switched-off row a person removes keeps a switched-off
 * binding, so adding it again later doesn't turn it back on.
 */
export function bindMembershipChange(groupProjectId: string, current: GroupProjectMembership, next: GroupProjectMembership): void {
  const was = new Set(current.explicit.map((e) => e.address));
  const now = new Set(next.explicit.map((e) => e.address));
  const removed = current.explicit.filter((e) => !now.has(e.address) && groupMemberInactive(groupProjectId, e.address))
    .map((e) => ({ key: memberKey(groupProjectId, e.address), peers: [remoteMachine(e.address)!] }));
  switchOffRecords('group-member', removed, { keepExisting: true });
  const created = next.explicit.filter((e) => !was.has(e.address) && remoteMachine(e.address))
    .map((e) => ({ key: memberKey(groupProjectId, e.address), peers: [remoteMachine(e.address)!] }));
  bindCreatedRecords('group-member', created, { keepExisting: true });
}

/** A computer left the network: its members on the host's record stay listed, switched off until a person adds them again. */
export function switchOffMembersOf(groupProjectId: string, machine: string, membership: GroupProjectMembership): void {
  const fp = machine.toLowerCase();
  switchOffRecords('group-member', membership.explicit.filter((e) => remoteMachine(e.address) === fp)
    .map((e) => ({ key: memberKey(groupProjectId, e.address), peers: [fp] })));
}

/** A person turns a member on another computer back on: bound to the pairing with that computer now. */
export function rebindGroupMember(groupProjectId: string, address: string): void {
  const machine = remoteMachine(address);
  if (machine) rebindRecord('group-member', memberKey(groupProjectId, address), [machine]);
}

/** A copy of a group project hosted on another computer, bound each time the host sends it. */
export function bindGroupCopy(record: GroupProject): void {
  bindCreatedRecords('group-copy', [{ key: record.id, peers: remotePeers([record.host?.machine]) }]);
}

export function groupCopyActive(record: GroupProject): boolean {
  return recordActive('group-copy', record.id, remotePeers([record.host?.machine]));
}
