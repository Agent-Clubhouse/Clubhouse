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
vi.mock('./connection-grants-store', () => ({ getConnectionDirection: () => state.direction }));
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
