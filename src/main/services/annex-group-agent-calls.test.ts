import { removeTestTempDirSync } from '../../../test/temp-dir';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AsyncLocalStorage } from 'async_hooks';

const compactFx = vi.hoisted(() => ({ runtime: undefined as any, session: 'original-session', process: 'original-process',
  realRuntime: undefined as undefined | ((agentId: string) => unknown), readiness: 'running', turn: 'idle', written: [] as string[] }));
vi.mock('./agent-runtime', () => ({ getAgentRuntime: (id: string) => compactFx.realRuntime ? compactFx.realRuntime(id) : compactFx.runtime }));
vi.mock('./pty-manager', () => ({ processIdentity: () => compactFx.process, isRunning: () => true, write: (_id: string, text: string) => { compactFx.written.push(text); } }));

const fx = vi.hoisted(() => ({ base: '', group: undefined as any, target: undefined as undefined | { nonce?: string; projectPath: string },
  registration: { pending: false, generation: 1 }, members: [] as { address: string }[], membership: 'original', effects: 0,
  discover: undefined as (() => Promise<void>) | undefined, prepare: undefined as (() => Promise<void>) | undefined,
  late: undefined as undefined | (() => boolean), queueScope: undefined as undefined | import('async_hooks').AsyncLocalStorage<boolean>, inheritedQueue: undefined as boolean | undefined,
  nextProject: '/project', nextCwd: '/project', registrationListeners: new Set<() => void>(),
  queueHeld: 0, queueTail: Promise.resolve() as Promise<unknown>, heldAtEffect: undefined as number | undefined, membershipReads: 0, disabled: false, onMembershipRead: undefined as undefined | ((read: number) => void) }));
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => fx.base } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./group-project-registry', () => ({ groupProjectRegistry: { getSync: () => fx.group,
  onChange: (listener: () => void) => { fx.registrationListeners.add(listener); return () => { fx.registrationListeners.delete(listener); }; },
} }));
vi.mock('./group-project-host', () => ({ groupProjectHost: {
  selfMachine: () => LOCAL, addressOf: (_group: unknown, id: string) => id,
  // One run at a time, as the real group queue does, so a write behind a held queue really waits.
  exclusive: (_id: string, run: () => Promise<unknown>) => {
    const turn = fx.queueTail.then(() => { fx.queueHeld++; return fx.queueScope!.run(true, run); }).finally(() => { fx.queueHeld--; });
    fx.queueTail = turn.catch(() => undefined);
    return turn;
  },
  getMembership: async () => { const value = fx.membership; fx.onMembershipRead?.(++fx.membershipReads); return { value, ...(fx.disabled && { disabledTools: { [address]: ['compact_agent', 'clear_agent'] } }) }; },
  resolveMembers: async () => { await fx.discover?.(); return fx.members; },
} }));
vi.mock('./agent-registry', () => ({ agentRegistry: { get: () => fx.target, markConversationStart: vi.fn() } }));
vi.mock('./project-store', () => ({ projectRegistryMutationState: () => fx.registration }));
vi.mock('./clubhouse-mcp/tools/agent-lifecycle', () => ({
  agentInputReadiness: () => compactFx.readiness,
  findDurableAgentConfig: async () => ({ projectPath: '/project', agentConfig: { id: 'target' } }),
  sleepAgent: vi.fn(async (input: { assertAuthorized(): void }) => { fx.inheritedQueue = fx.queueScope?.getStore(); fx.heldAtEffect = fx.queueHeld; await fx.prepare?.(); input.assertAuthorized(); fx.effects++; return { content: [{ type: 'text', text: 'slept' }] }; }),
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
import { withSettingsSurface } from './settings-audit';
import { groupProjectHost as groupProjectHostForTest } from './group-project-host';
import { resetGroupCallRegistrationsForTesting } from './group-call-registration';
import { clearPairedPeers, seedPairedPeers } from '../../../test/paired-peers-fixture';

const LOCAL = Array(16).fill('cd').join(':');
const machine = Array(16).fill('ab').join(':'), address = `sender@${machine}`;
const body = (): DurableAgentCall => ({ v: 1, callId: 'original', from: { agentId: 'sender', name: 'Sender' }, to: 'target', tool: 'sleep_agent', args: { force: false }, group: { version: 1, id: 'gp', createdAt: 'original', host: LOCAL } });
async function grants(action: 'agent.sleep' | 'agent.wake' | 'agent.reset', mode: 'allow' | 'ask' | 'off') {
  await updateAgentGrantChanges(address, () => ({ changes: [
    { action: 'group_project.lead', target: { kind: 'group_project', id: 'gp' }, mode: 'allow' },
    { action, target: { kind: 'group_members' }, mode },
  ] }));
}
// Fixture peers stand in for paired computers without a saved peer file: answer each as a saved, pinned pairing.
beforeEach(() => seedPairedPeers());
afterEach(() => clearPairedPeers());
beforeEach(() => {
  compactFx.runtime = undefined; compactFx.session = 'original-session'; compactFx.process = 'original-process';
  compactFx.realRuntime = undefined; compactFx.readiness = 'running'; compactFx.turn = 'idle'; compactFx.written = [];
  resetGroupCallRegistrationsForTesting(); fx.registrationListeners.clear();
  fx.base = fs.mkdtempSync(path.join(os.tmpdir(), 'group-call-admission-')); fx.effects = 0;
  fx.group = { id: 'gp', name: 'Team', createdAt: 'original', scope: { level: 'app', reach: 'network' } };
  fx.target = { nonce: 'original', projectPath: '/project' }; fx.registration = { pending: false, generation: 1 };
  fx.members = [{ address }, { address: 'target' }]; fx.membership = 'original'; fx.discover = undefined; fx.prepare = undefined; fx.late = undefined;
  fx.queueScope = new AsyncLocalStorage(); fx.inheritedQueue = undefined;
  fx.queueHeld = 0; fx.queueTail = Promise.resolve(); fx.heldAtEffect = undefined; fx.membershipReads = 0; fx.onMembershipRead = undefined; fx.disabled = false;
  fx.nextProject = '/project'; fx.nextCwd = '/project';
  _resetGrantRequestsForTesting();
});
afterEach(() => { _resetGrantRequestsForTesting(); resetAllSettingsStoresForTests(); removeTestTempDirSync(fx.base); vi.clearAllMocks(); });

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
  expect(await nativeGroupCallReceiver.capture(machine, body(), () => {}).run(() => {})).toEqual({ kind: 'completed', result: { content: [{ type: 'text', text: JSON.stringify({ status: 'refused', code: `group_sleep_${reason}` }) }], isError: true }, refusedBeforeEffect: true });
  expect(fx.effects).toBe(0);
});

it.each(['sleep_agent', 'wake_agent'] as const)('returns bounded code-only native %s errors', async tool => {
  await grants(tool === 'sleep_agent' ? 'agent.sleep' : 'agent.wake', 'allow');
  const lifecycle = await import('./clubhouse-mcp/tools/agent-lifecycle');
  vi.mocked(tool === 'sleep_agent' ? lifecycle.sleepAgent : lifecycle.wakeWiredAgent).mockResolvedValueOnce({ content: [{ type: 'text', text: 'PRIVATE_NATIVE_PATH_AND_ERROR' }], isError: true });
  const result = await nativeGroupCallReceiver.capture(machine, { ...body(), tool, args: {} }, () => {}).run(() => {});
  expect(result).toMatchObject({ kind: 'completed', result: { isError: true } }); expect(JSON.stringify(result)).not.toContain('PRIVATE_NATIVE');
  expect(JSON.stringify(result)).toContain('group_native_failed');
});

it.each(['sleeping', 'already_sleeping', 'replacement'] as const)('publishes through receiveAgentCall and sendPrivateJson after this native sleep transition: %s', async mode => {
  const actual = await vi.importActual<typeof import('./agent-registry')>('./agent-registry');
  const mocked = (await import('./agent-registry')).agentRegistry;
  const get = mocked.get; mocked.get = actual.agentRegistry.get.bind(actual.agentRegistry);
  const calls = await import('./annex-agent-calls'), peers = await import('./annex-peers'), identity = await import('./annex-identity');
  const settings = await import('./annex-settings'), membership = await import('./annex-network-membership');
  const { createAnnexDeliveryStore } = await import('./annex-delivery-store');
  const { sendPrivateJson } = await import('./annex-private-read');
  const spy = [vi.spyOn(peers, 'listPeers').mockReturnValue([{ fingerprint: machine, role: 'member', kind: 'desktop', pairingId: 'other-pair', publicKey: 'inert', tlsCertificateFingerprint: 'inert' } as never]),
    vi.spyOn(identity, 'getIdentity').mockReturnValue({ fingerprint: LOCAL } as never), vi.spyOn(settings, 'networkEnabled').mockReturnValue(true),
    vi.spyOn(membership, 'ownPairing').mockReturnValue({ id: 'self-pair', joinedAt: '' })];
  let stop = () => {};
  try {
    await grants('agent.sleep', 'allow'); actual.agentRegistry.register('target', { projectPath: '/project', cwd: '/project', orchestrator: 'claude-code', runtime: 'pty' });
    vi.mocked(sleepAgent).mockImplementationOnce(async input => {
      input.assertAuthorized?.();
      if (mode !== 'already_sleeping') actual.agentRegistry.untrack('target');
      if (mode === 'replacement') actual.agentRegistry.register('target', { projectPath: '/other', cwd: '/other', orchestrator: 'claude-code', runtime: 'pty' });
      return { content: [{ type: 'text', text: JSON.stringify({ status: mode === 'already_sleeping' ? mode : 'sleeping' }) }] };
    });
    stop = calls.startAgentCalls({ transport: { connected: () => true, post: vi.fn(), onConnected: () => () => {}, machineName: () => 'fixture' },
      runTool: vi.fn(), describeLocalAgent: async () => undefined, groupReceiver: nativeGroupCallReceiver, deliveryStore: createAnnexDeliveryStore('sleep-publication.json') });
    let publication = () => {};
    const outcome = await calls.receiveAgentCall(machine, { ...body(), callId: 'sleep-' + mode, epoch: { sender: 'other-pair', receiver: 'self-pair' }, groupIssuedAt: new Date().toISOString() }, Date.now(),
      { key: 'original', assertOperation: () => {}, assertRequest: () => {}, bindPublication: current => { publication = current; } });
    const bytes: string[] = [], response = { destroyed: false, statusCode: 200, setHeader: () => {}, end: (body: string) => bytes.push(body) };
    sendPrivateJson(response, 200, outcome, publication);
    if (mode === 'replacement') { expect(response.statusCode).toBe(403); expect(bytes).toEqual(['{"error":"authorization_revoked"}']); expect(actual.agentRegistry.get('target')?.projectPath).toBe('/other'); }
    else { expect(response.statusCode).toBe(200); expect(outcome).toMatchObject({ delivery: { state: 'delivered' } }); expect(bytes[0]).toContain(mode); }
  } finally { stop(); actual.agentRegistry.untrack('target'); mocked.get = get; for (const s of spy) s.mockRestore(); }
});
it.each(['preview_provider', 'change_provider'])('does not enable recipient %s through a group envelope', async tool => {
  const result = await nativeGroupCallReceiver.capture(machine, { ...body(), tool, args: {} }, () => {}).run(() => {});
  expect(result).toEqual({ kind: 'refused', code: 'group_tool_unsupported' });
  expect(fx.effects).toBe(0); expect(listGrantRequests()).toEqual([]);
});
// A person answering Ask by saving the caller's permissions (Allow always) moves the revision this call was
// captured under. Only that, and only for the pending call it answers.
const asPerson = <T>(run: () => Promise<T>) => withSettingsSurface('ui', 'person', run);
async function answeredAsk() {
  await grants('agent.sleep', 'ask');
  const admission = nativeGroupCallReceiver.capture(machine, body(), () => {});
  const first = await admission.run(() => {}); if (first.kind !== 'pending') throw new Error('pending expected');
  takeGrantRequest(first.requestIds[0], true); finishGrantAnswer(first.requestIds[0]);
  return { admission, ids: first.requestIds };
}
it("lets the pending call's follow-up run after the person saves an Allow always grant", async () => {
  const { admission, ids } = await answeredAsk();
  await asPerson(() => grants('agent.sleep', 'allow'));
  expect(await admission.run(() => {}, ids)).toMatchObject({ kind: 'completed' });
  expect(fx.effects).toBe(1);
});
it('does not let a person turning the permission off be overtaken by the earlier approval', async () => {
  const { admission, ids } = await answeredAsk();
  await asPerson(() => grants('agent.sleep', 'off'));
  expect(await admission.run(() => {}, ids)).toMatchObject({ kind: 'refused' });
  expect(fx.effects).toBe(0);
});
it('still retires the pending call when the same change did not come from a person', async () => {
  const { admission, ids } = await answeredAsk();
  await grants('agent.sleep', 'allow');
  await expect(admission.run(() => {}, ids)).rejects.toThrow('group_call_authorization_retired');
  expect(fx.effects).toBe(0);
});
it('still retires the pending call when another change followed the person\'s save', async () => {
  const { admission, ids } = await answeredAsk();
  await asPerson(() => grants('agent.sleep', 'allow'));
  await withSettingsSurface('mcp', 'agent', () => grants('agent.sleep', 'allow'));
  await expect(admission.run(() => {}, ids)).rejects.toThrow('group_call_authorization_retired');
  expect(fx.effects).toBe(0);
});
it('does not move the basis of another call that has no pending answer', async () => {
  await grants('agent.sleep', 'ask');
  const other = nativeGroupCallReceiver.capture(machine, { ...body(), callId: 'another-operation' }, () => {});
  await asPerson(() => grants('agent.sleep', 'allow'));
  await expect(other.run(() => {})).rejects.toThrow('group_call_authorization_retired');
  expect(fx.effects).toBe(0);
});

// The group queue covers the membership read and the approvals, not the native stop or start (#4131).
it('releases the group queue before the native stop, so a board or membership write is not held behind it', async () => {
  await grants('agent.sleep', 'allow');
  const admission = nativeGroupCallReceiver.capture(machine, body(), () => {});
  let written = false;
  fx.prepare = async () => {
    const write = (async () => { await groupProjectHostForTest.exclusive('gp', async () => { written = true; }); })();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        write,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('group queue still held during native prepare')), 500);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  };
  expect(await admission.run(() => {})).toMatchObject({ kind: 'completed' });
  expect(fx.heldAtEffect).toBe(0); expect(written).toBe(true); expect(fx.effects).toBe(1);
});
it.each(['sleep_agent', 'wake_agent'] as const)('releases the group queue before native %s too', async tool => {
  await grants(tool === 'sleep_agent' ? 'agent.sleep' : 'agent.wake', 'allow');
  const admission = nativeGroupCallReceiver.capture(machine, { ...body(), tool, args: {} }, () => {});
  fx.prepare = async () => { fx.heldAtEffect = fx.queueHeld; };
  expect(await admission.run(() => {})).toMatchObject({ kind: 'completed' });
  expect(fx.heldAtEffect).toBe(0);
});
it.each(['sleep_agent', 'wake_agent'] as const)('refuses the %s effect when membership changes between the read and the effect', async tool => {
  await grants(tool === 'sleep_agent' ? 'agent.sleep' : 'agent.wake', 'allow');
  const admission = nativeGroupCallReceiver.capture(machine, { ...body(), tool, args: {} }, () => {});
  fx.onMembershipRead = read => { if (read === 1) fx.membership = 'changed after the read'; };
  await expect(admission.run(() => {})).rejects.toThrow('group_call_membership_retired');
  expect(fx.effects).toBe(0);
});
it('refuses the effect when the member is removed between the read and the effect', async () => {
  await grants('agent.sleep', 'allow');
  const admission = nativeGroupCallReceiver.capture(machine, body(), () => {});
  // The first membership read (inside the queue) still lists both; the read before the effect does not.
  fx.onMembershipRead = read => { if (read === 2) fx.members = fx.members.filter(row => row.address !== 'target'); };
  await expect(admission.run(() => {})).rejects.toThrow('group_call_membership_retired');
  expect(fx.effects).toBe(0);
});

