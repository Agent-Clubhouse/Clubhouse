import { beforeEach, expect, it, vi } from 'vitest';
const state = vi.hoisted(() => ({ call: vi.fn(), wire: vi.fn(), preflight: vi.fn(), wake: vi.fn(), refusal: undefined as string | undefined, enabled: true, dispatcherId: 'receiving-controller', awake: true, controller: 'sender-controller', paused: false, registration: { nonce: 'n' }, publication: true, changed: undefined as (() => void) | undefined, unsubscribed: 0 }));
vi.mock('./agent-registry', () => ({ agentRegistry: { onAuthChange: () => () => {}, get: (id: string) => (state.awake && id === state.dispatcherId ? state.registration : undefined) } }));
vi.mock('./clubhouse-mcp/tool-registry', () => ({ callTool: state.call, preflightDispatcherTool: state.preflight, runAgentToolForRemoteCaller: state.wire, refusalReasonOf: () => state.refusal }));
vi.mock('./agent-runtime', () => ({ getAgentRuntime: vi.fn() }));
vi.mock('./dispatcher-federation-context', () => ({ onFederationTurnInput: vi.fn(), federationTurnOpen: () => false, withFederationInput: (_input: unknown, run: () => unknown) => run() }));
const router = vi.hoisted(() => ({ allowed: () => !state.paused }));
vi.mock('./dispatcher-federation-runtime', () => ({ countFederatedDuplicate: vi.fn(), federatedRequests: () => router, receiveFederatedNewsCause: vi.fn(), receiveFederatedRequest: vi.fn() }));
vi.mock('./annex-agent-calls', () => ({ isNetworkComputer: () => true, captureControllerPublication: () => ({ current: () => state.publication }) }));
vi.mock('./dispatcher-federation', () => ({ onFederationControllersChanged: () => () => {}, remoteFederationController: () => ({ agentId: state.controller }) }));
vi.mock('./dispatcher-federation-policy', async (original) => ({ ...await original<typeof import('./dispatcher-federation-policy')>(), onFederationStatusChanged: (listener: () => void) => { state.changed = listener; return () => { state.unsubscribed++; state.changed = undefined; }; }, federationDirection: () => ({}), federationMessageDirection: () => undefined }));
vi.mock('./dispatcher/dispatcher-service', () => ({ onDispatcherChanged: () => () => {}, getDispatcherAgentId: () => state.dispatcherId, isDispatcherEnabled: () => state.enabled, wakeDispatcherController: state.wake }));
vi.mock('./dispatcher-follower-news', () => ({ isForwardedNewsCall: () => false, receiveFollowerNews: vi.fn() }));
import { federationReceiver } from './dispatcher-federation-receiver';
beforeEach(() => { state.changed = undefined; state.unsubscribed = 0; state.refusal = undefined; state.enabled = true; state.dispatcherId = 'receiving-controller'; state.awake = true; state.controller = 'sender-controller'; state.paused = false; state.publication = true; state.registration = { nonce: 'n' }; state.preflight.mockReset(); state.preflight.mockResolvedValue(false); state.wake.mockReset(); state.wake.mockImplementation(async () => { state.awake = true; }); state.call.mockReset(); state.wire.mockReset(); state.call.mockResolvedValue({ content: [{ type: 'text', text: 'Needs human approval' }], isError: true }); });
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
  expect(state.call).not.toHaveBeenCalled(); expect(state.wake).not.toHaveBeenCalled();
});

it('an admitted management call wakes the sleeping Dispatcher once and retains post-wake checks (#4336)', async () => {
  state.awake = false; state.preflight.mockResolvedValueOnce(true);
  state.call.mockImplementationOnce(async () => {
    expect(state.awake).toBe(true);
    assertRemoteManagementAuthority();
    return { content: [{ type: 'text', text: 'done' }] };
  });
  const result = await manage('update_agent', { color: 'red' });
  expect(state.preflight).toHaveBeenCalledWith('receiving-controller', 'update_agent', { color: 'red' });
  expect(state.wake).toHaveBeenCalledTimes(1);
  expect(state.call).toHaveBeenCalledExactlyOnceWith('receiving-controller', 'update_agent', { color: 'red' });
  expect(result.isError).toBeUndefined();
});

it('a denied management call to the sleeping Dispatcher refuses without waking or running (#4336)', async () => {
  state.awake = false; state.preflight.mockResolvedValueOnce(false);
  const result = await manage('update_agent', { color: 'red' });
  expect(result).toMatchObject({ isError: true, annexDelivery: { state: 'refused', reason: 'dispatcher_asleep' } });
  expect(state.wake).not.toHaveBeenCalled(); expect(state.call).not.toHaveBeenCalled();
});

it('a call whose controller changes during wake cannot reach the management handler (#4336)', async () => {
  state.awake = false; state.preflight.mockResolvedValueOnce(true);
  state.wake.mockImplementationOnce(async () => { state.awake = true; state.controller = 'replacement'; });
  const result = await manage('update_agent', { color: 'red' });
  expect(result.isError).toBe(true);
  expect(state.wake).toHaveBeenCalledTimes(1); expect(state.call).not.toHaveBeenCalled();
});

it('a Dispatcher that stops during admission is reported asleep, not unknown', async () => {
  state.refusal = 'caller_unknown';
  expect((await manage('update_agent', { color: 'red' })).annexDelivery).toEqual({ state: 'refused', reason: 'dispatcher_asleep' });
});

// The registry here is a boundary stand-in: the native-writer suites separately
// exercise the same captured authority after staging/fsync and retry delays.
import { assertRemoteManagementAuthority, captureRemoteManagementAuthority } from './remote-management-authority';
it.each(['controller', 'pause', 'publication', 'dispatcher', 'registration'] as const)('retains %s authority across handler awaits', async change => {
  state.call.mockImplementationOnce(async () => {
    await Promise.resolve();
    if (change === 'controller') state.controller = 'replacement';
    if (change === 'pause') state.paused = true;
    if (change === 'publication') state.publication = false;
    if (change === 'dispatcher') state.enabled = false;
    if (change === 'registration') state.registration = { nonce: 'replacement' };
    assertRemoteManagementAuthority();
    throw new Error('must not reach the writer');
  });
  await expect(manage('update_project', { color: 'red' })).rejects.toThrow('No further management effect');
});
it('closes the original scope when the handler returns, including detached callbacks', async () => {
  let check: (() => void) | undefined;
  state.call.mockImplementationOnce(async () => { check = captureRemoteManagementAuthority(); check!(); return { content: [] }; });
  await manage('update_agent', { color: 'red' });
  expect(() => check!()).toThrow('No further management effect');
  expect(() => assertRemoteManagementAuthority()).not.toThrow();
});

it('a pause then resume cannot revive the original call, and subscriptions end with it', async () => {
  state.call.mockImplementationOnce(async () => {
    state.paused = true; state.changed!();
    state.paused = false; state.changed!();
    await Promise.resolve();
    assertRemoteManagementAuthority();
    return { content: [] };
  });
  await expect(manage('update_agent', { color: 'red' })).rejects.toThrow('No further management effect');
  expect(state.unsubscribed).toBe(1);
  expect(state.changed).toBeUndefined();
});
