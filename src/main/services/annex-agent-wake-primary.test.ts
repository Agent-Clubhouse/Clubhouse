/** Native saved-primary regressions; no provider or paid prompt starts. */
import { beforeEach, afterEach, it, expect, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
const fx = vi.hoisted(() => ({ home: '', root: '', grant: 'allow' as 'allow' | 'ask', creates: 0, beforeCreate: undefined as undefined | (() => Promise<void>) }));
vi.mock('electron', () => ({ app: { getPath: () => fx.home, isPackaged: false, on: vi.fn() } }));
vi.mock('fs', async original => ({ ...await original<typeof import('fs')>(), watch: vi.fn() }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./settings-audit', async original => ({ ...await original<typeof import('./settings-audit')>(), auditChanged: vi.fn(), auditChanges: vi.fn() }));
vi.mock('./clubhouse-mcp/grant-check', () => ({ callerGrants: () => [], decideGrant: () => ({ outcome: fx.grant }) }));
vi.mock('./grant-telemetry', () => ({ recordGrantRequest: vi.fn() }));
vi.mock('./agent-grants-service', () => ({ setAgentGrant: vi.fn() }));
vi.mock('./agent-grants-store', () => ({ getAgentGrantRevision: () => 'original' }));
vi.mock('./agent-registry', () => ({ agentRegistry: { get: () => undefined } }));
vi.mock('./project-store', () => ({ peekProjects: async () => [{ path: fx.root }], projectRegistryMutationState: () => ({ pending: false, generation: 1 }) }));
vi.mock('./agent-system', () => ({ resolveOrchestrator: vi.fn(), isAgentRunning: () => false, isAgentStarting: () => false, isAgentStopping: () => false,
  spawnAgent: async (params: { beforeCreate?: () => void }) => { await fx.beforeCreate?.(); params.beforeCreate?.(); fx.creates++; },
}));
vi.mock('./agent-runtime', () => ({ getAgentRuntime: () => undefined }));
vi.mock('./helper-index', () => ({ listHelpersEverywhere: async () => [] }));
vi.mock('./clubhouse-mcp/binding-manager', () => ({ bindingManager: { getBindingsForAgent: () => [] } }));
vi.mock('./clubhouse-mcp/tools/helper-delivery', () => ({ deliverNow: vi.fn(), deliverHelperUpdate: vi.fn(async () => 'delivered') }));
vi.mock('../util/ipc-broadcast', () => ({ broadcastToAllWindows: vi.fn() }));
import { nativeWakeGrantReceiver } from './annex-agent-wake-grants';
import { updateDurableConfig, flushAgentConfig, clearAgentConfigCache, peekCachedDurableConfig, getDurableConfig } from './agent-config';
import { wakeWiredAgent } from './clubhouse-mcp/tools/agent-lifecycle';
import { answerGrantRequest } from './grant-request-answers';
import { withSettingsSurface } from './settings-audit';
import { _resetGrantRequestsForTesting } from './grant-requests';
let primary: string;
const id = 'durable_primary_fixture';
const machine = Array(16).fill('ab').join(':');
beforeEach(async () => {
  _resetGrantRequestsForTesting(); fx.grant = 'allow'; fx.creates = 0; fx.beforeCreate = undefined;
  fx.home = await fsp.mkdtemp(path.join(os.tmpdir(), 'annex-wake-primary-')); fx.root = path.join(fx.home, 'project');
  await fsp.mkdir(path.join(fx.root, '.clubhouse'), { recursive: true }); primary = path.join(fx.root, '.clubhouse', 'agents.json');
  vi.mocked(fs.watch).mockImplementation((() => Object.assign(new EventEmitter(), { close: vi.fn() })) as typeof fs.watch);
  await fsp.writeFile(primary, JSON.stringify([{ id, name: 'Original', color: 'blue', createdAt: 'original', worktreePath: path.join(fx.root, 'original-worktree'), sandbox: 'workspace-write', approvalPolicy: 'on-request' }]));
  await updateDurableConfig(fx.root, id, { mission: 'Warm valid native cache' }); await flushAgentConfig(fx.root);
});
it('real wake lifecycle refuses saved recipient replacement at its native beforeCreate callback', async () => {
  const admission = nativeWakeGrantReceiver.capture(machine, { v: 1, callId: 'lifecycle-operation', from: { agentId: 'caller', name: 'Caller' }, to: id,
    tool: 'wake_agent', args: { message: 'exact first message' }, wake: { version: 1, issuedAt: new Date().toISOString() }, epoch: { sender: 'sender', receiver: 'receiver' } }, () => {});
  try {
    expect(await admission.prepare()).toEqual({ kind: 'approved' });
    fx.beforeCreate = async () => {
      const rows = JSON.parse(await fsp.readFile(primary, 'utf8')); rows[0].createdAt = 'replacement'; rows[0].worktreePath = path.join(fx.root, 'replacement-worktree');
      await fsp.writeFile(primary, JSON.stringify(rows));
    };
    const result = await wakeWiredAgent({ taskId: 'native-primary', callerId: 'caller', targetId: id, targetName: 'Recipient', mission: 'first message',
      locate: admission.locate, admission: location => { try { admission.current(location); return true; } catch { return false; } } });
    expect.soft(result.isError).toBe(true); expect(fx.creates).toBe(0);
  } finally { admission.dispose(); }
});
afterEach(async () => { _resetGrantRequestsForTesting(); clearAgentConfigCache(); await fsp.rm(fx.home, { recursive: true, force: true }); });
it('one human answer for the original recipient does not authorize its later saved replacement', async () => {
  fx.grant = 'ask';
  const admission = nativeWakeGrantReceiver.capture(machine, { v: 1, callId: 'human-reviewed-operation', from: { agentId: 'caller', name: 'Caller' }, to: id,
    tool: 'wake_agent', args: { message: 'exact human-reviewed first message' }, wake: { version: 1, issuedAt: new Date().toISOString() }, epoch: { sender: 'sender', receiver: 'receiver' } }, () => {});
  try {
    const pending = await admission.prepare(); if (pending.kind !== 'pending') throw new Error('No review card');
    await withSettingsSurface('ui', undefined, () => answerGrantRequest(pending.requestIds[0], true));
    expect(await admission.prepare(pending.requestIds)).toEqual({ kind: 'approved' });
    const location = await admission.locate!(id); expect(location).not.toBeNull();
    const rows = JSON.parse(await fsp.readFile(primary, 'utf8')); rows[0].createdAt = 'replacement'; rows[0].worktreePath = path.join(fx.root, 'replacement-worktree');
    await fsp.writeFile(primary, JSON.stringify(rows));
    expect(() => admission.current(location!)).toThrow();
  } finally { admission.dispose(); }
});
it.each(['replacement', 'removed'] as const)('native beforeCreate admission refuses a %s saved recipient despite a warm unchanged cache', async change => {
  const admission = nativeWakeGrantReceiver.capture(machine, { v: 1, callId: 'main-owned-operation', from: { agentId: 'caller', name: 'Caller' }, to: id,
    tool: 'wake_agent', args: { message: 'exact first message' }, wake: { version: 1, issuedAt: new Date().toISOString() }, epoch: { sender: 'sender', receiver: 'receiver' } }, () => {});
  try {
    expect(await admission.prepare()).toEqual({ kind: 'approved' });
    const location = await admission.locate!(id); expect(location).not.toBeNull();
    const rows = JSON.parse(await fsp.readFile(primary, 'utf8'));
    if (change === 'replacement') { rows[0].createdAt = 'replacement'; rows[0].worktreePath = path.join(fx.root, 'replacement-worktree'); }
    else rows.length = 0;
    await fsp.writeFile(primary, JSON.stringify(rows));
    expect(peekCachedDurableConfig(fx.root, id)?.createdAt).toBe('original');
    // This is the exact location argument retained by wakeWiredAgent.beforeCreate.
    expect(() => admission.current(location!)).toThrow();
  } finally { admission.dispose(); }
});

it('keeps the same admitted target available across an unrelated primary edit', async () => {
  const admission = nativeWakeGrantReceiver.capture(machine, { v: 1, callId: 'same-recipient', from: { agentId: 'caller', name: 'Caller' }, to: id,
    tool: 'wake_agent', args: {}, wake: { version: 1, issuedAt: new Date().toISOString() }, epoch: { sender: 'sender', receiver: 'receiver' } }, () => {});
  try {
    expect(await admission.prepare()).toEqual({ kind: 'approved' });
    const location = await admission.locate!(id);
    const rows = JSON.parse(await fsp.readFile(primary, 'utf8'));
    rows.push({ id: 'unrelated', name: 'Other', createdAt: 'other' });
    await fsp.writeFile(primary, JSON.stringify(rows));
    expect(() => admission.current(location!)).not.toThrow();
  } finally { admission.dispose(); }
});
it('refuses an unreadable primary without recovering it from a valid backup', async () => {
  const admission = nativeWakeGrantReceiver.capture(machine, { v: 1, callId: 'strict-recipient', from: { agentId: 'caller', name: 'Caller' }, to: id,
    tool: 'wake_agent', args: {}, wake: { version: 1, issuedAt: new Date().toISOString() }, epoch: { sender: 'sender', receiver: 'receiver' } }, () => {});
  try {
    expect(await admission.prepare()).toEqual({ kind: 'approved' });
    const location = await admission.locate!(id);
    await fsp.copyFile(primary, `${primary}.bak`);
    const backup = await fsp.readFile(`${primary}.bak`, 'utf8');
    await fsp.writeFile(primary, '{broken');
    expect(() => admission.current(location!)).toThrow();
    expect(await fsp.readFile(primary, 'utf8')).toBe('{broken');
    expect(await fsp.readFile(`${primary}.bak`, 'utf8')).toBe(backup);
  } finally { admission.dispose(); }
});
it('refuses replacement of the admitted project namespace with identical rows', async () => {
  const admission = nativeWakeGrantReceiver.capture(machine, { v: 1, callId: 'namespace-recipient', from: { agentId: 'caller', name: 'Caller' }, to: id,
    tool: 'wake_agent', args: {}, wake: { version: 1, issuedAt: new Date().toISOString() }, epoch: { sender: 'sender', receiver: 'receiver' } }, () => {});
  try {
    expect(await admission.prepare()).toEqual({ kind: 'approved' });
    const location = await admission.locate!(id);
    const rows = await fsp.readFile(primary, 'utf8');
    await fsp.rename(fx.root, `${fx.root}-original`);
    await fsp.mkdir(path.dirname(primary), { recursive: true });
    await fsp.writeFile(primary, rows);
    expect(() => admission.current(location!)).toThrow();
  } finally { admission.dispose(); }
});
it('permits a normal atomic primary rewrite that preserves the admitted target', async () => {
  const admission = nativeWakeGrantReceiver.capture(machine, { v: 1, callId: 'atomic-recipient', from: { agentId: 'caller', name: 'Caller' }, to: id,
    tool: 'wake_agent', args: {}, wake: { version: 1, issuedAt: new Date().toISOString() }, epoch: { sender: 'sender', receiver: 'receiver' } }, () => {});
  try {
    expect(await admission.prepare()).toEqual({ kind: 'approved' });
    const location = await admission.locate!(id);
    const rows = JSON.parse(await fsp.readFile(primary, 'utf8')); rows[0].mission = 'An ordinary nonidentity edit';
    await fsp.writeFile(`${primary}.next`, JSON.stringify(rows));
    await fsp.rename(`${primary}.next`, primary);
    expect(() => admission.current(location!)).not.toThrow();
  } finally { admission.dispose(); }
});

it.each([4, 9])('an identical selected identity has no remote-only size cap (%s MiB mission)', async mib => {
  const admission = nativeWakeGrantReceiver.capture(machine, { v: 1, callId: 'local-size-parity', from: { agentId: 'caller', name: 'Caller' }, to: id,
    tool: 'wake_agent', args: {}, wake: { version: 1, issuedAt: new Date().toISOString() }, epoch: { sender: 'sender', receiver: 'receiver' } }, () => {});
  try {
    expect(await admission.prepare()).toEqual({ kind: 'approved' });
    const location = await admission.locate!(id); expect(location).not.toBeNull();
    const rows = JSON.parse(await fsp.readFile(primary, 'utf8')); rows[0].mission = 'x'.repeat(mib * 1024 * 1024);
    await fsp.writeFile(primary, JSON.stringify(rows));
    expect((await getDurableConfig(fx.root, id, { forLaunch: true }))?.createdAt).toBe('original');
    expect(() => admission.current(location!)).not.toThrow();
  } finally { admission.dispose(); }
});