it.each(['off', 'ask', 'allow'] as const)('compact independently requires the concrete agent.reset grant: %s', async mode => {
  await grants('agent.reset', mode);
  const compact = vi.fn(async (check?: () => void) => { check?.(); fx.effects++; });
  compactFx.runtime = { kind: 'chat', isRunning: () => true, getSessionId: () => compactFx.session, compact };
  const call = { ...body(), tool: 'compact_agent', args: {} };
  const admission = nativeGroupCallReceiver.capture(machine, call, () => {}), first = await admission.run(() => {});
  expect(first.kind).toBe(mode === 'ask' ? 'pending' : mode === 'allow' ? 'completed' : 'refused');
  if (mode === 'ask') {
    if (first.kind !== 'pending') throw new Error('pending expected');
    first.requestIds.forEach(id => { takeGrantRequest(id, true); finishGrantAnswer(id); });
    expect(await admission.run(() => {}, first.requestIds)).toMatchObject({ kind: 'completed' });
  }
  expect(compact).toHaveBeenCalledTimes(mode === 'off' ? 0 : 1);
  expect(fx.effects).toBe(mode === 'off' ? 0 : 1);
  if (first.kind === 'completed') expect(JSON.parse((first.result.content[0] as { text: string }).text)).toMatchObject({ status: 'submitted', providerCompletion: 'unconfirmed' });
});

