import { removeTestTempDirSync } from '../../../test/temp-dir';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ base: '', machine: Array(16).fill('ab').join(':'), quick: false, onAuth: undefined as ((id: string) => void) | undefined }));
vi.mock('electron', () => ({ app: { getPath: () => state.base } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./project-store', () => ({ list: vi.fn(async () => [{ id: 'p', path: 'project', name: 'Project' }]) }));
vi.mock('./agent-registry', () => ({ agentRegistry: { getAllRegistrations: () => new Map(state.quick ? [['quick', {}]] : []), get: (id: string) => id === 'quick' && state.quick ? {} : undefined, onAuthChange: (listener: (id: string) => void) => { state.onAuth = listener; return () => { state.onAuth = undefined; }; } } }));
vi.mock('./clubhouse-mcp/mcp-call-gate', () => ({ mcpCallerKind: (id: string) => id === 'quick' && state.quick ? 'quick' : undefined }));
vi.mock('./agent-config', () => ({ listDurable: vi.fn(async () => [{ id: 'a', name: 'Alpha' }, { id: 'b', name: 'Beta' }]) }));
vi.mock('./dispatcher/dispatcher-service', () => ({ getDispatcherState: () => ({ config: { id: 'd', name: 'Navi' }, agentId: 'd', chatAgentId: 'chat' }) }));
vi.mock('./annex-peers', () => ({ listPeers: () => [{ fingerprint: state.machine, role: 'member', kind: 'desktop', alias: 'Studio', pairingId: 'pair' }] }));
vi.mock('./dispatcher-federation', () => ({ remoteFederationController: () => ({ agentId: 'remote-work', name: 'Dispatcher controller', enabled: true }) }));
vi.mock('./annex-identity', () => ({ getIdentity: () => null }));
vi.mock('./annex-agent-calls', () => ({ rememberRemoteAgentName: vi.fn() }));
vi.mock('./annex-client', () => ({ canReachMachine: () => false }));
vi.mock('./group-project-registry', () => ({ groupProjectRegistry: { list: async () => [{ id: 'g', name: 'Group' }, { id: 'rec', name: 'Record' }] } }));
// 'rec' takes its members from its membership record (#3357); 'g' still uses wires.
const membership = vi.hoisted(() => ({ addMember: vi.fn(async () => undefined), excludeMember: vi.fn(async () => undefined) }));
vi.mock('./group-project-membership', () => ({
  isMembershipManaged: async (id: string) => id === 'rec', addMember: membership.addMember, excludeMember: membership.excludeMember,
}));
vi.mock('./managed-group-projects', () => ({
  withoutManagedMembers: async <T extends { targetKind: string; targetId: string }>(b: T[]) => b.filter((x) => x.targetId !== 'rec'),
}));
vi.mock('./clubhouse-mcp/binding-manager', () => ({ bindingManager: { getBindingsForAgent: () => [], getAllBindings: () => [] } }));
vi.mock('./connection-grants', () => ({ bindingTargetOf: (end: { agentId: string; machineId?: string }) => end.machineId ? `${end.agentId}@${end.machineId}` : end.agentId, connectionEnd: (id: string) => { const [agentId, machineId] = id.split('@'); return { agentId, ...(machineId && { machineId }) }; } }));
vi.mock('./persisted-bindings', () => ({ claimSourceBinding: () => 'created', clearBindingRemovedByUser: vi.fn(), collectSourcesByPair: async () => ({ bySource: new Map(), failed: [] }), registerPersistedBindingSource: vi.fn(() => () => {}), onBindingRemovedByUser: () => () => {}, rebuildPersistedBindings: vi.fn() }));

import { addCardConnection, cardConnectionSource, listConnectionPickerTargets, rememberConnectionSnapshot, removeCardConnection, startCardConnections } from './connection-card';
import { ConnectionsAuthorizationRevokedError } from './connection-auth-fence';
import { getConnectionDirection, putConnectionDirection } from './connection-grants-store';
import * as agentConfig from './agent-config';
import { localToolsFromAllow } from '../../shared/connection-grants';
import { resetAllSettingsStoresForTests } from './settings-store';

beforeEach(() => { state.quick = false; state.onAuth = undefined; state.base = fs.mkdtempSync(path.join(os.tmpdir(), 'connection-card-')); resetAllSettingsStoresForTests(); });
afterEach(() => { removeTestTempDirSync(state.base); });

it('remembers authenticated remote agents offline, and restores card connections and group membership', async () => {
  await rememberConnectionSnapshot(state.machine, { projects: [{ id: 'remote', name: 'Remote project' }], agents: { remote: [{ id: 'c', name: 'Gamma', kind: 'durable' }] }, dispatcher: { agent: { id: 'rd', name: 'Remote dispatcher' } } });
  expect((await listConnectionPickerTargets('a')).targets).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'c', online: false, project: 'Remote project' }), expect.objectContaining({ id: 'rd', kind: 'dispatcher' }), expect.objectContaining({ id: 'remote-work', controllerOf: 'rd' })]));
  await addCardConnection({ agentId: 'a', targetId: 'b', targetKind: 'agent', twoWay: true, allow: ['wake_agent'], allowBack: [] });
  await addCardConnection({ agentId: 'a', targetId: 'g', targetKind: 'group-project', twoWay: false, allow: [], allowBack: [] });
  resetAllSettingsStoresForTests();
  expect(getConnectionDirection({ agentId: 'a' }, { agentId: 'b' })?.cardLink).toBeDefined();
  expect(await cardConnectionSource.collect()).toEqual(expect.arrayContaining([expect.objectContaining({ agentId: 'a', targetId: 'b' }), expect.objectContaining({ agentId: 'b', targetId: 'a' }), expect.objectContaining({ agentId: 'a', targetId: 'g', targetKind: 'group-project' })]));
  await removeCardConnection('a', 'g');
  expect(await cardConnectionSource.collect()).not.toEqual(expect.arrayContaining([expect.objectContaining({ targetId: 'g' })]));
});

