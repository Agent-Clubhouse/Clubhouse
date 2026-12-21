import { afterEach, beforeEach, expect, it, vi } from 'vitest';
const machine = 'aa:'.repeat(15) + 'aa';
const target = `worker@${machine}`;
const mocks = vi.hoisted(() => ({ satellite: vi.fn(), direction: vi.fn(), forward: vi.fn(), receipt: vi.fn(), network: vi.fn(), controller: vi.fn(), satellites: vi.fn(), peer: vi.fn(), identity: vi.fn() }));
vi.mock('../dispatcher-federation', () => ({ remoteFederationController: mocks.controller }));
vi.mock('../annex-client', () => ({ getSatellite: mocks.satellite, getSatellites: mocks.satellites }));
vi.mock('../annex-agent-calls', () => ({ isNetworkComputer: mocks.network, forwardPreparedAgentCall: mocks.forward, getDelivery: mocks.receipt }));
vi.mock('../annex-identity', () => ({ getIdentity: mocks.identity }));
vi.mock('../annex-peers', () => ({ getPeer: mocks.peer, peerNeedsPairing: () => false }));
vi.mock('../connection-grants-store', () => ({ getConnectionDirection: mocks.direction, connectionAuthority: mocks.direction }));
import { canonicalActionReference, remoteMessageRefusal, remoteSourceRefusal, subscribeRemoteActionEvents, sendRemoteActionMessage } from './remote-targets';
import { publishRemoteAgentEvent, resetForTests } from '../remote-agent-event-feed';
import { freshSavedPairing } from '../annex-pairing-incarnation';
import type { AnnexPeer } from '../../../shared/types';
import { DISPATCHER_PROJECT_ID } from '../../../shared/dispatcher-types';
import { createStepRunner, type StepDeps } from './steps';
import type { StepContext } from './engine';
const ctx: StepContext = { action: { id: 'a', name: 'test', owner: { kind: 'agent', agentId: 'owner' }, enabled: true, trigger: { kind: 'once', at: 1 }, steps: [], overlap: 'skip', createdAt: 0, updatedAt: 0 }, runId: 'r', stepIndex: 0, chain: ['a'] };
beforeEach(() => {
  vi.clearAllMocks();
  resetForTests();
  mocks.network.mockReturnValue(true);
  mocks.identity.mockReturnValue({ fingerprint: 'bb:'.repeat(15) + 'bb' });
  mocks.peer.mockReturnValue(freshSavedPairing({ fingerprint: machine, role: 'member', kind: 'desktop', publicKey: 'key', alias: 'Laptop', pairedAt: '', tlsCertificateFingerprint: 'pin' } as AnnexPeer));
  mocks.controller.mockReturnValue(undefined);
  mocks.satellites.mockImplementation(() => [{ fingerprint: machine, ...mocks.satellite() }]);
  mocks.satellite.mockReturnValue({ state: 'connected', alias: 'Laptop', snapshotReceipt: 'accepted', snapshot: { agents: { p: [{ id: 'worker', name: 'Worker', kind: 'durable' }] } } });
  mocks.direction.mockReturnValue({ link: true, disabledTools: [] });
  mocks.forward.mockImplementation(async (...args: unknown[]) => { (args[7] as (id: string) => void)('d1'); return { content: [{ type: 'text', text: 'Accepted' }] }; });
  mocks.receipt.mockReturnValue({ callId: 'd1', state: 'queued' });
});
it('canonicalizes renderer references', () => expect(canonicalActionReference(`remote||${machine}||worker`)).toBe(target));
it('accepts connected ordinary agents and refuses offline/unknown/Dispatcher targets', () => {
  expect(remoteMessageRefusal('owner', target)).toBeNull();
  mocks.satellite.mockReturnValueOnce({ state: 'disconnected' });
  expect(remoteMessageRefusal('owner', target)).toMatch(/offline/i);
  expect(remoteMessageRefusal('owner', `missing@${machine}`)).toMatch(/unknown/i);
  const sat = mocks.satellite(); sat.snapshot.dispatcher = { agent: { id: 'worker' } };
  expect(remoteMessageRefusal('owner', target)).toMatch(/Dispatcher/);
});
it('refuses a removed connection or disabled send_message tool', () => {
  mocks.direction.mockReturnValueOnce(undefined);
  expect(remoteMessageRefusal('owner', target)).toMatch(/connection/);
  mocks.direction.mockReturnValueOnce({ link: true, disabledTools: ['send_message'] });
  expect(remoteMessageRefusal('owner', target)).toMatch(/send_message/);
});
it('forwards as the real owner with identical run/step keys on retries and trusted causation', async () => {
  await sendRemoteActionMessage(target, 'hello', ctx);
  await sendRemoteActionMessage(target, 'hello', ctx);
  const first = mocks.forward.mock.calls[0];
  expect(first.slice(0, 4)).toEqual(['owner', target, 'Worker on Laptop', 'send_message']);
  expect(first[4]).toMatchObject({ message: 'hello', task_id: expect.any(String), idempotency_key: expect.any(String) });
  expect(mocks.forward.mock.calls[1][4]).toEqual(first[4]);
  expect(first[6]).toMatchObject({ rootId: expect.any(String), depth: 1 });
  await sendRemoteActionMessage(target, 'hello', { ...ctx, stepIndex: 1 });
  expect(mocks.forward.mock.calls[2][4].idempotency_key).not.toBe(first[4].idempotency_key);
});
it('branches before any local lifecycle/runtime lookup and retains a durable receipt', async () => {
  const forbidden = vi.fn(() => { throw new Error('local path'); });
  const runner = createStepRunner({ agentExists: forbidden, agentName: forbidden, isRunning: forbidden, wake: forbidden, remoteMessage: sendRemoteActionMessage } as unknown as StepDeps);
  expect(await runner.run({ kind: 'message', agentId: target, text: 'hello' }, ctx)).toMatchObject({ outcome: 'done', remoteDelivery: { callId: 'd1', state: 'queued' } });
  expect(forbidden).not.toHaveBeenCalled();
  expect(await runner.run({ kind: 'wake', agentId: target }, ctx)).toMatchObject({ outcome: 'failed', detail: expect.stringMatching(/message/) });
  expect(await runner.run({ kind: 'sleep', agentId: target }, ctx)).toMatchObject({ outcome: 'failed', detail: expect.stringMatching(/message/) });
});