it.each(['request', 'registration', 'runtime', 'session', 'pty'] as const)('compact withholds effect after %s retirement in deferred discovery', async change => {
  await grants('agent.reset', 'allow'); let live = true;
  const compact = vi.fn(async (check?: () => void) => { check?.(); fx.effects++; });
  compactFx.runtime = { kind: change === 'pty' ? 'pty' : 'chat', isRunning: () => true, getSessionId: () => compactFx.session, compact };
  const admission = nativeGroupCallReceiver.capture(machine, { ...body(), tool: 'compact_agent', args: {} }, () => { if (!live) throw new Error('retired'); });
  fx.discover = async () => {
    if (change === 'request') live = false;
    if (change === 'registration') fx.target = { ...fx.target! };
    if (change === 'runtime') compactFx.runtime = { ...compactFx.runtime };
    if (change === 'session') compactFx.session = 'replacement';
    if (change === 'pty') compactFx.process = 'replacement';
  };
  await expect(admission.run(() => {})).rejects.toThrow(); expect(compact).not.toHaveBeenCalled(); expect(fx.effects).toBe(0); expect(listGrantRequests()).toEqual([]);
});

it('compact rejects wire-supplied guard/args instead of consuming them as authority', async () => {
  await grants('agent.reset', 'allow'); compactFx.runtime = { kind: 'chat', isRunning: () => true, getSessionId: () => compactFx.session };
  const admission = nativeGroupCallReceiver.capture(machine, { ...body(), tool: 'compact_agent', args: { assertAuthorized: 'forged' } }, () => {});
  expect(await admission.run(() => {})).toEqual({ kind: 'refused', code: 'invalid_group_args' }); expect(fx.effects).toBe(0); expect(listGrantRequests()).toEqual([]);
});

