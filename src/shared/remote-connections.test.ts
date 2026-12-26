import { describe, expect, it } from 'vitest';
import type { AgentAddress, ConnectionDirection } from './connection-grants';
import { remoteConnections } from './remote-connections';

const machine = 'ab:cd:ef:01:23:45:67:89:ab:cd:ef:01:23:45:67:89';
const local = { agentId: 'me' };
const peer = { agentId: 'Peer', machineId: machine.toUpperCase() };
const row = { agentId: 'Peer', machine, address: `Peer@${machine}` };
const createdAt = '2026-01-01T00:00:00Z';
const link = { createdAt };
const agentLink = { ...link, agentId: 'creator', machineId: machine };
const removed = { ...agentLink, agentId: 'former', removedAt: '2026-01-02T00:00:00Z' };

function grant(from: AgentAddress, to: AgentAddress): ConnectionDirection {
  return { from, to, updatedAt: createdAt, disabledTools: [] };
}

const outgoing = { ...grant(local, peer), link };
const incoming = { ...grant({ ...peer, machineId: machine }, local), cardLink: link };

describe('remoteConnections', () => {
  it('skips directions without a live source, including removal tombstones', () => {
    const bare = grant(local, peer);
    expect(remoteConnections([bare, { ...bare, agentLinks: [removed] }], local.agentId)).toStrictEqual([]);
    expect(remoteConnections([{ ...bare, agentLinks: [removed, agentLink] }], local.agentId))
      .toStrictEqual([{ ...row, direction: 'to' }]);
  });

  it('requires the requested agent at the local end and a remote opposite end', () => {
    const other = { agentId: 'other' };
    const remote = { ...local, machineId: machine.replace('ab', 'ff') };
    const grants = [
      grant(local, other), grant(other, local),
      grant(remote, peer), grant(peer, remote),
      grant(other, peer), grant(peer, other),
    ].map(direction => ({ ...direction, link }));
    expect(remoteConnections(grants, local.agentId)).toStrictEqual([]);
  });

  it.each([
    { grants: [outgoing], direction: 'to' },
    { grants: [incoming], direction: 'from' },
    { grants: [outgoing, outgoing], direction: 'to' },
    { grants: [incoming, incoming], direction: 'from' },
    { grants: [outgoing, incoming], direction: 'two-way' },
    { grants: [incoming, outgoing], direction: 'two-way' },
    { grants: [outgoing, incoming, outgoing], direction: 'two-way' },
  ])('merges matching machine addresses into one $direction row (case %#)', ({ grants, direction }) => {
    expect(remoteConnections(grants, local.agentId)).toStrictEqual([{ ...row, direction }]);
  });

  it('omits inactive even for an explicit false in input data', () => {
    // The typed reader normally emits only true or omission.
    const active = { ...outgoing, inactive: false };
    expect(remoteConnections([active as ConnectionDirection], local.agentId)).toStrictEqual([{ ...row, direction: 'to' }]);
  });

  it('preserves inactivity from either direction', () => {
    for (const grants of [
      [{ ...outgoing, inactive: true }, incoming],
      [outgoing, { ...incoming, inactive: true }],
    ] as const) {
      expect(remoteConnections(grants, local.agentId)).toStrictEqual([{ ...row, direction: 'two-way', inactive: true }]);
    }
  });

  it('keeps different agents and different machines in separate rows', () => {
    const otherMachine = machine.replace('ab', '01');
    const grants = [
      outgoing,
      { ...incoming, from: { agentId: 'Other', machineId: machine } },
      { ...outgoing, to: { ...peer, machineId: otherMachine } },
    ];
    expect(remoteConnections(grants, local.agentId)).toStrictEqual([
      { ...row, direction: 'to' },
      { agentId: 'Other', machine, address: `Other@${machine}`, direction: 'from' },
      { ...row, machine: otherMachine, address: `Peer@${otherMachine}`, direction: 'to' },
    ]);
  });
});
