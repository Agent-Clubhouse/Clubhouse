import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { GroupProject, GroupProjectMembership } from '../../shared/group-project-types';
import type { AnnexPeer } from '../../shared/types';
import { freshSavedPairing } from './annex-pairing-incarnation';
import {
  bindGroupCopy, bindMembershipChange, groupCopyActive, groupMemberActive, groupMemberBound,
  groupMemberInactive, keepInactiveMembers, personInLocalWindow, rebindGroupMember, switchOffMembersOf,
} from './group-project-bindings';
import { configurePairingBindings, PairingNotCurrentError, recordBound } from './pairing-bindings';
import { withSettingsSurface } from './settings-audit';

const self = Array(16).fill('aa').join(':');
const machine = Array(16).fill('bb').join(':');
const other = Array(16).fill('cc').join(':');
const member = `agent@${machine}`;
const at = '2026-01-01T00:00:00Z';
const group = 'gp_1';
const peers = new Map<string, AnnexPeer>();
const project: GroupProject = {
  id: group, name: 'Project', description: '', instructions: '', createdAt: at, metadata: {},
};

function pair(fingerprint: string) {
  peers.set(fingerprint, freshSavedPairing({
    fingerprint, alias: 'Peer', icon: '', color: '', pairedAt: at, lastSeen: at, publicKey: 'key', role: 'member',
  }));
}

function membership(...addresses: string[]): GroupProjectMembership {
  return {
    version: 1, autoJoin: false, excluded: [],
    explicit: addresses.map(address => ({ address, kind: 'durable', addedAt: at })),
  };
}

beforeEach(() => {
  pair(machine);
  pair(other);
  configurePairingBindings({
    self: () => self,
    peer: fingerprint => peers.get(fingerprint),
    approved: peer => !peer.networkPending,
    file: () => undefined,
  });
});

afterEach(() => {
  configurePairingBindings(undefined);
  peers.clear();
});

describe('group project bindings', () => {
  it('recognizes only a local UI action without an agent as the person', () => {
    expect(withSettingsSurface('ui', undefined, personInLocalWindow)).toBe(true);
    expect(withSettingsSurface('ui', 'agent', personInLocalWindow)).toBe(false);
    expect(withSettingsSurface('annex_desktop', undefined, personInLocalWindow)).toBe(false);
  });

  it('binds only new remote members, leaving local and existing rows alone', () => {
    const existing = `legacy@${machine}`;
    const local = `here@${self.toUpperCase()}`;
    bindMembershipChange(group, membership(existing), membership(existing, member, local, 'bare'));

    expect(groupMemberBound(group, member)).toBe(true);
    expect(groupMemberBound(group, existing)).toBe(false);
    for (const address of [local, 'bare']) {
      rebindGroupMember(group, address);
      expect(groupMemberActive(group, address)).toBe(true);
      expect(groupMemberInactive(group, address)).toBe(false);
      expect(groupMemberBound(group, address)).toBe(false);
    }
  });

  it('requires an explicit rebind after the pairing changes, even after removal and re-addition', () => {
    const current = membership(member);
    bindMembershipChange(group, membership(), current);
    expect(groupMemberActive(group, member)).toBe(true);
    expect(groupMemberInactive(group, member)).toBe(false);

    pair(machine);
    expect(groupMemberInactive(group, member)).toBe(true);
    bindMembershipChange(group, current, membership());
    bindMembershipChange(group, membership(), current);
    expect(groupMemberActive(group, member)).toBe(false);
    rebindGroupMember(group, member);
    expect(groupMemberActive(group, member)).toBe(true);
  });

  it('keeps the original binding when a temporarily unapproved member is removed', () => {
    const rows = membership(member);
    bindMembershipChange(group, membership(), rows);
    const peer = peers.get(machine)!;
    peer.networkPending = true;
    bindMembershipChange(group, rows, membership());
    expect(() => rebindGroupMember(group, member)).toThrow(PairingNotCurrentError);
    peer.networkPending = false;
    expect(groupMemberActive(group, member)).toBe(true);
  });

  it('remembers removal only for inactive legacy rows, even if the peer pairs later', () => {
    const retained = `retained@${machine}`;
    const active = `active@${other}`;
    peers.delete(machine);
    bindMembershipChange(group, membership(retained, member, active), membership(retained));
    pair(machine);
    expect(groupMemberBound(group, member)).toBe(true);
    expect(groupMemberInactive(group, member)).toBe(true);
    expect(groupMemberBound(group, retained)).toBe(false);
    expect(groupMemberBound(group, active)).toBe(false);
  });

  it('only switches off members of the departing computer in this group', () => {
    const second = `second@${machine}`;
    const elsewhere = `remote@${other}`;
    switchOffMembersOf(group, machine.toUpperCase(), membership(member, second, elsewhere));
    expect(groupMemberInactive(group, member)).toBe(true);
    expect(groupMemberInactive(group, second)).toBe(true);
    expect(groupMemberActive('gp_2', member)).toBe(true);
    expect(groupMemberActive(group, elsewhere)).toBe(true);
    // The persisted key must still match older ledgers. No row belongs to the wrong peer.
    expect(recordBound('group-member', `${group}\0${member}`, [machine])).toBe(true);
    expect(recordBound('group-member', `${group}\0${elsewhere}`, [machine])).toBe(false);
  });

  it.each(['explicit', 'excluded'] as const)('restores inactive %s edits while keeping other changes', (field) => {
    const current = membership(member, 'old');
    current.excluded.push({ address: member, excludedAt: at }, { address: 'old', excludedAt: at });
    switchOffMembersOf(group, machine, current);
    const next = membership('new', member);
    next.excluded.push({ address: 'new', excludedAt: at }, { address: member, excludedAt: at });
    next[field][1].name = 'changed';
    next.autoJoin = true;
    const expected = {
      ...membership('new', member), autoJoin: true,
      excluded: [{ address: 'new', excludedAt: at }, { address: member, excludedAt: at }],
    };
    expect(keepInactiveMembers(group, current, next)).toEqual(expected);
  });

  it('preserves the requested ordering when inactive rows are intact', () => {
    const current = membership(member);
    switchOffMembersOf(group, machine, current);
    const next = membership(member, 'local');
    expect(keepInactiveMembers(group, current, next)).toEqual(next);
  });

  it('binds a remote copy to the pairing at receipt', () => {
    const copy = { ...project, host: { machine } };
    bindGroupCopy(copy);
    expect(groupCopyActive(copy)).toBe(true);
    pair(machine);
    expect(groupCopyActive(copy)).toBe(false);
    bindGroupCopy(copy);
    expect(groupCopyActive(copy)).toBe(true);
  });

  it('keeps local and legacy copies usable without a remote pairing', () => {
    bindGroupCopy(project);
    expect(groupCopyActive(project)).toBe(true);
    expect(groupCopyActive({ ...project, host: { machine: self } })).toBe(true);
  });
});