it('lists one visible Dispatcher and its diagnostic controller, keeping the controller endpoint', async () => {
  const { targets } = await listConnectionPickerTargets('a');
  expect(targets).toContainEqual({ id: 'chat', name: 'Navi', kind: 'dispatcher', routeId: 'd' });
  expect(targets).toContainEqual({ id: 'd', name: 'Dispatcher controller', kind: 'agent', controllerOf: 'chat' });
  expect((await listConnectionPickerTargets('d')).targets.some((target) => target.id === 'chat')).toBe(false);
  expect((await listConnectionPickerTargets('chat')).targets.some((target) => target.id === 'd')).toBe(false);
  await addCardConnection({ agentId: 'a', targetId: 'chat', targetKind: 'dispatcher', twoWay: false, allow: ['send_message'], allowBack: [] });
  expect(getConnectionDirection({ agentId: 'a' }, { agentId: 'd' })?.cardLink).toBeDefined();
  expect(getConnectionDirection({ agentId: 'a' }, { agentId: 'chat' })).toBeUndefined();
  await addCardConnection({ agentId: 'chat', targetId: 'b', targetKind: 'agent', twoWay: false, allow: ['send_message'], allowBack: [] });
  expect(getConnectionDirection({ agentId: 'd' }, { agentId: 'b' })?.cardLink).toBeDefined();
  expect(getConnectionDirection({ agentId: 'chat' }, { agentId: 'b' })).toBeUndefined();
});

it('creates Dispatcher and offline remote directions with the requested switches and refuses unknown targets', async () => {
  await rememberConnectionSnapshot(state.machine, { projects: [{ id: 'p', name: 'Remote' }], agents: { p: [{ id: 'c', name: 'Gamma', kind: 'durable' }] }, dispatcher: { agent: { id: 'rd', name: 'Remote dispatcher' } } });
  await addCardConnection({ agentId: 'a', targetId: 'chat', targetKind: 'dispatcher', twoWay: false, allow: ['wake_agent'], allowBack: [] });
  expect(getConnectionDirection({ agentId: 'a' }, { agentId: 'd' })).toMatchObject({ cardLink: expect.anything(), enabledTools: ['wake_agent'] });
  expect(getConnectionDirection({ agentId: 'd' }, { agentId: 'a' })).toBeUndefined();
  await addCardConnection({ agentId: 'a', targetId: 'rd', targetKind: 'dispatcher', machineId: state.machine, twoWay: true, allow: ['send_message'], allowBack: ['wake_agent'] });
  expect(getConnectionDirection({ agentId: 'a' }, { agentId: 'rd', machineId: state.machine })).toMatchObject({ cardLink: expect.anything(), disabledTools: expect.arrayContaining(['clear_agent', 'wake_agent']) });
  expect(getConnectionDirection({ agentId: 'rd', machineId: state.machine }, { agentId: 'a' })).toMatchObject({ cardLink: expect.anything(), disabledTools: expect.not.arrayContaining(['wake_agent']) });
  await expect(addCardConnection({ agentId: 'a', targetId: 'missing', targetKind: 'agent', machineId: state.machine, twoWay: false, allow: [], allowBack: [] })).rejects.toThrow('directory');
});