it.each(['pair', 'membership', 'grant', 'disabled'] as const)('compact preparation and native guard retain original %s authorization', async change => {
  await grants('agent.reset', 'allow'); let live = true;
  compactFx.runtime = { kind: 'chat', isRunning: () => true, getSessionId: () => compactFx.session, compact: async (check: () => void) => {
    if (change === 'pair') live = false;
    if (change === 'membership') fx.membership = 'replacement';
    if (change === 'disabled') fx.disabled = true;
    if (change === 'grant') await updateAgentGrantChanges(address, old => old);
    check(); fx.effects++;
  } };
  const admission = nativeGroupCallReceiver.capture(machine, { ...body(), tool: 'compact_agent', args: {} }, () => { if (!live) throw new Error('retired'); });
  // Membership is synchronously observed through the existing read snapshot check; pair/grant through native guard.
  if (change === 'membership' || change === 'disabled') fx.onMembershipRead = read => { if (read === 1) { if (change === 'membership') fx.membership = 'replacement'; else fx.disabled = true; } };
  if (change === 'disabled') expect(await admission.run(() => {})).toMatchObject({ kind: 'refused', code: 'group_tool_disabled' });
  else await expect(admission.run(() => {})).rejects.toThrow();
  expect(fx.effects).toBe(0);
});

