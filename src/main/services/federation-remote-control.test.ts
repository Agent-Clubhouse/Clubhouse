/** #4011: the receiving Dispatcher's own bound sleep and provider controls for another computer's Dispatcher, and Ask-first classification. */
import { beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  call: vi.fn(), refusal: undefined as string | undefined, outcomes: [] as string[],
  bindings: [] as Array<Record<string, unknown>>, controller: 'sender-controller' as string | undefined, publication: true,
  grantRevision: 'r1', agents: new Map<string, { nonce?: string }>(),
}));
vi.mock('./clubhouse-mcp/tool-registry', () => ({
  callTool: state.call, runAgentToolForRemoteCaller: vi.fn(), refusalReasonOf: () => state.refusal,
  buildToolName: (binding: { targetId: string }, suffix: string) => `clubhouse__${binding.targetId}__${suffix}`,
}));
vi.mock('./clubhouse-mcp/binding-manager', () => ({ bindingManager: { getBindingsForAgent: () => state.bindings } }));
vi.mock('./clubhouse-mcp/ask-outcome-observer', () => ({ observeAskOutcomes: async (run: () => Promise<unknown>) => ({ value: await run(), outcomes: state.outcomes }) }));
vi.mock('./clubhouse-mcp/grant-check', () => ({
  callerGrants: () => [],
  connectionToolOff: (connection: { disabledTools?: readonly string[] } | undefined, tool: string) => !!connection?.disabledTools?.includes(tool),
  dispatcherControlOff: (connection: { disabledTools?: readonly string[] } | undefined, tool: string) => !!connection?.disabledTools?.some((off) => off === tool || off === 'sleep_agent'),
}));
vi.mock('./agent-grants-store', () => ({ getAgentGrantRevision: () => state.grantRevision }));
vi.mock('./agent-registry', () => ({ agentRegistry: { onAuthChange: () => () => {}, get: (id: string) => state.agents.get(id) } }));
vi.mock('./agent-runtime', () => ({ getAgentRuntime: vi.fn() }));
vi.mock('./dispatcher-federation-context', () => ({ onFederationTurnInput: vi.fn(), federationTurnOpen: () => false, withFederationInput: (_input: unknown, run: () => unknown) => run() }));
vi.mock('./dispatcher-federation-runtime', () => ({ countFederatedDuplicate: vi.fn(), federatedRequests: () => undefined, receiveFederatedNewsCause: vi.fn(), receiveFederatedRequest: vi.fn() }));
vi.mock('./annex-agent-calls', () => ({
  isNetworkComputer: () => true, validDispatcherReadArgs: () => false,
  captureControllerPublication: () => ({ current: () => state.publication }),
  remoteMachineOf: (id: string) => (id.includes('@') ? id.slice(id.indexOf('@') + 1) : null),
}));
vi.mock('./dispatcher-federation', () => ({ onFederationControllersChanged: () => () => {}, remoteFederationController: () => (state.controller ? { agentId: state.controller } : undefined) }));
vi.mock('./dispatcher-federation-policy', async (original) => ({ ...await original<typeof import('./dispatcher-federation-policy')>(), federationDirection: () => ({}), federationMessageDirection: () => undefined }));
vi.mock('./dispatcher/dispatcher-service', () => ({ onDispatcherChanged: () => () => {}, getDispatcherAgentId: () => 'receiving-controller', isDispatcherEnabled: () => true }));

import { federationReceiver } from './dispatcher-federation-receiver';
import { takeOwnDispatcherControl } from './federation-own-control';

const origin = { machineId: 'peer', machineName: 'Peer', agentId: 'sender-controller', agentName: 'Sender' };
const receive = (tool: string, args: Record<string, unknown>) =>
  federationReceiver.receive({ origin, targetId: 'receiving-controller', deliveryId: 'call', cause: { rootId: 'root', depth: 0 }, tool, args });
const ok = { content: [{ type: 'text' as const, text: '{"status":"sleeping"}' }] };

beforeEach(() => {
  state.call.mockReset(); state.call.mockResolvedValue(ok);
  state.refusal = undefined; state.outcomes = []; state.controller = 'sender-controller'; state.publication = true;
  state.grantRevision = 'r1'; state.agents = new Map([['agent-1', { nonce: 'n1' }], ['receiving-controller', { nonce: 'd1' }]]);
  state.bindings = [
    { targetKind: 'agent', targetId: 'agent-1', label: 'Builder' },
    { targetKind: 'agent', targetId: 'agent-2', label: 'Twin' },
    { targetKind: 'agent', targetId: 'agent-3', label: 'Twin' },
    { targetKind: 'agent', targetId: 'far@third', label: 'Far' },
    { targetKind: 'browser', targetId: 'b-1', label: 'Builder' },
  ];
});