it('lets a live quick agent start a connection and removes it when the agent ends', async () => {
  state.quick = true;
  const stop = startCardConnections();
  try {
    expect((await listConnectionPickerTargets('a')).targets.some((target) => target.id === 'quick')).toBe(false);
    await addCardConnection({ agentId: 'quick', targetId: 'b', targetKind: 'agent', twoWay: true, allow: ['wake_agent'], allowBack: [] });
    expect(await cardConnectionSource.collect()).toEqual(expect.arrayContaining([expect.objectContaining({ agentId: 'quick', targetId: 'b' })]));
    state.quick = false;
    state.onAuth?.('quick');
    await vi.waitFor(() => {
      expect(getConnectionDirection({ agentId: 'quick' }, { agentId: 'b' })?.cardLink).toBeUndefined();
      expect(getConnectionDirection({ agentId: 'b' }, { agentId: 'quick' })?.cardLink).toBeUndefined();
    });
  } finally { stop(); }
});

it('joins and leaves a record-managed group project through its membership record (#3357)', async () => {
  await addCardConnection({ agentId: 'a', targetId: 'rec', targetKind: 'group-project', twoWay: false, allow: [], allowBack: [] });
  expect(membership.addMember).toHaveBeenCalledWith('rec', 'a');
  expect(await cardConnectionSource.collect()).not.toEqual(expect.arrayContaining([expect.objectContaining({ targetId: 'rec' })]));
  await removeCardConnection('a', 'rec');
  expect(membership.excludeMember).toHaveBeenCalledWith('rec', 'a');
});

it.each([false, true])('preserves each stored tool-only direction unknown switches at Connect, twoWay=%s', async twoWay => {
  const from = { agentId: 'a' }, to = { agentId: 'b' };
  const timestamp = '2026-01-01T00:00:00.000Z';
  const historical = [{ agentId: 'maker', machineId: state.machine, createdAt: timestamp, removedAt: timestamp }];
  await putConnectionDirection({ from, to, disabledTools: ['send_message', 'future_denied_forward'], enabledTools: ['future_allowed_forward'], agentLinks: historical, updatedAt: timestamp });
  await putConnectionDirection({ from: to, to: from, disabledTools: ['get_status', 'future_denied_reverse'], enabledTools: ['wake_agent', 'future_allowed_reverse'], updatedAt: timestamp });
  const unrelated = { from, to: { agentId: 'unrelated' }, disabledTools: ['future_denied_unrelated'], enabledTools: ['future_allowed_unrelated'], link: { createdAt: timestamp }, updatedAt: timestamp };
  await putConnectionDirection(unrelated);
  const reverseBefore = structuredClone(getConnectionDirection(to, from));
  const unrelatedBefore = structuredClone(getConnectionDirection(from, unrelated.to));
  const allow = ['get_status', 'wake_agent'], allowBack = ['send_message'];
  await addCardConnection({ agentId: 'a', targetId: 'b', targetKind: 'agent', twoWay, allow, allowBack: twoWay ? allowBack : [] });
  const forward = getConnectionDirection(from, to)!;
  expect(forward.disabledTools).toEqual([...localToolsFromAllow(allow).disabledTools, 'future_denied_forward']);
  expect(forward.enabledTools).toEqual(['wake_agent', 'future_allowed_forward']);
  expect(forward.cardLink).toBeDefined(); expect(forward.agentLinks).toEqual(historical);
  if (twoWay) {
    const reverse = getConnectionDirection(to, from)!;
    expect(reverse.disabledTools).toEqual([...localToolsFromAllow(allowBack).disabledTools, 'future_denied_reverse']);
    expect(reverse.enabledTools).toEqual(['future_allowed_reverse']); expect(reverse.cardLink).toBeDefined();
  } else expect(getConnectionDirection(to, from)).toEqual(reverseBefore);
  expect(getConnectionDirection(from, unrelated.to)).toEqual(unrelatedBefore);
});