it.each(['off', 'ask', 'allow'] as const)('clear independently requires the concrete agent.reset grant: %s', async mode => {
  await grants('agent.reset', mode);
  const compact = vi.fn(async (check?: () => void) => { check?.(); fx.effects++; });
  compactFx.runtime = { kind: 'chat', isRunning: () => true, getSessionId: () => compactFx.session, clearContext: compact };
  const call = { ...body(), tool: 'clear_agent', args: {} };
  const admission = nativeGroupCallReceiver.capture(machine, call, () => {}), first = await admission.run(() => {});
  expect(first.kind).toBe(mode === 'ask' ? 'pending' : mode === 'allow' ? 'completed' : 'refused');
  if (mode === 'ask') {
    if (first.kind !== 'pending') throw new Error('pending expected');
    first.requestIds.forEach(id => { takeGrantRequest(id, true); finishGrantAnswer(id); });
    expect(await admission.run(() => {})).toMatchObject({ kind: 'pending' });
    expect(await admission.run(() => {}, ['wrong-call'])).toMatchObject({ kind: 'refused', code: 'approval_changed' });
    expect(fx.effects).toBe(0);
    expect(await admission.run(() => {}, first.requestIds)).toMatchObject({ kind: 'completed' });
  }
  expect(compact).toHaveBeenCalledTimes(mode === 'off' ? 0 : 1);
  expect(fx.effects).toBe(mode === 'off' ? 0 : 1);
  if (first.kind === 'completed') expect(JSON.parse((first.result.content[0] as { text: string }).text)).toMatchObject({ status: 'submitted', providerCompletion: 'unconfirmed' });
});

