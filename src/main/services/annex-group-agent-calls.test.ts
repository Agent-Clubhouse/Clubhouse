import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AsyncLocalStorage } from 'async_hooks';

const fx = vi.hoisted(() => ({ base: '', group: undefined as any, target: undefined as undefined | { nonce?: string; projectPath: string },
  registration: { pending: false, generation: 1 }, members: [] as { address: string }[], membership: 'original', effects: 0,
  discover: undefined as (() => Promise<void>) | undefined, prepare: undefined as (() => Promise<void>) | undefined,
  late: undefined as undefined | (() => boolean), queueScope: undefined as undefined | import('async_hooks').AsyncLocalStorage<boolean>, inheritedQueue: undefined as boolean | undefined,
  nextProject: '/project', nextCwd: '/project', registrationListeners: new Set<() => void>() }));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => fx.base } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./group-project-registry', () => ({ groupProjectRegistry: { getSync: () => fx.group,
  onChange: (listener: () => void) => { fx.registrationListeners.add(listener); return () => { fx.registrationListeners.delete(listener); }; },
} }));
vi.mock('./group-project-host', () => ({ groupProjectHost: {
  selfMachine: () => LOCAL, addressOf: (_group: unknown, id: string) => id,
  exclusive: async (_id: string, run: () => Promise<unknown>) => fx.queueScope!.run(true, run),
  getMembership: async () => ({ value: fx.membership }),
  resolveMembers: async () => { await fx.discover?.(); return fx.members; },
} }));
vi.mock('./agent-registry', () => ({ agentRegistry: { get: () => fx.target } }));
vi.mock('./project-store', () => ({ projectRegistryMutationState: () => fx.registration }));
vi.mock('./clubhouse-mcp/tools/agent-lifecycle', () => ({
  findDurableAgentConfig: async () => ({ projectPath: '/project', agentConfig: { id: 'target' } }),
  sleepAgent: vi.fn(async (input: { assertAuthorized(): void }) => { fx.inheritedQueue = fx.queueScope?.getStore(); await fx.prepare?.(); input.assertAuthorized(); fx.effects++; return { content: [{ type: 'text', text: 'slept' }] }; }),
  wakeWiredAgent: vi.fn(async (input: { admission(): boolean; groupWakeRegistration?: import('./group-wake-registration').GroupWakeRegistrationFence }) => {
    fx.inheritedQueue = fx.queueScope?.getStore();
    const { registerGroupWake } = await import('./group-wake-registration');
    const next = { projectPath: fx.nextProject, cwd: fx.nextCwd, orchestrator: 'claude-code', runtime: 'pty' };
    registerGroupWake(input.groupWakeRegistration, next as never, () => { fx.target = next; return next as never; });
    await fx.prepare?.(); fx.late = input.admission;
    if (!input.admission()) throw new Error('retired before modeled create'); fx.effects++; return { content: [{ type: 'text', text: 'woke' }] };
  }),
}));
import { nativeGroupCallReceiver } from './annex-group-agent-calls';
import { updateAgentGrantChanges } from './agent-grants-store';
import { _resetGrantRequestsForTesting, listGrantRequests, takeGrantRequest, finishGrantAnswer } from './grant-requests';
import { resetAllSettingsStoresForTests } from './settings-store';
import type { DurableAgentCall } from './annex-delivery-store';
import { sleepAgent } from './clubhouse-mcp/tools/agent-lifecycle';
import { resetGroupCallRegistrationsForTesting } from './group-call-registration';

