import { beforeEach, expect, it, vi } from 'vitest';
import type { ConnectionDirection } from '../../shared/connection-grants';

const state = vi.hoisted(() => ({
  caller: undefined as undefined | { agentId: string; machineId: string },
  admitted: true, member: true, enabled: true, controllerId: 'dispatcher',
  direction: undefined as ConnectionDirection | undefined,
  target: undefined as undefined | { nonce: string },
  registration: { generation: 1, pending: false },
  capture: vi.fn(),
}));
vi.mock('./annex-agent-calls', () => ({
  currentRemoteCaller: () => state.caller,
  captureRemoteCallAdmission: state.capture,
  isNetworkComputer: () => state.member,
}));
vi.mock('./agent-registry', () => ({ agentRegistry: { get: () => state.target } }));
vi.mock('./dispatcher-federation', () => ({ remoteFederationController: () => ({ agentId: state.controllerId, enabled: state.enabled }) }));
vi.mock('./connection-grants-store', () => ({ getConnectionDirection: () => state.direction, connectionAuthority: () => state.direction }));
vi.mock('./project-store', () => ({ projectRegistryMutationState: () => state.registration }));

import { captureRecipientDispatcherControl } from './annex-recipient-control';
const machine = 'a'.repeat(64);
const address = `dispatcher@${machine}`;
const capture = (tool: 'sleep_agent' | 'preview_provider' | 'change_provider' = 'sleep_agent') =>
  captureRecipientDispatcherControl(address, 'target', tool, {});

beforeEach(() => {
  vi.clearAllMocks();
  state.caller = { agentId: 'dispatcher', machineId: machine };
  state.admitted = true; state.member = true; state.enabled = true; state.controllerId = 'dispatcher';
  state.target = { nonce: 'original' }; state.registration = { generation: 1, pending: false };
  state.direction = { from: { agentId: 'dispatcher', machineId: machine }, to: { agentId: 'target' },
    link: { createdAt: 'first' }, disabledTools: [], updatedAt: 'first' };
  state.capture.mockImplementation(() => () => state.admitted);
});

it('leaves native callers on their existing path', () => {
  state.caller = undefined;
  expect(capture()).toBeUndefined();
  expect(state.capture).not.toHaveBeenCalled();
});

it.each(['sleep_agent', 'preview_provider', 'change_provider'] as const)('binds %s to original authenticated caller and exact native operation', (tool) => {
  const control = capture(tool)!;
  expect(state.capture).toHaveBeenCalledWith('target', tool, {});
  expect(() => control.assertAuthorized()).not.toThrow();
});

it.each([
  ['original admission', () => { state.admitted = false; }],
  ['membership', () => { state.member = false; }],
  ['published role', () => { state.enabled = false; }],
  ['replacement controller', () => { state.controllerId = 'replacement'; }],
  ['replaced direction', () => { state.direction = { ...state.direction!, updatedAt: 'replaced' }; }],
  ['removed source', () => { delete state.direction!.link; }],
  ['retired direction', () => { state.direction!.removedByUser = true; }],
  ['disabled control', () => { state.direction!.disabledTools = ['sleep_agent']; }],
  ['replacement target', () => { state.target = { nonce: 'original' }; }],
  ['restarted target', () => { state.target!.nonce = 'replacement'; }],
  ['pending registration edit', () => { state.registration.pending = true; }],
  ['registration replacement', () => { state.registration.generation++; }],
] as const)('retires %s before native effects', (_label, retire) => {
  const control = capture()!;
  retire();
  expect(() => control.assertAuthorized()).toThrow('permission_revoked');
});

it('requires receipt admission rather than a claimed role in arguments', () => {
  state.capture.mockReturnValue(undefined);
  expect(() => captureRecipientDispatcherControl(address, 'target', 'sleep_agent', { dispatcher: true })).toThrow('permission_revoked');
});

it('refuses a mismatched foreign principal and a missing connection', () => {
  expect(() => captureRecipientDispatcherControl('other', 'target', 'sleep_agent', {})).toThrow('permission_revoked');
  state.direction = undefined;
  expect(() => capture()).toThrow('permission_revoked');
});

it.each(['preview_provider', 'change_provider'] as const)('cannot bypass a disabled sleep control using %s', (tool) => {
  state.direction!.disabledTools = ['sleep_agent'];
  expect(() => capture(tool)).toThrow('permission_revoked');
});

