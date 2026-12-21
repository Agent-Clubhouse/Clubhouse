/** Real native policy/identity writer, registered primary and target fences; inert runtime/audit/watch leaves. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'node:crypto';
const fixture = vi.hoisted(() => ({ home: '', deny: vi.fn(() => { throw new Error('External operation outside native-setting fixture'); }) }));
vi.mock('electron', () => ({ app: { getPath: () => fixture.home, isPackaged: false, on: vi.fn(), once: vi.fn() } }));
vi.mock('child_process', () => ({ exec: fixture.deny, execSync: fixture.deny, execFile: fixture.deny, execFileSync: fixture.deny, spawn: fixture.deny }));
vi.mock('fs', async original => { const actual = await original<typeof import('fs')>(); return { ...actual, promises: await import('fs/promises'), watch: vi.fn() }; });
vi.mock('fs/promises', async original => { const actual = await original<typeof import('fs/promises')>(); return { ...actual, rename: vi.fn(actual.rename) }; });
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./agent-system', () => ({ resolveOrchestrator: fixture.deny }));
vi.mock('./free-agent-settings', () => ({ accessForNewAgent: fixture.deny, agentAccess: (agent: { access?: string }) => agent.access ?? 'ask', getPermissionMode: () => false, getDefaultAccess: () => 'ask' }));
vi.mock('./orchestration-policy', () => ({ carryPersonaOrchestration: fixture.deny, setOrchestrationPolicy: fixture.deny }));
vi.mock('./settings-audit', () => ({ auditChanged: vi.fn(), auditChanges: vi.fn() }));
vi.mock('./managed-agents/legacy-migration', () => ({ legacyClubhouseModeEnabled: () => false, materializedDefaults: fixture.deny, materializedInstructions: fixture.deny }));
vi.mock('./managed-agents/changed-notice', () => ({ noteManagedSettingsChanged: vi.fn() }));
vi.mock('./managed-agents', () => ({ managedAgents: fixture.deny }));
vi.mock('./agent-grants-service', () => ({ applyTemplateGrants: fixture.deny }));
import type { AnnexPeer, DurableAgentConfig } from '../../shared/types';
import { clearAgentConfigCache, flushAgentConfig, peekCachedDurableConfig, getDurableConfig, updateDurableConfig, updateDurable, setOrchestrationConfig, onAgentConfigChanged } from './agent-config';
import { MobileExecutionPolicies, policyUpdates } from './mobile-execution-policy';
import { HumanPairingLifetimes } from './annex-human-pairing';
import { appLog } from './log-service';
import { auditChanges } from './settings-audit';
let root: string, primary: string, id: string, ledger: MobileExecutionPolicies;
let peer: AnnexPeer;
let lifetimes: HumanPairingLifetimes;
const project = () => ({ id: 'project', path: root });
const facts = { provider: 'codex-cli', runtime: 'terminal' as const };
beforeEach(async () => {
  fixture.home = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'policy-native-'))); root = path.join(fixture.home, 'project');
  await fsp.mkdir(path.join(root, '.clubhouse'), { recursive: true }); await fsp.mkdir(path.join(fixture.home, '.clubhouse-dev'));
  id = 'durable_' + randomUUID(); primary = path.join(root, '.clubhouse', 'agents.json');
  await fsp.writeFile(primary, JSON.stringify([{ id, name: 'Native fixture', color: 'indigo', createdAt: '2026-01-01T00:00:00.000Z', orchestrator: 'codex-cli', sandbox: 'read-only', approvalPolicy: 'never', access: 'ask', model: 'unchanged-model', icon: 'image' }]));
  await fsp.writeFile(path.join(fixture.home, '.clubhouse-dev', 'projects.json'), JSON.stringify({ version: 1, projects: [{ id: 'project', name: 'Project', path: root, addedAt: '2026-01-01T00:00:00.000Z' }] }));
  vi.mocked(fs.watch).mockImplementation((() => Object.assign(new EventEmitter(), { close: vi.fn() })) as typeof fs.watch);
  peer = { fingerprint: 'human', publicKey: 'fixture-public-key', tlsCertificateFingerprint: 'same-pin', role: 'controller', kind: 'mobile', pairedAt: 'same-time', lastSeen: '', alias: 'Human', color: 'indigo', icon: 'phone' };
  lifetimes = new HumanPairingLifetimes(() => ({ peer, session: true }), value => JSON.stringify([value.tlsCertificateFingerprint, value.role, value.pairedAt]));
  // Provider/CLI probes are deliberately inert; primary registry, target witness,
  // registration lease, cache, settings-file fence and native writer are real.
  ledger = new MobileExecutionPolicies({ facts: () => () => {} });
});
afterEach(async () => { ledger.clear(); clearAgentConfigCache(); await fsp.rm(fixture.home, { recursive: true, force: true }); expect(fixture.deny).not.toHaveBeenCalled(); });
async function read() {
  const original = (await getDurableConfig(root, id))!;
  const pairing = lifetimes.capture('human');
  const current = () => { if (!pairing.current()) throw new Error('original pairing retired'); };
  const token = await ledger.issue(project(), original, facts, pairing.key, current);
  return { original: structuredClone(original), token, owner: pairing.key };
}
async function commit(view: Awaited<ReturnType<typeof read>>, updates = { sandbox: 'workspace-write' as const }, identity?: { name?: string; emoji?: string | null }) {
  const lease = ledger.take(view.token, project(), view.original, view.owner);
  try { await updateDurableConfig(root, id, updates, undefined, lease.precondition, undefined, identity); await flushAgentConfig(root); }
  finally { await lease.release(); }
  return lease;
}
it('accepts one real mixed native cache mutation, preserves the other axis/Access and emits ordinary identity audit', async () => {
  const view = await read(); const snapshots: unknown[] = [];
  const off = onAgentConfigChanged(p => { if (p === root) snapshots.push(peekCachedDurableConfig(root, id)); });
  try { expect((await commit(view, { sandbox: 'workspace-write' }, { name: 'Human renamed', emoji: '🙂' })).accepted()).toBe(true); }
  finally { off(); }
  expect(snapshots).toHaveLength(1);
  expect(snapshots[0]).toMatchObject({ name: 'Human renamed', emoji: '🙂', sandbox: 'workspace-write', approvalPolicy: 'never', access: 'ask' });
  expect(snapshots[0]).not.toHaveProperty('icon');
  expect(JSON.parse(await fsp.readFile(primary, 'utf8'))[0]).toMatchObject(snapshots[0] as object);
  expect(auditChanges).toHaveBeenCalled();
  const exposed = JSON.stringify([vi.mocked(appLog).mock.calls, vi.mocked(auditChanges).mock.calls]);
  expect(exposed).not.toContain(view.token); expect(exposed).not.toContain(view.owner);
  expect(() => ledger.take(view.token, project(), view.original, view.owner)).toThrow('execution_policy_stale');
});
it('refuses same-ID target replacement even when the mutable cache still contains the original', async () => {
  const view = await read(), cached = peekCachedDurableConfig(root, id); const replacement = { ...view.original, createdAt: '2026-12-01T00:00:00.000Z' };
  await fsp.writeFile(primary, JSON.stringify([replacement]));
  await expect(commit(view, { sandbox: 'workspace-write' }, { name: 'Never written' })).rejects.toThrow('execution_policy_stale');
  expect(peekCachedDurableConfig(root, id)).toEqual(cached);
  expect(JSON.parse(await fsp.readFile(primary, 'utf8'))).toEqual([replacement]);
});
it('refuses equal-scalar re-PIN between read and POST with no identity, axis or disk mutation', async () => {
  const view = await read(), cached = peekCachedDurableConfig(root, id), before = await fsp.readFile(primary, 'utf8');
  peer = { ...peer }; lifetimes.renew('human');
  expect(lifetimes.capture('human').key).not.toBe(view.owner);
  expect(() => ledger.take(view.token, project(), view.original, lifetimes.capture('human').key)).toThrow('execution_policy_stale');
  await expect(commit(view, { sandbox: 'workspace-write' }, { name: 'Never written' })).rejects.toThrow('original pairing retired');
  expect(peekCachedDurableConfig(root, id)).toEqual(cached); expect(await fsp.readFile(primary, 'utf8')).toBe(before);
});
it('rechecks pairing after native preparation before accepting any mixed fields', async () => {
  const view = await read(), before = await fsp.readFile(primary, 'utf8');
  const lease = ledger.take(view.token, project(), view.original, view.owner);
  try {
    const precondition = { ...lease.precondition, prepare: async () => { await lease.precondition.prepare(); peer = { ...peer }; lifetimes.renew('human'); } };
    await expect(updateDurableConfig(root, id, { sandbox: 'workspace-write', access: 'auto', idleSleep: 30 }, undefined, precondition, undefined, { name: 'Never', color: 'rose', emoji: null })).rejects.toThrow('original pairing retired');
    expect(lease.accepted()).toBe(false);
    expect(peekCachedDurableConfig(root, id)).toMatchObject(view.original); expect(await fsp.readFile(primary, 'utf8')).toBe(before);
  } finally { await lease.release(); }
});
it('a stale axis refuses combined native orchestration/config/identity with no partial write', async () => {
  const view = await read(); const lease = ledger.take(view.token, project(), view.original, view.owner);
  try {
    await updateDurableConfig(root, id, { approvalPolicy: 'on-request' }); await flushAgentConfig(root);
    const before = await fsp.readFile(primary, 'utf8');
    await expect(setOrchestrationConfig(root, id, { orchestrate: true }, lease.precondition, { sandbox: 'workspace-write', access: 'auto' }, { name: 'Never', color: 'rose' })).rejects.toThrow('execution_policy_stale');
    expect(peekCachedDurableConfig(root, id)).toMatchObject({ name: 'Native fixture', sandbox: 'read-only', approvalPolicy: 'on-request', access: 'ask' });
    expect(peekCachedDurableConfig(root, id)).not.toHaveProperty('orchestration'); expect(await fsp.readFile(primary, 'utf8')).toBe(before);
  } finally { await lease.release(); }
});
it('native orchestration/config/identity accepts atomically and a null clears only its own axis', async () => {
  const view = await read(), lease = ledger.take(view.token, project(), view.original, view.owner);
  try { await setOrchestrationConfig(root, id, { orchestrate: true }, lease.precondition, { approvalPolicy: null, access: 'auto' }, { name: 'Together' }); await flushAgentConfig(root); }
  finally { await lease.release(); }
  expect(JSON.parse(await fsp.readFile(primary, 'utf8'))[0]).toMatchObject({ name: 'Together', orchestration: { orchestrate: true }, sandbox: 'read-only', access: 'auto' });
  expect(peekCachedDurableConfig(root, id)).not.toHaveProperty('approvalPolicy');
});
it('same-path project root replacement retires the original read', async () => {
  const view = await read(); await fsp.rename(root, root + '-retained'); await fsp.mkdir(path.join(root, '.clubhouse'), { recursive: true }); await fsp.writeFile(primary, JSON.stringify([view.original]));
  await expect(commit(view)).rejects.toThrow('execution_policy_stale');
});
it('keeps pure clears available for repair, refuses unsupported positive choices and never rewrites Access', () => {
  const original = { sandbox: 'read-only', approvalPolicy: 'never', access: 'ask' } as DurableAgentConfig;
  expect(policyUpdates(original, { agentId: id, sandbox: null }, { provider: 'claude-code', runtime: 'chat' })).toEqual({ sandbox: null });
  expect(() => policyUpdates(original, { agentId: id, sandbox: 'workspace-write' }, { provider: 'claude-code', runtime: 'chat' })).toThrow('execution_policy_unavailable');
  expect(() => policyUpdates(original, { agentId: id, approvalPolicy: 'untrusted' }, facts)).toThrow('execution_policy_unavailable');
  expect(() => policyUpdates(original, { agentId: id, sandbox: 'workspace-write' }, { ...facts, cliVersion: '0.162.0' })).toThrow('execution_policy_cli_unavailable');
});

it('bounds 128 outstanding original reads, refuses wrong owner, and expires instead of replaying', async () => {
  ledger.clear(); let time = 0;
  ledger = new MobileExecutionPolicies({ facts: () => () => {} }, () => time);
  const view = await read();
  expect(view.token).toMatch(/^[a-f0-9]{48}$/);
  expect(view.token).not.toContain(id); expect(view.token).not.toContain(view.owner);
  expect(() => ledger.take(view.token, project(), view.original, 'another-human')).toThrow('execution_policy_stale');
  for (let i = 1; i < 128; i++) await ledger.issue(project(), view.original, facts, `owner-${i}`, () => {});
  await expect(read()).rejects.toThrow('execution_policy_busy');
  time = 10 * 60_000;
  expect(() => ledger.take(view.token, project(), view.original, view.owner)).toThrow('execution_policy_stale');
  const fresh = await read(); await commit(fresh);
});
it('reserves one read handle during in-flight preparation and refuses a concurrent second use', async () => {
  const view = await read(), lease = ledger.take(view.token, project(), view.original, view.owner);
  try { expect(() => ledger.take(view.token, project(), view.original, view.owner)).toThrow('execution_policy_stale'); }
  finally { await lease.release(); }
  await commit(view);
});
it('unreadable or replaced project settings retire the read without falling back or mutating agent bytes', async () => {
  const view = await read(), before = await fsp.readFile(primary, 'utf8');
  await fsp.writeFile(path.join(root, '.clubhouse', 'settings.json'), '{unreadable');
  await expect(commit(view)).rejects.toThrow(); expect(await fsp.readFile(primary, 'utf8')).toBe(before);
});
it('directory/write failure after acceptance cannot turn a spent handle into a replayable intent', async () => {
  const view = await read(), lease = ledger.take(view.token, project(), view.original, view.owner);
  try {
    await updateDurableConfig(root, id, { sandbox: 'workspace-write' }, undefined, lease.precondition);
    const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises');
    vi.mocked(fsp.rename).mockImplementation(async (from, to) => { if (String(to) === primary) throw Object.assign(new Error('inert disk full'), { code: 'ENOSPC' }); return actual.rename(from, to); });
    await flushAgentConfig(root).catch(() => {});
    expect(lease.accepted()).toBe(true); expect(peekCachedDurableConfig(root, id)?.sandbox).toBe('workspace-write');
    expect(JSON.parse(await fsp.readFile(primary, 'utf8'))[0].sandbox).toBe('read-only');
    expect(() => ledger.take(view.token, project(), view.original, view.owner)).toThrow('execution_policy_stale');
  } finally { await lease.release(); }
});

it('production passive provider/runtime facts admit verified terminal config and refuse unreadable project settings', async () => {
  const { registerBuiltinProviders } = await import('../orchestrators'); registerBuiltinProviders();
  const row = JSON.parse(await fsp.readFile(primary, 'utf8'))[0]; row.runtimeMode = 'terminal'; await fsp.writeFile(primary, JSON.stringify([row]));
  ledger.clear(); ledger = new MobileExecutionPolicies();
  const view = await read(); await commit(view);
  clearAgentConfigCache();
  const saved = JSON.parse(await fsp.readFile(primary, 'utf8'))[0]; delete saved.runtimeMode; await fsp.writeFile(primary, JSON.stringify([saved]));
  await fsp.writeFile(path.join(root, '.clubhouse', 'settings.json'), '{unreadable');
  await expect(read()).rejects.toThrow();
});

it('counts deferred preparations inside the same bound and retires an expired reservation before native acceptance', async () => {
  const { peekProjectsChecked } = await import('./project-store');
  const registry = await peekProjectsChecked({ strict: true });
  const selected = (await getDurableConfig(root, id))!;
  let finish!: () => void;
  const wait = new Promise<void>(resolve => { finish = resolve; });
  ledger.clear(); ledger = new MobileExecutionPolicies({ facts: () => () => {}, projects: async () => { await wait; return registry; } });
  const reads = Array.from({ length: 128 }, (_, i) => ledger.issue(project(), selected, facts, `owner-${i}`, () => {}));
  await expect(ledger.issue(project(), selected, facts, 'original', () => {})).rejects.toThrow('execution_policy_busy');
  finish(); const handles = await Promise.all(reads); expect(new Set(handles).size).toBe(128);
  ledger.clear(); let now = 0; ledger = new MobileExecutionPolicies({ facts: () => () => {} }, () => now);
  const view = await read(), lease = ledger.take(view.token, project(), view.original, view.owner);
  now = 10 * 60_000;
  try { await expect(updateDurableConfig(root, id, { sandbox: null }, undefined, lease.precondition, undefined, { name: 'Never' })).rejects.toThrow('execution_policy_stale'); expect(lease.accepted()).toBe(false); }
  finally { await lease.release(); }
  expect(JSON.parse(await fsp.readFile(primary, 'utf8'))[0]).toMatchObject({ name: 'Native fixture', sandbox: 'read-only' });
});

it('preserves existing launch-wrapper and command-prefix settings without adding a remote-only edit restriction', async () => {
  const settings = JSON.stringify({ launchWrapper: { command: 'inert-never-run' }, agentDefaults: { commandPrefix: 'inert-never-run' } });
  await fsp.writeFile(path.join(root, '.clubhouse', 'settings.json'), settings);
  const view = await read(); await commit(view);
  expect(JSON.parse(await fsp.readFile(primary, 'utf8'))[0]).toMatchObject({ sandbox: 'workspace-write', approvalPolicy: 'never', access: 'ask' });
  expect(await fsp.readFile(path.join(root, '.clubhouse', 'settings.json'), 'utf8')).toBe(settings);
});

it('an intervening native icon edit retires the policy read before mixed emoji/identity/axis acceptance', async () => {
  const view = await read();
  await updateDurable(root, id, { icon: 'newer-native-image' }); await flushAgentConfig(root);
  const afterIcon = await fsp.readFile(primary, 'utf8');
  await expect(commit(view, { sandbox: 'workspace-write' }, { name: 'Never written', emoji: '🙂' })).rejects.toThrow('execution_policy_stale');
  expect(peekCachedDurableConfig(root, id)).toMatchObject({ icon: 'newer-native-image', name: 'Native fixture', sandbox: 'read-only', approvalPolicy: 'never' });
  expect(await fsp.readFile(primary, 'utf8')).toBe(afterIcon);
});

it('isolates outstanding and deferred quota by authenticated owner, including renewed pairing nonces', async () => {
  const selected = (await getDurableConfig(root, id))!;
  for (let i = 0; i < 16; i++) await ledger.issue(project(), selected, facts, `pairing-${i}`, () => {}, 'human-A');
  await expect(ledger.issue(project(), selected, facts, 'renewed-pairing', () => {}, 'human-A')).rejects.toThrow('execution_policy_busy');
  const other = await ledger.issue(project(), selected, facts, 'human-B-pairing', () => {}, 'human-B');
  const lease = ledger.take(other, project(), selected, 'human-B-pairing'); await lease.release();
  ledger.clear();
  const { peekProjectsChecked } = await import('./project-store'); const registry = await peekProjectsChecked({ strict: true });
  let finish!: () => void; const wait = new Promise<void>(resolve => { finish = resolve; });
  ledger = new MobileExecutionPolicies({ facts: () => () => {}, projects: async () => { await wait; return registry; } });
  const pending = Array.from({ length: 16 }, () => ledger.issue(project(), selected, facts, 'same-pairing', () => {}, 'human-A'));
  await expect(ledger.issue(project(), selected, facts, 'renewed', () => {}, 'human-A')).rejects.toThrow('execution_policy_busy');
  const pendingOther = ledger.issue(project(), selected, facts, 'other', () => {}, 'human-B');
  finish(); expect(await Promise.all(pending)).toHaveLength(16); expect(await pendingOther).toMatch(/^[a-f0-9]{48}$/);
});