it('preserves immediate delivered/refused/indeterminate receipt states without parsing result text', async () => {
  for (const state of ['delivered', 'refused', 'indeterminate'] as const) {
    mocks.receipt.mockReturnValueOnce({ callId: 'd1', state });
    const result = await sendRemoteActionMessage(target, 'hello', ctx);
    expect(result.remoteDelivery?.state).toBe(state);
    expect(result.outcome).toBe(state === 'delivered' ? 'done' : 'failed');
    if (state === 'delivered') expect(result.detail).toContain('accepted by the remote runtime');
  }
});
it('uses the Dispatcher identity and never substitutes it for user/group ownership', async () => {
  await sendRemoteActionMessage(target, 'hello', { ...ctx, action: { ...ctx.action, owner: { kind: 'dispatcher' } }, dispatcherAgentId: 'controller' });
  expect(mocks.forward.mock.calls[0][0]).toBe('controller');
  expect(await sendRemoteActionMessage(target, 'hello', { ...ctx, action: { ...ctx.action, owner: { kind: 'user' } } })).toMatchObject({ outcome: 'failed' });
  expect(mocks.forward).toHaveBeenCalledTimes(1);
});

it('keeps delivery keys distinct across actions and runs while preserving retry identity', async () => {
  await sendRemoteActionMessage(target, 'hello', ctx);
  await sendRemoteActionMessage(target, 'hello', { ...ctx, runId: 'another-run' });
  await sendRemoteActionMessage(target, 'hello', { ...ctx, action: { ...ctx.action, id: 'another-action' } });
  const keys = mocks.forward.mock.calls.map((call) => call[4].idempotency_key);
  expect(new Set(keys).size).toBe(3);
});