it('keeps the actor key stable between preview and apply without binding a display alias', () => {
  expect(capture('preview_provider')!.key).toBe(capture('change_provider')!.key);
});

// #4011: this computer's own Dispatcher running its own bound control for the other computer's Dispatcher.
import { runOwnDispatcherControl, type OwnControlTool } from './federation-own-control';
const OWN_TOOLS = ['sleep_agent', 'preview_provider', 'change_provider'] as const;
const own = (tool: OwnControlTool = 'sleep_agent', current = () => true, over: Record<string, unknown> = {}) =>
  ({ tool, dispatcherId: 'local-dispatcher', targetId: 'target', machine, callerAgentId: 'dispatcher', current, ...over });
const captureOwn = (tool: OwnControlTool = 'sleep_agent', targetId = 'target') =>
  captureRecipientDispatcherControl('local-dispatcher', targetId, tool, {});

it.each(OWN_TOOLS)('admits %s only for the exact own Dispatcher and target inside its own token, with a live fence', async (tool) => {
  let live = true;
  await runOwnDispatcherControl(own(tool, () => live), async () => {
    const control = captureOwn(tool)!;
    expect(control).toMatchObject({ ownDispatcher: true });
    expect(() => control.assertAuthorized()).not.toThrow();
    live = false;
    expect(() => control.assertAuthorized()).toThrow('permission_revoked');
  });
  expect(state.capture).not.toHaveBeenCalled();
});

it.each(OWN_TOOLS)('is single use for %s: a second, nested, parallel, late or after-close capture is denied', async (tool) => {
  let held: ReturnType<typeof captureOwn>;
  await runOwnDispatcherControl(own(tool), async () => {
    held = captureOwn(tool);
    expect(() => captureOwn(tool)).toThrow('permission_revoked');
  });
  await runOwnDispatcherControl(own(tool), async () => {
    captureOwn(tool);
    // Nested: a deeper async frame of the same call finds the token spent.
    await (async () => { expect(() => captureOwn(tool)).toThrow('permission_revoked'); })();
  });
  await runOwnDispatcherControl(own(tool), async () => {
    const results = await Promise.allSettled([Promise.resolve().then(() => captureOwn(tool)), Promise.resolve().then(() => captureOwn(tool))]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
  });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let late: Promise<unknown> | undefined;
  await runOwnDispatcherControl(own(tool), async () => { late = gate.then(() => captureOwn(tool)); });
  release();
  await expect(late).rejects.toThrow('permission_revoked');
  expect(() => held!.assertAuthorized()).toThrow('permission_revoked');
  expect(() => captureOwn(tool)).toThrow('permission_revoked');
});

it.each(OWN_TOOLS.flatMap((opened) => OWN_TOOLS.filter((other) => other !== opened).map((other) => [opened, other] as const)))(
  'a token opened for %s never admits %s, and stays unspent for its own tool', async (opened, other) => {
    await runOwnDispatcherControl(own(opened), async () => {
      expect(() => captureOwn(other)).toThrow('permission_revoked');
      expect(captureOwn(opened)).toMatchObject({ ownDispatcher: true });
    });
  });

it('keeps one provider key across preview and change, distinct from sleep', async () => {
  const keys: Record<string, string> = {};
  for (const tool of OWN_TOOLS) await runOwnDispatcherControl(own(tool), async () => { keys[tool] = captureOwn(tool)!.key; });
  expect(keys.preview_provider).toBe(keys.change_provider);
  expect(keys.sleep_agent).not.toBe(keys.change_provider);
});

it.each(OWN_TOOLS)('keeps the deny for %s for another target, another Dispatcher or another remote caller', async (tool) => {
  await runOwnDispatcherControl(own(tool), async () => { expect(() => captureOwn(tool, 'other-target')).toThrow('permission_revoked'); });
  await runOwnDispatcherControl(own(tool, () => true, { dispatcherId: 'other-dispatcher' }), async () => { expect(() => captureOwn(tool)).toThrow('permission_revoked'); });
  await runOwnDispatcherControl(own(tool, () => true, { callerAgentId: 'someone-else' }), async () => { expect(() => captureOwn(tool)).toThrow('permission_revoked'); });
});

it.each(OWN_TOOLS)('keeps the deny for a remote %s with no token at all', (tool) => {
  expect(() => captureOwn(tool)).toThrow('permission_revoked');
});