it.each(['request', 'registration', 'runtime', 'session', 'pty'] as const)('clear withholds effect after %s retirement in deferred discovery', async change => {
  await grants('agent.reset', 'allow'); let live = true;
  const compact = vi.fn(async (check?: () => void) => { check?.(); fx.effects++; });
  compactFx.runtime = { kind: change === 'pty' ? 'pty' : 'chat', isRunning: () => true, getSessionId: () => compactFx.session, clearContext: compact };
  const admission = nativeGroupCallReceiver.capture(machine, { ...body(), tool: 'clear_agent', args: {} }, () => { if (!live) throw new Error('retired'); });
  fx.discover = async () => {
    if (change === 'request') live = false;
    if (change === 'registration') fx.target = { ...fx.target! };
    if (change === 'runtime') compactFx.runtime = { ...compactFx.runtime };
    if (change === 'session') compactFx.session = 'replacement';
    if (change === 'pty') compactFx.process = 'replacement';
  };
  await expect(admission.run(() => {})).rejects.toThrow(); expect(compact).not.toHaveBeenCalled(); expect(fx.effects).toBe(0); expect(listGrantRequests()).toEqual([]);
});

it('clear rejects wire-supplied guard/args instead of consuming them as authority', async () => {
  await grants('agent.reset', 'allow'); compactFx.runtime = { kind: 'chat', isRunning: () => true, getSessionId: () => compactFx.session };
  const admission = nativeGroupCallReceiver.capture(machine, { ...body(), tool: 'clear_agent', args: { assertAuthorized: 'forged' } }, () => {});
  expect(await admission.run(() => {})).toEqual({ kind: 'refused', code: 'invalid_group_args' }); expect(fx.effects).toBe(0); expect(listGrantRequests()).toEqual([]);
});

it.each(['pair', 'membership', 'grant', 'disabled'] as const)('clear preparation and native guard retain original %s authorization', async change => {
  await grants('agent.reset', 'allow'); let live = true;
  compactFx.runtime = { kind: 'chat', isRunning: () => true, getSessionId: () => compactFx.session, clearContext: async (check: () => void) => {
    if (change === 'pair') live = false;
    if (change === 'membership') fx.membership = 'replacement';
    if (change === 'disabled') fx.disabled = true;
    if (change === 'grant') await updateAgentGrantChanges(address, old => old);
    check(); fx.effects++;
  } };
  const admission = nativeGroupCallReceiver.capture(machine, { ...body(), tool: 'clear_agent', args: {} }, () => { if (!live) throw new Error('retired'); });
  // Membership is synchronously observed through the existing read snapshot check; pair/grant through native guard.
  if (change === 'membership' || change === 'disabled') fx.onMembershipRead = read => { if (read === 1) { if (change === 'membership') fx.membership = 'replacement'; else fx.disabled = true; } };
  if (change === 'disabled') expect(await admission.run(() => {})).toMatchObject({ kind: 'refused', code: 'group_tool_disabled' });
  else await expect(admission.run(() => {})).rejects.toThrow();
  expect(fx.effects).toBe(0);
});