const LOCAL = Array(16).fill('cd').join(':');
const machine = Array(16).fill('ab').join(':'), address = `sender@${machine}`;
const body = (): DurableAgentCall => ({ v: 1, callId: 'original', from: { agentId: 'sender', name: 'Sender' }, to: 'target', tool: 'sleep_agent', args: { force: false }, group: { version: 1, id: 'gp', createdAt: 'original', host: LOCAL } });
async function grants(action: 'agent.sleep' | 'agent.wake', mode: 'allow' | 'ask' | 'off') {
  await updateAgentGrantChanges(address, () => ({ changes: [
    { action: 'group_project.lead', target: { kind: 'group_project', id: 'gp' }, mode: 'allow' },
    { action, target: { kind: 'group_members' }, mode },
  ] }));
}
beforeEach(() => {
  resetGroupCallRegistrationsForTesting(); fx.registrationListeners.clear();
  fx.base = fs.mkdtempSync(path.join(os.tmpdir(), 'group-call-admission-')); fx.effects = 0;
  fx.group = { id: 'gp', name: 'Team', createdAt: 'original', scope: { level: 'app', reach: 'network' } };
  fx.target = { nonce: 'original', projectPath: '/project' }; fx.registration = { pending: false, generation: 1 };
  fx.members = [{ address }, { address: 'target' }]; fx.membership = 'original'; fx.discover = undefined; fx.prepare = undefined; fx.late = undefined;
  fx.queueScope = new AsyncLocalStorage(); fx.inheritedQueue = undefined;
  fx.nextProject = '/project'; fx.nextCwd = '/project';
  _resetGrantRequestsForTesting();
});
afterEach(() => { _resetGrantRequestsForTesting(); resetAllSettingsStoresForTests(); fs.rmSync(fx.base, { recursive: true, force: true }); vi.clearAllMocks(); });