it('runs only its own bound sleep_agent wire tool, inside a one-use token, with machine and key removed', async () => {
  let taken: unknown;
  state.call.mockImplementationOnce(async () => { taken = takeOwnDispatcherControl('receiving-controller', 'agent-1', 'sleep_agent'); return ok; });
  const result = await receive('sleep_remote_agent', { agent: 'agent-1', force: true, machine: 'third', idempotency_key: 'k' });
  expect(state.call).toHaveBeenCalledWith('receiving-controller', 'clubhouse__agent-1__sleep_agent', { force: true });
  expect(taken).toMatchObject({ tool: 'sleep_agent', dispatcherId: 'receiving-controller', targetId: 'agent-1', machine: 'peer', callerAgentId: 'sender-controller' });
  expect(result).toEqual(ok);
  expect(takeOwnDispatcherControl('receiving-controller', 'agent-1', 'sleep_agent')).toBeUndefined();
});

it('resolves a unique name, and refuses an ambiguous name, an unconnected agent and a third computer\'s agent', async () => {
  await receive('sleep_remote_agent', { agent: 'Builder' });
  expect(state.call).toHaveBeenCalledWith('receiving-controller', 'clubhouse__agent-1__sleep_agent', {});
  for (const [agent, reason] of [['Twin', 'ambiguous_agent'], ['nobody', 'not_connected'], ['far@third', 'not_connected'], ['Far', 'not_connected']]) {
    expect(await receive('sleep_remote_agent', { agent })).toMatchObject({ isError: true, annexDelivery: { state: 'refused', reason } });
  }
  expect(state.call).toHaveBeenCalledTimes(1);
});

it('takes only agent and force', async () => {
  for (const args of [{ agent: 'agent-1', resume: true }, { agent: 'agent-1', force: 'yes' }, { force: true }, { agent: 'agent-1', tool: 'wake_agent' }]) {
    expect(await receive('sleep_remote_agent', args)).toMatchObject({ annexDelivery: { state: 'refused', reason: 'invalid_args' } });
  }
  expect(state.call).not.toHaveBeenCalled();
});

it('refuses when the calling controller or its pairing changed', async () => {
  state.controller = 'replacement';
  expect(await receive('sleep_remote_agent', { agent: 'agent-1' })).toMatchObject({ annexDelivery: { state: 'refused', reason: 'authorization_revoked' } });
  state.controller = 'sender-controller'; state.publication = false;
  expect(await receive('sleep_remote_agent', { agent: 'agent-1' })).toMatchObject({ annexDelivery: { state: 'refused', reason: 'authorization_revoked' } });
  expect(state.call).not.toHaveBeenCalled();
});

it('records a registry refusal of the wire tool as refused', async () => {
  state.refusal = 'ask_first';
  expect((await receive('sleep_remote_agent', { agent: 'agent-1' })).annexDelivery).toEqual({ state: 'refused', reason: 'ask_first' });
});

it('records an in-tool Ask with no approval and no effect as refused ask_first, and anything else as unknown', async () => {
  state.outcomes = ['asked'];
  state.call.mockResolvedValue({ content: [{ type: 'text', text: 'Not done yet: approval' }], isError: true });
  expect((await receive('set_agent_setup', { agent: 'a', project: 'p' })).annexDelivery).toEqual({ state: 'refused', reason: 'ask_first' });
  state.call.mockResolvedValue({ content: [{ type: 'text', text: '{"status":"needs_approval","agentCreated":false}' }] });
  expect((await receive('create_managed_agent', { name: 'n', project: 'p' })).annexDelivery).toEqual({ state: 'refused', reason: 'ask_first' });
  state.call.mockResolvedValue({ content: [{ type: 'text', text: '{"status":"created","agentCreated":true,"connection":"needs_approval"}' }], isError: true });
  expect((await receive('create_managed_agent', { name: 'n', project: 'p' })).annexDelivery).toBeUndefined();
  state.outcomes = ['approved', 'asked'];
  state.call.mockResolvedValue({ content: [{ type: 'text', text: 'Not done yet' }], isError: true });
  expect((await receive('set_agent_setup', { agent: 'a', project: 'p' })).annexDelivery).toBeUndefined();
  state.outcomes = ['asked'];
  expect((await receive('delete_agent', { agent: 'a', worktree: 'keep' })).annexDelivery).toBeUndefined();
});