it.each([
  `worker@bogus`,
  `worker@${machine}@${machine}`,
  `missing@${machine}`,
  `Worker@${machine}`,
  `remote||${machine}||missing`,
])('refuses forged or ambiguous inventory reference %s', (reference) => {
  expect(remoteMessageRefusal('owner', canonicalActionReference(reference))).not.toBeNull();
});

it('canonicalizes machine case without changing case-sensitive agent identity', () => {
  expect(canonicalActionReference(`worker@${machine.toUpperCase()}`)).toBe(target);
  expect(canonicalActionReference(`remote||${machine.toUpperCase()}||worker`)).toBe(target);
  expect(remoteMessageRefusal('owner', canonicalActionReference(`worker@${machine.toUpperCase()}`))).toBeNull();
});

it.each([{ kind: 'user' }, { kind: 'app' }, { kind: 'group_project', groupProjectId: 'gp' }] as const)(
  'never borrows the Dispatcher identity for a $kind owner', async (owner) => {
    const result = await sendRemoteActionMessage(target, 'hello', {
      ...ctx, action: { ...ctx.action, owner }, dispatcherAgentId: 'controller',
    });
    expect(result.outcome).toBe('failed');
    expect(mocks.forward).not.toHaveBeenCalled();
  },
);


afterEach(() => { resetForTests(); vi.useRealTimers(); });
it('uses read authority independently of send_message and refuses absent or retired connections', () => {
  expect(remoteSourceRefusal('owner', target, 'agent.woke')).toBeNull();
  mocks.direction.mockReturnValue({ link: true, disabledTools: ['send_message'] });
  expect(remoteSourceRefusal('owner', target, 'agent.woke')).toBeNull();
  mocks.direction.mockReturnValue({ link: true, disabledTools: ['get_status'] });
  expect(remoteSourceRefusal('owner', target, 'agent.woke')).toContain('get_status');
  expect(remoteSourceRefusal(undefined, target, 'agent.woke')).toBeNull();
  mocks.direction.mockReturnValue({ disabledTools: ['get_status'], inactive: true });
  expect(remoteSourceRefusal('owner', target, 'agent.woke')).toContain('connection');
});
it('rejects unknown computers, private/non-durable inventory and both remote controller identities', () => {
  mocks.network.mockReturnValueOnce(false);
  expect(remoteSourceRefusal(undefined, target, 'agent.woke')).toContain('Annex Network');
  expect(remoteSourceRefusal(undefined, 'worker@bogus', 'agent.woke')).toContain('unknown');
  expect(remoteSourceRefusal(undefined, `private@${machine}`, 'agent.woke')).toContain('unknown');
  const sat = mocks.satellite();
  const worker = sat.snapshot.agents.p[0];
  worker.kind = 'quick';
  expect(remoteSourceRefusal(undefined, target, 'agent.woke')).toContain('durable');
  worker.kind = 'durable';
  worker.projectId = DISPATCHER_PROJECT_ID;
  expect(remoteSourceRefusal(undefined, target, 'agent.woke')).toContain('Dispatcher');
  delete worker.projectId;
  mocks.controller.mockReturnValue({ agentId: 'worker' });
  expect(remoteSourceRefusal(undefined, target, 'agent.woke')).toContain('controller');
  mocks.controller.mockReturnValue(undefined);
  sat.snapshot.dispatcher = { agent: { id: 'worker' } };
  expect(remoteSourceRefusal(undefined, target, 'agent.woke')).toContain('Dispatcher');
});
it('observes older-peer lifecycle snapshots through the shared feed with zero timers or reads', () => {
  vi.useFakeTimers();
  vi.setSystemTime(1000);
  const sat = mocks.satellite();
  sat.snapshot.agents.p[0].status = 'sleeping';
  const deliver = vi.fn(), state = vi.fn();
  const timers = vi.getTimerCount();
  const unsubscribe = subscribeRemoteActionEvents(deliver, state);
  expect(deliver).not.toHaveBeenCalled();
  expect(remoteSourceRefusal(undefined, target, 'agent.woke')).toBeNull();
  expect(remoteSourceRefusal(undefined, target, 'agent.idle')).toContain('Older peers');
  expect(remoteSourceRefusal(undefined, target, 'agent.turn_ended')).toContain('cannot supply');
  for (const kind of ['hook:event', 'permission:request', 'agent:completed', 'agent:woken', 'agent:status'] as const) publishRemoteAgentEvent(machine, kind, { agentId: 'worker', rawInput: 'private' });
  expect(deliver).not.toHaveBeenCalled();
  sat.snapshot.agents.p.push({ id: 'quick', kind: 'quick', status: 'running' });
  sat.snapshot.agents.p[0].status = 'running';
  publishRemoteAgentEvent(machine, 'snapshot');
  expect(deliver.mock.calls).toEqual([[{ type: 'agent.awake', agentId: target, at: 1000 }]]);
  publishRemoteAgentEvent(machine, 'snapshot');
  expect(deliver).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(timers);
  expect(mocks.forward).not.toHaveBeenCalled();
  unsubscribe();
  sat.snapshot.agents.p[0].status = 'sleeping';
  publishRemoteAgentEvent(machine, 'snapshot');
  expect(deliver).toHaveBeenCalledTimes(1);
});
it('uses supplied idle/waiting states and never turns a reconnect or truncated snapshot into deletion', () => {
  const sat = mocks.satellite();
  sat.snapshot.agents.p[0].status = 'running';
  sat.snapshot.agents.p[0].detailedStatus = { state: 'working' };
  const deliver = vi.fn(), state = vi.fn();
  const unsubscribe = subscribeRemoteActionEvents(deliver, state);
  expect(remoteSourceRefusal(undefined, target, 'agent.idle')).toBeNull();
  sat.snapshot.agents.p[0].detailedStatus.state = 'idle';
  publishRemoteAgentEvent(machine, 'snapshot');
  expect(state).toHaveBeenCalledWith(target, { status: 'running', detailed: 'idle' });
  sat.snapshot.agents.p[0].detailedStatus.state = 'needs_permission';
  publishRemoteAgentEvent(machine, 'snapshot');
  expect(state).toHaveBeenCalledWith(target, { status: 'running', detailed: 'needs_permission' });
  const agents = sat.snapshot.agents;
  sat.snapshot.agents = {};
  sat.snapshot.snapshotTruncated = { omitted: ['agents'] };
  publishRemoteAgentEvent(machine, 'snapshot');
  expect(deliver).not.toHaveBeenCalled();
  delete sat.snapshot.snapshotTruncated;
  publishRemoteAgentEvent(machine, 'snapshot');
  expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ type: 'agent.deleted', agentId: target }), expect.objectContaining({ target }));
  const witness = deliver.mock.calls[0][1];
  expect(remoteSourceRefusal(undefined, target, 'agent.deleted')).toContain('unknown');
  expect(remoteSourceRefusal(undefined, target, 'agent.deleted', witness)).toBeNull();
  deliver.mockClear();
  publishRemoteAgentEvent(machine, 'connection');
  sat.snapshot.agents = agents;
  publishRemoteAgentEvent(machine, 'snapshot');
  expect(deliver).not.toHaveBeenCalled();
  unsubscribe();
});