it.each(['off', 'ask'] as const)('lead membership does not imply the receiver member-action grant: %s', async mode => {
  await grants('agent.sleep', mode);
  const admission = nativeGroupCallReceiver.capture(machine, body(), () => {});
  expect(await admission.run(() => {})).toMatchObject({ kind: mode === 'ask' ? 'pending' : 'refused' });
  expect(fx.effects).toBe(0); expect(listGrantRequests()).toHaveLength(mode === 'ask' ? 1 : 0);
});
it('uses the existing caller-isolated queue and original one-shot identities after an inert human answer', async () => {
  await grants('agent.sleep', 'ask');
  const admission = nativeGroupCallReceiver.capture(machine, body(), () => {});
  const result = await admission.run(() => {});
  expect(result.kind).toBe('pending'); if (result.kind !== 'pending') throw new Error('pending expected');
  takeGrantRequest(result.requestIds[0], true); finishGrantAnswer(result.requestIds[0]);
  expect(await admission.run(() => {}, ['wrong-owner'])).toMatchObject({ kind: 'refused', code: 'approval_changed' });
  expect(fx.effects).toBe(0);
  expect(await admission.run(() => {}, result.requestIds)).toMatchObject({ kind: 'completed' });
  expect(fx.effects).toBe(1); expect(listGrantRequests()).toEqual([]); expect(fx.inheritedQueue).toBeUndefined();
});
it('retains separate lead/member approvals on one original operation when the human answers them separately', async () => {
  await updateAgentGrantChanges(address, () => ({ changes: [
    { action: 'group_project.lead', target: { kind: 'group_project', id: 'gp' }, mode: 'ask' },
    { action: 'agent.sleep', target: { kind: 'group_members' }, mode: 'ask' },
  ] }));
  const admission = nativeGroupCallReceiver.capture(machine, body(), () => {});
  const first = await admission.run(() => {}); if (first.kind !== 'pending') throw new Error('pending expected');
  expect(first.requestIds).toHaveLength(2); expect(listGrantRequests()).toHaveLength(2);
  expect(listGrantRequests().every(request => request.callerContext?.address === address)).toBe(true);
  takeGrantRequest(first.requestIds[0], true); finishGrantAnswer(first.requestIds[0]);
  const second = await admission.run(() => {}, first.requestIds); if (second.kind !== 'pending') throw new Error('remaining approval expected');
  expect(second.requestIds).toEqual([first.requestIds[1]]); expect(listGrantRequests()).toHaveLength(1); expect(fx.effects).toBe(0);
  takeGrantRequest(second.requestIds[0], true); finishGrantAnswer(second.requestIds[0]);
  expect(await admission.run(() => {}, second.requestIds)).toMatchObject({ kind: 'completed' }); expect(fx.effects).toBe(1);
});
it('isolates pending approvals by original operation even when caller, member and native arguments match', async () => {
  await grants('agent.sleep', 'ask');
  const first = nativeGroupCallReceiver.capture(machine, body(), () => {});
  const second = nativeGroupCallReceiver.capture(machine, { ...body(), callId: 'another-operation' }, () => {});
  const a = await first.run(() => {}), b = await second.run(() => {});
  if (a.kind !== 'pending' || b.kind !== 'pending') throw new Error('two pending operations expected');
  expect(a.requestIds).not.toEqual(b.requestIds); expect(listGrantRequests()).toHaveLength(2);
  takeGrantRequest(a.requestIds[0], true); finishGrantAnswer(a.requestIds[0]);
  expect(await second.run(() => {}, a.requestIds)).toMatchObject({ kind: 'refused', code: 'approval_changed' });
  expect(fx.effects).toBe(0);
  expect(await first.run(() => {}, a.requestIds)).toMatchObject({ kind: 'completed' });
  expect(fx.effects).toBe(1); expect(listGrantRequests()).toHaveLength(1);
});
it.each(['sleep_agent', 'wake_agent'] as const)('carries original authority through deferred %s native preparation', async tool => {
  await grants(tool === 'sleep_agent' ? 'agent.sleep' : 'agent.wake', 'allow');
  let current = true;
  const input = { ...body(), tool, args: {} };
  const admission = nativeGroupCallReceiver.capture(machine, input, () => { if (!current) throw new Error('retired'); });
  fx.prepare = async () => { await Promise.resolve(); current = false; };
  await expect(admission.run(() => {})).rejects.toThrow('retired'); expect(fx.effects).toBe(0);
});
it.each(['group', 'registration', 'target', 'request', 'policy', 'membership'] as const)('retires original %s before native effects or another approval', async kind => {
  await grants('agent.sleep', 'ask'); let current = true;
  const admission = nativeGroupCallReceiver.capture(machine, body(), () => { if (!current) throw new Error('retired'); });
  const result = await admission.run(() => {}); if (result.kind !== 'pending') throw new Error('pending expected');
  takeGrantRequest(result.requestIds[0], true); finishGrantAnswer(result.requestIds[0]);
  if (kind === 'group') fx.group = { ...fx.group, createdAt: 'replacement' };
  if (kind === 'registration') fx.registration.generation++;
  if (kind === 'target') fx.target = { ...fx.target };
  if (kind === 'request') current = false;
  if (kind === 'policy') await grants('agent.sleep', 'off');
  if (kind === 'membership') fx.membership = 'replaced';
  await expect(admission.run(() => {}, result.requestIds)).rejects.toThrow();
  expect(fx.effects).toBe(0); expect(listGrantRequests()).toEqual([]);
});
it('withholds role claims and excluded or missing members before Ask', async () => {
  await grants('agent.sleep', 'ask'); fx.members = [{ address: 'target' }];
  const input = { ...body(), args: { force: false, role: 'lead' } };
  expect(await nativeGroupCallReceiver.capture(machine, input, () => {}).run(() => {})).toMatchObject({ kind: 'refused' });
  expect(await nativeGroupCallReceiver.capture(machine, body(), () => {}).run(() => {})).toMatchObject({ kind: 'refused', code: 'not_group_member' });
  expect(fx.effects).toBe(0); expect(listGrantRequests()).toEqual([]);
});
it.each([true, false])('accepts only its native-owned wake registration (original registration present=%s)', async registered => {
  await grants('agent.wake', 'allow'); if (!registered) fx.target = undefined;
  const admission = nativeGroupCallReceiver.capture(machine, { ...body(), tool: 'wake_agent', args: { resume: false } }, () => {});
  expect(await admission.run(() => {})).toMatchObject({ kind: 'completed' }); expect(fx.effects).toBe(1);
  expect(fx.inheritedQueue).toBeUndefined();
  expect(fx.late?.()).toBe(false);
});
it('rejects an unrelated registration replacing the native-owned wake during async preparation', async () => {
  await grants('agent.wake', 'allow');
  const admission = nativeGroupCallReceiver.capture(machine, { ...body(), tool: 'wake_agent', args: {} }, () => {});
  fx.prepare = async () => { await Promise.resolve(); fx.target = { ...fx.target!, nonce: 'unrelated replacement' }; };
  await expect(admission.run(() => {})).rejects.toThrow('retired'); expect(fx.effects).toBe(0);
});
it.each(['project', 'worktree'])('refuses an unexpected native %s before replacing the original registration', async change => {
  await grants('agent.wake', 'allow'); const original = fx.target;
  if (change === 'project') fx.nextProject = '/moved'; else fx.nextCwd = '/other-worktree';
  const admission = nativeGroupCallReceiver.capture(machine, { ...body(), tool: 'wake_agent', args: {} }, () => {});
  await expect(admission.run(() => {})).rejects.toThrow('target_moved');
  expect(fx.target).toBe(original); expect(fx.effects).toBe(0);
});
it('allows native nonce initialization on its own registration but refuses an in-place location move before create', async () => {
  await grants('agent.wake', 'allow');
  let admission = nativeGroupCallReceiver.capture(machine, { ...body(), tool: 'wake_agent', args: {} }, () => {});
  fx.prepare = async () => { fx.target!.nonce = 'native MCP nonce'; };
  expect(await admission.run(() => {})).toMatchObject({ kind: 'completed' }); expect(fx.effects).toBe(1);
  admission = nativeGroupCallReceiver.capture(machine, { ...body(), callId: 'next', tool: 'wake_agent', args: {} }, () => {});
  fx.prepare = async () => { fx.target!.projectPath = '/unrelated'; };
  await expect(admission.run(() => {})).rejects.toThrow('retired'); expect(fx.effects).toBe(1);
});
it('ignores a supplied lead/admin assertion and requires the recipient lead grant', async () => {
  await updateAgentGrantChanges(address, () => ({ changes: [{ action: 'agent.sleep', target: { kind: 'group_members' }, mode: 'allow' }] }));
  const input = { ...body(), role: 'lead', groupRole: 'admin' };
  expect(await nativeGroupCallReceiver.capture(machine, input, () => {}).run(() => {})).toMatchObject({ kind: 'refused' });
  expect(fx.effects).toBe(0); expect(listGrantRequests()).toEqual([]);
});
it('refuses a same-ID group registered for a different host before any approval or effect', async () => {
  fx.group = { ...fx.group, host: { machine } };
  expect(() => nativeGroupCallReceiver.capture(machine, body(), () => {})).toThrow('authorization_retired');
  expect(fx.effects).toBe(0); expect(listGrantRequests()).toEqual([]);
});
it('accepts an unchanged replica refresh but never revives a removed registration with equal metadata', async () => {
  await grants('agent.sleep', 'allow');
  const admission = nativeGroupCallReceiver.capture(machine, body(), () => {});
  const original = fx.group; fx.group = { ...original }; for (const listener of fx.registrationListeners) listener();
  expect(await admission.run(() => {})).toMatchObject({ kind: 'completed' }); expect(fx.effects).toBe(1);
  const pending = nativeGroupCallReceiver.capture(machine, { ...body(), callId: 'after-refresh' }, () => {});
  fx.group = undefined; for (const listener of fx.registrationListeners) listener();
  fx.group = { ...original }; for (const listener of fx.registrationListeners) listener();
  expect(() => pending.current()).toThrow(); expect(fx.effects).toBe(1);
});
it.each(['mid_turn', 'turn_state_unknown'])('preserves a proven native zero-effect sleep refusal: %s', async reason => {
  await grants('agent.sleep', 'allow');
  const result = { content: [{ type: 'text' as const, text: JSON.stringify({ agentId: 'target', status: 'refused', reason }) }], isError: true };
  vi.mocked(sleepAgent).mockResolvedValueOnce(result);
  expect(await nativeGroupCallReceiver.capture(machine, body(), () => {}).run(() => {})).toEqual({ kind: 'completed', result, refusedBeforeEffect: true });
  expect(fx.effects).toBe(0);
});