// Provider changes across computers (#4011): the same narrow exception as sleep, for exactly preview_provider/change_provider.
const PROVIDER = [
  ['preview_remote_agent_provider', 'preview_provider', { provider: 'codex' }],
  ['change_remote_agent_provider', 'change_provider', { provider: 'codex', expectedState: 'state-1' }],
] as const;

it.each(PROVIDER)('%s runs only its own bound %s wire tool, inside a one-use token for exactly that tool', async (remote, local, args) => {
  const seen: Record<string, unknown> = {};
  state.call.mockImplementationOnce(async () => {
    seen.other = takeOwnDispatcherControl('receiving-controller', 'agent-1', local === 'preview_provider' ? 'change_provider' : 'preview_provider');
    seen.sleep = takeOwnDispatcherControl('receiving-controller', 'agent-1', 'sleep_agent');
    seen.taken = takeOwnDispatcherControl('receiving-controller', 'agent-1', local);
    seen.again = takeOwnDispatcherControl('receiving-controller', 'agent-1', local);
    return ok;
  });
  const result = await receive(remote, { agent: 'Builder', ...args, machine: 'third', idempotency_key: 'k' });
  expect(state.call).toHaveBeenCalledWith('receiving-controller', `clubhouse__agent-1__${local}`, args);
  expect(seen).toMatchObject({ other: undefined, sleep: undefined, again: undefined, taken: { tool: local, targetId: 'agent-1', machine: 'peer', callerAgentId: 'sender-controller' } });
  expect(result).toEqual(ok);
  expect(takeOwnDispatcherControl('receiving-controller', 'agent-1', local)).toBeUndefined();
});

it('a sleep token never admits a provider change', async () => {
  let provider: unknown = 'unset';
  state.call.mockImplementationOnce(async () => { provider = takeOwnDispatcherControl('receiving-controller', 'agent-1', 'change_provider'); return ok; });
  await receive('sleep_remote_agent', { agent: 'agent-1' });
  expect(provider).toBeUndefined();
});

it.each(PROVIDER)('%s forwards optional v2 contractVersion, model and effort inside the one-use token (#4765)', async (remote, local, args) => {
  for (const extra of [
    { contractVersion: 2 },
    { model: 'gpt-5.4', effort: 'high' },
    { contractVersion: 2, model: null, effort: null },
    { contractVersion: 2, withoutContext: true },
  ]) {
    state.call.mockClear();
    const result = await receive(remote, { agent: 'Builder', ...args, ...extra, machine: 'third', idempotency_key: 'k' });
    expect(state.call).toHaveBeenCalledWith('receiving-controller', `clubhouse__agent-1__${local}`, { ...args, ...extra });
    expect(result).toEqual(ok);
  }
});

it('change_remote_agent_provider forwards optional move provenance (reason, resetsAt, bootstrap) while preview refuses them (#4765)', async () => {
  const provenanceArgs = { provider: 'codex', expectedState: 'state-1', reason: 'quota_exhausted', resetsAt: '2026-12-06T05:00:00Z', bootstrap: true };
  const result = await receive('change_remote_agent_provider', { agent: 'Builder', ...provenanceArgs, machine: 'third', idempotency_key: 'k' });
  expect(state.call).toHaveBeenCalledWith('receiving-controller', 'clubhouse__agent-1__change_provider', provenanceArgs);
  expect(result).toEqual(ok);

  state.call.mockClear();
  for (const badPreview of [
    { agent: 'agent-1', provider: 'codex', reason: 'quota_exhausted' },
    { agent: 'agent-1', provider: 'codex', resetsAt: '2026-12-06T05:00:00Z' },
    { agent: 'agent-1', provider: 'codex', bootstrap: true },
  ]) {
    expect(await receive('preview_remote_agent_provider', badPreview)).toMatchObject({ annexDelivery: { state: 'refused', reason: 'invalid_args' } });
  }
  expect(state.call).not.toHaveBeenCalled();
});