it('clear owns only its session transition, never replays an attempted clear', async () => {
  await grants('agent.reset', 'allow');
  const clearContext = vi.fn(async (check: () => void) => { check(); compactFx.session = 'new-owned-session'; check(); fx.effects++; });
  compactFx.runtime = { kind: 'chat', isRunning: () => true, getSessionId: () => compactFx.session, clearContext };
  const admission = nativeGroupCallReceiver.capture(machine, { ...body(), tool: 'clear_agent', args: {} }, () => {});
  const result = await admission.run(() => {}); expect(result.kind).toBe('completed');
  if (result.kind !== 'completed') throw new Error('completed expected');
  expect(JSON.parse((result.result.content[0] as { text: string }).text)).toEqual({ agentId: 'target', action: 'clear', status: 'submitted', providerCompletion: 'unconfirmed' });
  await expect(admission.run(() => {})).rejects.toThrow('already_attempted'); expect(clearContext).toHaveBeenCalledOnce();
});

it('clear partial failure propagates without a completion claim or silent retry', async () => {
  await grants('agent.reset', 'allow');
  const clearContext = vi.fn(async (check: () => void) => { check(); fx.effects++; throw new Error('retired after old close'); });
  compactFx.runtime = { kind: 'chat', isRunning: () => true, getSessionId: () => compactFx.session, clearContext };
  const admission = nativeGroupCallReceiver.capture(machine, { ...body(), tool: 'clear_agent', args: {} }, () => {});
  await expect(admission.run(() => {})).rejects.toThrow('retired after old close');
  await expect(admission.run(() => {})).rejects.toThrow('already_attempted'); expect(fx.effects).toBe(1);
});

it.each([['compact_agent', '/compact'], ['clear_agent', '/clear']] as const)('%s reaches a running terminal agent through the real runtime lookup, and only the run it was asked for', async (tool, command) => {
  await grants('agent.reset', 'allow');
  const { getAgentRuntime } = await vi.importActual<typeof import('./agent-runtime')>('./agent-runtime');
  compactFx.realRuntime = getAgentRuntime;
  const terminal = () => ({ projectPath: '/project', cwd: '/project', orchestrator: 'claude-code', runtime: 'pty', nonce: 'run' });
  fx.target = terminal();
  const runtime = getAgentRuntime('target')!;
  vi.spyOn(runtime, 'getTurnState').mockReturnValue('idle');
  expect((await nativeGroupCallReceiver.capture(machine, { ...body(), tool, args: {} }, () => {}).run(() => {})).kind).toBe('completed');
  expect(compactFx.written).toEqual([command, '\r']);
  // The same process and nonce, registered again: another run.
  const later = nativeGroupCallReceiver.capture(machine, { ...body(), callId: 'later', tool, args: {} }, () => {});
  fx.discover = async () => { fx.target = terminal(); };
  await expect(later.run(() => {})).rejects.toThrow('group_compact_runtime_retired');
  expect(compactFx.written).toHaveLength(2);
});

it.each(['compact_agent', 'clear_agent'] as const)('%s waits for a terminal that takes a command, and is refused while it starts, stops or shows a prompt', async tool => {
  await grants('agent.reset', 'allow');
  const effect = vi.fn(async (check: () => void) => { check(); fx.effects++; });
  compactFx.runtime = { kind: 'pty', isRunning: () => true, getTurnState: () => compactFx.turn, compact: effect, clearContext: effect };
  const call = (callId: string) => nativeGroupCallReceiver.capture(machine, { ...body(), callId, tool, args: {} }, () => {}).run(() => {});
  const refused = { kind: 'refused', code: tool === 'compact_agent' ? 'group_compact_unavailable' : 'group_clear_unavailable' };
  for (const readiness of ['starting', 'stopping']) { compactFx.readiness = readiness; expect(await call(readiness)).toEqual(refused); }
  compactFx.readiness = 'running';
  for (const turn of ['waiting_permission', 'waiting_input']) { compactFx.turn = turn; expect(await call(turn)).toEqual(refused); }
  expect(effect).not.toHaveBeenCalled();
  // A prompt that appears while the terminal's command is being prepared stops it too.
  compactFx.turn = 'unknown';
  effect.mockImplementationOnce(async check => { compactFx.turn = 'waiting_permission'; check(); fx.effects++; });
  await expect(call('late')).rejects.toThrow('group_call_terminal_not_ready'); expect(fx.effects).toBe(0);
  compactFx.turn = 'unknown'; expect((await call('ready')).kind).toBe('completed'); expect(fx.effects).toBe(1);
});