it('refuses retained pre-reconnect snapshots until the current stream accepts a new one', () => {
  const sat = mocks.satellite();
  delete sat.snapshotReceipt;
  expect(remoteSourceRefusal(undefined, target, 'agent.woke')).toContain('fresh snapshot');
  const deliver = vi.fn(), state = vi.fn();
  const unsubscribe = subscribeRemoteActionEvents(deliver, state);
  publishRemoteAgentEvent(machine, 'snapshot');
  expect(deliver).not.toHaveBeenCalled();
  sat.snapshotReceipt = 'current';
  publishRemoteAgentEvent(machine, 'snapshot');
  expect(deliver).not.toHaveBeenCalled();
  unsubscribe();
});

it('binds a witnessed deletion to its target, host identity and unchanged saved pairing', () => {
  const deliver = vi.fn();
  const unsubscribe = subscribeRemoteActionEvents(deliver, () => {});
  const sat = mocks.satellite();
  sat.snapshot.agents = {};
  publishRemoteAgentEvent(machine, 'snapshot');
  const witness = deliver.mock.calls[0][1];
  unsubscribe();
  const restarted = subscribeRemoteActionEvents(() => {}, () => {});
  expect(remoteSourceRefusal('owner', target, 'agent.deleted', witness)).toBeNull();
  expect(remoteSourceRefusal('owner', `never-seen@${machine}`, 'agent.deleted', witness)).toContain('unknown');
  expect(remoteSourceRefusal('owner', `never-seen@${machine}`, 'agent.deleted', { ...witness, target: `never-seen@${machine}` })).toContain('unknown');
  expect(remoteSourceRefusal('owner', target, 'agent.deleted')).toContain('unknown');
  expect(remoteSourceRefusal('owner', target, 'agent.woke', witness)).toContain('unknown');
  mocks.identity.mockReturnValue({ fingerprint: 'cc:'.repeat(15) + 'cc' });
  expect(remoteSourceRefusal('owner', target, 'agent.deleted', witness)).toContain('unknown');
  mocks.identity.mockReturnValue({ fingerprint: 'bb:'.repeat(15) + 'bb' });
  mocks.peer.mockReturnValue(freshSavedPairing(mocks.peer()));
  expect(remoteSourceRefusal('owner', target, 'agent.deleted', witness)).toContain('unknown');
  restarted();
});
it('does not witness deletion across a pairing change or for a quick/controller record', () => {
  const sat = mocks.satellite();
  sat.snapshot.agents.p.push({ id: 'quick', name: 'Quick', kind: 'quick' }, { id: 'controller', name: 'Controller', kind: 'durable', projectId: DISPATCHER_PROJECT_ID });
  const deliver = vi.fn();
  const unsubscribe = subscribeRemoteActionEvents(deliver, () => {});
  mocks.peer.mockReturnValue(freshSavedPairing(mocks.peer()));
  sat.snapshot.agents = {};
  publishRemoteAgentEvent(machine, 'snapshot');
  expect(deliver).not.toHaveBeenCalled();
  unsubscribe();
});


it.each(['reappeared', 'new-pairing', 'incomplete'] as const)('never falls back to a present durable target for a %s deletion witness', (change) => {
  const sat = mocks.satellite();
  const worker = sat.snapshot.agents.p[0];
  const deliver = vi.fn();
  const unsubscribe = subscribeRemoteActionEvents(deliver, () => {});
  sat.snapshot.agents = {};
  publishRemoteAgentEvent(machine, 'snapshot');
  const witness = deliver.mock.calls[0][1];
  unsubscribe();
  sat.snapshot.agents = { p: [worker] };
  if (change === 'new-pairing') mocks.peer.mockReturnValue(freshSavedPairing(mocks.peer()));
  if (change === 'incomplete') sat.snapshot.snapshotTruncated = { omitted: ['quickAgents'] };
  expect(remoteSourceRefusal('owner', target, 'agent.deleted', witness)).not.toBeNull();
  expect(remoteSourceRefusal('owner', target, 'agent.deleted')).toBeNull();
});