it('separates #4066 ordinary-agent restriction from commit preconditions and blocks writes on mid-read revocation (#4664)', async () => {
  await rememberConnectionSnapshot(state.machine, {
    projects: [{ id: 'p', name: 'Remote' }],
    agents: { p: [{ id: 'c', name: 'Gamma', kind: 'durable' }] },
  });
  let authorized = true;
  const precondition = {
    prepare: async () => { if (!authorized) throw new ConnectionsAuthorizationRevokedError(); },
    check: () => { if (!authorized) throw new ConnectionsAuthorizationRevokedError(); },
  };

  // #4066 callers explicitly opt into ordinary-agent / card-direction restrictions.
  await expect(addCardConnection(
    { agentId: 'a', targetId: 'g', targetKind: 'group-project', twoWay: false, allow: [], allowBack: [] },
    precondition,
    { restrictToOrdinaryAgents: true },
  )).rejects.toThrow('ordinary agents on its host only');
  await expect(addCardConnection(
    { agentId: 'a', targetId: 'c', targetKind: 'agent', machineId: state.machine, twoWay: false, allow: [], allowBack: [] },
    precondition,
    { restrictToOrdinaryAgents: true },
  )).rejects.toThrow('ordinary agents on its host only');

  // #4664 remote parity passes a precondition without that restriction and succeeds for group-project and cross-computer targets.
  await addCardConnection(
    { agentId: 'a', targetId: 'g', targetKind: 'group-project', twoWay: false, allow: [], allowBack: [] },
    precondition,
  );
  await addCardConnection(
    { agentId: 'a', targetId: 'c', targetKind: 'agent', machineId: state.machine, twoWay: false, allow: ['send_message'], allowBack: [] },
    precondition,
  );
  expect(getConnectionDirection({ agentId: 'a' }, { agentId: 'c', machineId: state.machine })?.cardLink).toBeDefined();
  await expect(removeCardConnection('a', 'g', precondition, { restrictToCardDirections: true }))
    .rejects.toThrow('personal card source changed');
  await removeCardConnection('a', 'g', precondition);
  expect(await cardConnectionSource.collect()).not.toEqual(expect.arrayContaining([expect.objectContaining({ targetId: 'g' })]));

  // Revocation firing inside addCardConnection's own async read prevents any store write.
  vi.mocked(agentConfig.listDurable).mockImplementationOnce(async () => {
    authorized = false;
    return [{ id: 'a', name: 'Alpha' }, { id: 'b', name: 'Beta' }] as never;
  });
  await expect(addCardConnection(
    { agentId: 'a', targetId: 'b', targetKind: 'agent', twoWay: false, allow: ['send_message'], allowBack: [] },
    precondition,
  )).rejects.toThrow(ConnectionsAuthorizationRevokedError);
  expect(getConnectionDirection({ agentId: 'a' }, { agentId: 'b' })).toBeUndefined();
});

it('finishes in-memory follow-through (clearBindingRemovedByUser and rebuildPersistedBindings) if revocation fires after commit (#4664)', async () => {
  const persisted = await import('./persisted-bindings');
  vi.mocked(persisted.clearBindingRemovedByUser).mockClear();
  vi.mocked(persisted.rebuildPersistedBindings).mockClear();

  let authorized = true;
  let committed = false;
  const precondition = {
    prepare: async () => { if (!authorized) throw new ConnectionsAuthorizationRevokedError(); },
    check: () => { if (!authorized) throw new ConnectionsAuthorizationRevokedError(); },
    committed: () => {
      committed = true;
      authorized = false;
    },
  };

  await addCardConnection(
    { agentId: 'a', targetId: 'b', targetKind: 'agent', twoWay: false, allow: ['send_message'], allowBack: [] },
    precondition,
  );
  expect(committed).toBe(true);
  expect(getConnectionDirection({ agentId: 'a' }, { agentId: 'b' })?.cardLink).toBeDefined();
  expect(persisted.clearBindingRemovedByUser).toHaveBeenCalledWith('a', 'b');
  expect(persisted.rebuildPersistedBindings).toHaveBeenCalledTimes(1);

  authorized = true;
  committed = false;
  await removeCardConnection('a', 'b', precondition);
  expect(committed).toBe(true);
  expect(getConnectionDirection({ agentId: 'a' }, { agentId: 'b' })?.cardLink).toBeUndefined();
  expect(persisted.rebuildPersistedBindings).toHaveBeenCalledTimes(2);
});
