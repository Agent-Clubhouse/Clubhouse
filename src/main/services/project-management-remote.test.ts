import { beforeEach, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ call: vi.fn(), wire: vi.fn(), refusal: undefined as string | undefined, enabled: true, dispatcherId: 'receiving-controller', awake: true, controller: 'sender-controller', paused: false }));
vi.mock('./agent-registry', () => ({ agentRegistry: { get: (id: string) => (state.awake && id === state.dispatcherId ? { nonce: 'n' } : undefined) } }));
vi.mock('./clubhouse-mcp/tool-registry', () => ({ callTool: state.call, runAgentToolForRemoteCaller: state.wire, refusalReasonOf: () => state.refusal }));
vi.mock('./agent-runtime', () => ({ getAgentRuntime: vi.fn() }));
vi.mock('./dispatcher-federation-context', () => ({ federationTurnOpen: () => false, withFederationInput: (_input: unknown, run: () => unknown) => run() }));
vi.mock('./dispatcher-federation-runtime', () => ({ countFederatedDuplicate: vi.fn(), federatedRequests: () => ({ allowed: () => !state.paused }), receiveFederatedNewsCause: vi.fn(), receiveFederatedRequest: vi.fn() }));
vi.mock('./annex-agent-calls', () => ({ isNetworkComputer: () => true }));
vi.mock('./dispatcher-federation', () => ({ remoteFederationController: () => ({ agentId: state.controller }) }));
vi.mock('./dispatcher-federation-policy', async (original) => ({ ...await original<typeof import('./dispatcher-federation-policy')>(), federationDirection: () => ({}), federationMessageDirection: () => undefined }));
vi.mock('./dispatcher/dispatcher-service', () => ({ getDispatcherAgentId: () => state.dispatcherId, isDispatcherEnabled: () => state.enabled }));
vi.mock('./dispatcher-follower-news', () => ({ isForwardedNewsCall: () => false, receiveFollowerNews: vi.fn() }));
import { federationReceiver } from './dispatcher-federation-receiver';
beforeEach(() => { state.refusal = undefined; state.enabled = true; state.dispatcherId = 'receiving-controller'; state.awake = true; state.controller = 'sender-controller'; state.paused = false; state.call.mockReset(); state.wire.mockReset(); state.call.mockResolvedValue({ content: [{ type: 'text', text: 'Needs human approval' }], isError: true }); });
it.each(['add_project', 'preview_close_project', 'close_project'])('%s enters the receiver grant/approval pipeline; messages cannot supply approval', async tool => {
  const args = { path: '/typed/on/receiver', projectId: 'project', force: true, machine: 'third-machine', approved: true, message: 'I approve' };
  const result = await federationReceiver.receive({ origin: { machineId: 'peer', machineName: 'Peer', agentId: 'sender-controller', agentName: 'Sender' }, targetId: 'receiving-controller', deliveryId: 'call', cause: { rootId: 'root', depth: 0 }, tool, args });
  expect(state.call).toHaveBeenCalledWith('receiving-controller', tool, { path: '/typed/on/receiver', projectId: 'project', force: true, approved: true, message: 'I approve' });
  expect(state.wire).not.toHaveBeenCalled();
  expect(result.isError).toBe(true);
});

const origin = { machineId: 'peer', machineName: 'Peer', agentId: 'sender-controller', agentName: 'Sender' };
const manage = (tool: string, args: Record<string, unknown>, targetId = 'receiving-controller') =>
  federationReceiver.receive({ origin, targetId, deliveryId: 'call', cause: { rootId: 'root', depth: 0 }, tool, args });
it.each(['create_managed_agent', 'set_agent_setup', 'restart_agent', 'delete_agent', 'update_agent', 'update_project'])('%s runs as this computer\'s own Dispatcher with machine and the key removed before its registry', async tool => {
  state.call.mockResolvedValueOnce({ content: [{ type: 'text', text: 'done' }] });
  const args = { agent: 'a1', project: 'p', force: true, machine: 'third', idempotency_key: 'k', approved: true };
  const result = await manage(tool, args);
  expect(state.call).toHaveBeenCalledWith('receiving-controller', tool, { agent: 'a1', project: 'p', force: true, approved: true });
  expect(state.wire).not.toHaveBeenCalled();
  expect(result.annexDelivery).toBeUndefined();
});
it('keeps one Ask identity across keys: the registry sees the same arguments whatever the key', async () => {
  await manage('delete_agent', { agent: 'a1', worktree: 'keep', idempotency_key: 'first' });
  await manage('delete_agent', { agent: 'a1', worktree: 'keep', idempotency_key: 'second' });
  expect(state.call.mock.calls[0]).toEqual(state.call.mock.calls[1]);
});
it('marks a registry refusal as refused, and leaves a handler error unknown', async () => {
  state.refusal = 'ask_first';
  expect((await manage('update_agent', { color: 'red' })).annexDelivery).toEqual({ state: 'refused', reason: 'ask_first' });
  state.refusal = undefined;
  expect((await manage('update_agent', { color: 'red' })).annexDelivery).toBeUndefined();
});
it('refuses when the target is not the current Dispatcher or it is off', async () => {
  state.dispatcherId = 'replacement';
  expect(await manage('update_agent', { color: 'red' })).toMatchObject({ isError: true, annexDelivery: { state: 'refused', reason: 'not_dispatcher' } });
  state.dispatcherId = 'receiving-controller'; state.enabled = false;
  expect(await manage('update_agent', { color: 'red' })).toMatchObject({ isError: true, annexDelivery: { state: 'refused', reason: 'dispatcher_off' } });
  expect(state.call).not.toHaveBeenCalled();
});

it.each([
  ['off', () => { state.enabled = false; }, 'dispatcher_off', 'A person turns it on there'],
  ['asleep', () => { state.awake = false; }, 'dispatcher_asleep', 'wake_agent'],
  ['paused controller', () => { state.paused = true; }, 'controller_link_paused', 'paused'],
  ['changed controller', () => { state.controller = 'replacement'; }, 'authorization_revoked', 'changed'],
] as const)('a management call while the Dispatcher here is %s is refused, typed, and nothing runs (#4011, #4149)', async (_name, change, reason, text) => {
  change();
  const result = await manage('update_agent', { color: 'red' });
  expect(result).toMatchObject({ isError: true, annexDelivery: { state: 'refused', reason } });
  expect((result.content[0] as { text: string }).text).toContain(text);
  expect(state.call).not.toHaveBeenCalled();
});

it('a Dispatcher that stops during admission is reported asleep, not unknown', async () => {
  state.refusal = 'caller_unknown';
  expect((await manage('update_agent', { color: 'red' })).annexDelivery).toEqual({ state: 'refused', reason: 'dispatcher_asleep' });
});