it.each(PROVIDER)('%s takes exactly the local arguments plus agent', async (remote, _local, args) => {
  const bad: Array<Record<string, unknown>> = [
    { agent: 'agent-1', ...args, withoutContext: true, requireHandoff: true },
    { agent: 'agent-1', ...args, withoutContext: 'yes' },
    { ...args }, { agent: 'agent-1' }, { agent: 'agent-1', ...args, force: true }, { agent: 'agent-1', ...args, tool: 'wake_agent' },
    { agent: 'agent-1', ...args, provider: 7 }, { agent: 'agent-1', ...args, provider: '' }, { agent: ' ', ...args },
    { agent: 'agent-1', ...args, contractVersion: 1 }, { agent: 'agent-1', ...args, contractVersion: 3 }, { agent: 'agent-1', ...args, contractVersion: '2' },
    { agent: 'agent-1', ...args, model: '' }, { agent: 'agent-1', ...args, model: 'default' }, { agent: 'agent-1', ...args, model: 123 }, { agent: 'agent-1', ...args, model: 'bad\nmodel' },
    { agent: 'agent-1', ...args, effort: '' }, { agent: 'agent-1', ...args, effort: 123 }, { agent: 'agent-1', ...args, effort: 'bad\neffort' },
  ];
  if (remote === 'change_remote_agent_provider') bad.push({ agent: 'agent-1', provider: 'codex' }, { agent: 'agent-1', ...args, expectedState: {} });
  else bad.push({ agent: 'agent-1', ...args, expectedState: 's' });
  for (const a of bad) expect(await receive(remote, a)).toMatchObject({ annexDelivery: { state: 'refused', reason: 'invalid_args' } });
  expect(state.call).not.toHaveBeenCalled();
});

it.each(PROVIDER)('%s refuses an ambiguous name, an unconnected agent and a third computer\'s agent', async (remote, _local, args) => {
  for (const [agent, reason] of [['Twin', 'ambiguous_agent'], ['nobody', 'not_connected'], ['far@third', 'not_connected'], ['Far', 'not_connected']]) {
    expect(await receive(remote, { agent, ...args })).toMatchObject({ isError: true, annexDelivery: { state: 'refused', reason } });
  }
  expect(state.call).not.toHaveBeenCalled();
});

it.each(PROVIDER)('%s honours the wire\'s disabled switch for itself and for sleep, as locally', async (remote, local, args) => {
  for (const disabled of [[local], ['sleep_agent']]) {
    state.bindings[0] = { ...state.bindings[0], disabledTools: disabled };
    expect(await receive(remote, { agent: 'agent-1', ...args })).toMatchObject({ annexDelivery: { state: 'refused', reason: 'authorization_revoked' } });
  }
  expect(state.call).not.toHaveBeenCalled();
});

it.each(PROVIDER)('%s records a registry refusal (grant or Ask first) as refused', async (remote, _local, args) => {
  for (const reason of ['ask_first', 'permission_denied']) {
    state.refusal = reason;
    expect((await receive(remote, { agent: 'agent-1', ...args })).annexDelivery).toEqual({ state: 'refused', reason });
  }
});

// #4157: the fence rechecks grant revision, target identity and nonce, and finds the wire by a stable key.
it.each([
  ['a grant revoked', () => { state.grantRevision = 'r2'; }],
  ['a restarted target', () => { state.agents.set('agent-1', { nonce: 'n2' }); }],
  ['a replaced target', () => { state.agents.set('agent-1', { nonce: 'n1' }); }],
  ['a removed wire', () => { state.bindings = state.bindings.slice(1); }],
  ['a newly disabled switch', () => { state.bindings[0] = { ...state.bindings[0], disabledTools: ['change_provider'] }; }],
  ['a replaced controller', () => { state.controller = 'replacement'; }],
] as const)('revokes in-flight after %s between the check and the effect', async (_label, change) => {
  let fenced: boolean | undefined;
  state.call.mockImplementationOnce(async () => {
    const own = takeOwnDispatcherControl('receiving-controller', 'agent-1', 'change_provider')!;
    expect(own.open()).toBe(true);
    change();
    fenced = own.open();
    return ok;
  });
  await receive('change_remote_agent_provider', { agent: 'agent-1', provider: 'codex', expectedState: 's' });
  expect(fenced).toBe(false);
});

it('keeps an in-flight call when the same wire is re-read as a new object', async () => {
  let fenced: boolean | undefined;
  state.call.mockImplementationOnce(async () => {
    const own = takeOwnDispatcherControl('receiving-controller', 'agent-1', 'sleep_agent')!;
    state.bindings = state.bindings.map((b) => ({ ...b }));
    fenced = own.open();
    return ok;
  });
  await receive('sleep_remote_agent', { agent: 'agent-1' });
  expect(fenced).toBe(true);
});
