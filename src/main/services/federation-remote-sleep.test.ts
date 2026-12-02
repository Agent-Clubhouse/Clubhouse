/** #4011: the receiving Dispatcher's own bound sleep for another computer's Dispatcher, and Ask-first classification. */
import { beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  call: vi.fn(), refusal: undefined as string | undefined, outcomes: [] as string[],
  bindings: [] as Array<Record<string, unknown>>, controller: 'sender-controller' as string | undefined, publication: true,
}));
vi.mock('./clubhouse-mcp/tool-registry', () => ({
  callTool: state.call, runAgentToolForRemoteCaller: vi.fn(), refusalReasonOf: () => state.refusal,
  buildToolName: (binding: { targetId: string }, suffix: string) => `clubhouse__${binding.targetId}__${suffix}`,
}));
vi.mock('./clubhouse-mcp/binding-manager', () => ({ bindingManager: { getBindingsForAgent: () => state.bindings } }));
vi.mock('./clubhouse-mcp/ask-outcome-observer', () => ({ observeAskOutcomes: async (run: () => Promise<unknown>) => ({ value: await run(), outcomes: state.outcomes }) }));
vi.mock('./clubhouse-mcp/grant-check', () => ({ callerGrants: () => [] }));
vi.mock('./agent-grants-store', () => ({ getAgentGrantRevision: () => 1 }));
vi.mock('./agent-runtime', () => ({ getAgentRuntime: vi.fn() }));
vi.mock('./dispatcher-federation-context', () => ({ federationTurnOpen: () => false, withFederationInput: (_input: unknown, run: () => unknown) => run() }));
vi.mock('./dispatcher-federation-runtime', () => ({ countFederatedDuplicate: vi.fn(), federatedRequests: () => undefined, receiveFederatedNewsCause: vi.fn(), receiveFederatedRequest: vi.fn() }));
vi.mock('./annex-agent-calls', () => ({
  isNetworkComputer: () => true, validDispatcherReadArgs: () => false,
  captureControllerPublication: () => ({ current: () => state.publication }),
  remoteMachineOf: (id: string) => (id.includes('@') ? id.slice(id.indexOf('@') + 1) : null),
}));
vi.mock('./dispatcher-federation', () => ({ remoteFederationController: () => (state.controller ? { agentId: state.controller } : undefined) }));
vi.mock('./dispatcher-federation-policy', async (original) => ({ ...await original<typeof import('./dispatcher-federation-policy')>(), federationDirection: () => ({}), federationMessageDirection: () => undefined }));
vi.mock('./dispatcher/dispatcher-service', () => ({ getDispatcherAgentId: () => 'receiving-controller', isDispatcherEnabled: () => true }));
vi.mock('./dispatcher-follower-news', () => ({ isForwardedNewsCall: () => false, receiveFollowerNews: vi.fn() }));

import { federationReceiver } from './dispatcher-federation-receiver';
import { takeOwnDispatcherSleep } from './federation-own-sleep';

const origin = { machineId: 'peer', machineName: 'Peer', agentId: 'sender-controller', agentName: 'Sender' };
const receive = (tool: string, args: Record<string, unknown>) =>
  federationReceiver.receive({ origin, targetId: 'receiving-controller', deliveryId: 'call', cause: { rootId: 'root', depth: 0 }, tool, args });
const ok = { content: [{ type: 'text' as const, text: '{"status":"sleeping"}' }] };

beforeEach(() => {
  state.call.mockReset(); state.call.mockResolvedValue(ok);
  state.refusal = undefined; state.outcomes = []; state.controller = 'sender-controller'; state.publication = true;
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
  state.call.mockImplementationOnce(async () => { taken = takeOwnDispatcherSleep('receiving-controller', 'agent-1'); return ok; });
  const result = await receive('sleep_remote_agent', { agent: 'agent-1', force: true, machine: 'third', idempotency_key: 'k' });
  expect(state.call).toHaveBeenCalledWith('receiving-controller', 'clubhouse__agent-1__sleep_agent', { force: true });
  expect(taken).toMatchObject({ dispatcherId: 'receiving-controller', targetId: 'agent-1', machine: 'peer', callerAgentId: 'sender-controller' });
  expect(result).toEqual(ok);
  expect(takeOwnDispatcherSleep('receiving-controller', 'agent-1')).toBeUndefined();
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
