/** Real native policy/identity writer, registered primary and target fences; inert runtime/audit/watch leaves. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fsp from 'fs/promises';
import * as syncFs from 'fs';
import * as os from 'os';
import * as path from 'path';
const fixture = vi.hoisted(() => ({ home: '', running: false, beforeAudit: undefined as undefined | (() => Promise<void>), handlers: new Map<string, (...args: unknown[]) => unknown>(), deny: vi.fn(() => { throw new Error('External operation outside native-setting fixture'); }) }));
vi.mock('electron', () => ({ ipcMain: { handle: (name: string, handler: (...args: unknown[]) => unknown) => fixture.handlers.set(name, handler) }, app: { getPath: () => fixture.home, isPackaged: false, on: vi.fn(), once: vi.fn() } }));
vi.mock('child_process', () => ({ exec: fixture.deny, execSync: fixture.deny, execFile: fixture.deny, execFileSync: fixture.deny, spawn: fixture.deny }));
vi.mock('fs', async original => { const actual = await original<typeof import('fs')>(); return { ...actual, watch: vi.fn() }; });
vi.mock('fs/promises', async original => { const actual = await original<typeof import('fs/promises')>(); return { ...actual, rename: vi.fn(actual.rename) }; });
vi.mock('../services/log-service', () => ({ appLog: vi.fn() }));
vi.mock('../services/agent-system', async () => ({ resolveOrchestrator: vi.fn(async (_root: string, id?: string) => (await import('../orchestrators')).getProvider(id ?? 'claude-code')), isAgentRunning: () => fixture.running }));
vi.mock('../services/free-agent-settings', () => ({ accessForNewAgent: fixture.deny, agentAccess: (agent: { access?: string }) => agent.access ?? 'ask', getPermissionMode: () => false, getDefaultAccess: () => 'ask' }));
vi.mock('../services/orchestration-policy', () => ({ carryPersonaOrchestration: fixture.deny, setOrchestrationPolicy: fixture.deny }));
vi.mock('../services/settings-audit', () => ({ auditChanged: vi.fn(async () => { await fixture.beforeAudit?.(); }), auditChanges: vi.fn(), withSettingsSurface: (_surface: unknown, _actor: unknown, run: () => unknown) => run(), projectAuditTarget: () => 'private-project-target' }));
vi.mock('../services/managed-agents/legacy-migration', () => ({ legacyClubhouseModeEnabled: () => false, materializedDefaults: fixture.deny, materializedInstructions: fixture.deny }));
vi.mock('../services/managed-agents/changed-notice', () => ({ noteManagedSettingsChanged: vi.fn() }));
vi.mock('../services/managed-agents', () => ({ managedAgents: fixture.deny }));
vi.mock('../services/agent-grants-service', () => ({ applyTemplateGrants: fixture.deny }));

vi.mock('../services/agent-settings-service', () => ({ readClaudeMd: fixture.deny, writeClaudeMd: fixture.deny }));
vi.mock('../services/config-provenance-service', () => ({ getProjectConfigBreakdown: fixture.deny, removePluginInjectionItem: fixture.deny, saveProjectUserDefaults: fixture.deny }));
vi.mock('../services/plugin-parts', () => ({ setPluginManagedParts: fixture.deny, readPluginManagedParts: fixture.deny }));
import { registerAgentSettingsHandlers } from './agent-settings-handlers';
import { IPC } from '../../shared/ipc-channels';
import { registerBuiltinProviders } from '../orchestrators';
import { clearAgentConfigCache, getDurableConfig } from '../services/agent-config';
import { resolveOrchestrator } from '../services/agent-system';
import { captureAgentInstructionsTarget } from '../services/agent-instructions-target';
import { captureAgentInstructionsFile } from '../services/annex-agent-instructions-host';
import { getProvider } from '../orchestrators';
import { sendPrivateJson } from '../services/annex-private-read';
import { HumanPairingLifetimes } from '../services/annex-human-pairing';
import type { AnnexPeer } from '../../shared/types';
let root: string, worktree: string, primary: string, row: Record<string, unknown>;
beforeEach(async () => {
  fixture.home = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'instructions-local-')));
  root = path.join(fixture.home, 'project'); worktree = path.join(root, 'agent'); primary = path.join(root, '.clubhouse', 'agents.json');
  await fsp.mkdir(path.dirname(primary), { recursive: true }); await fsp.mkdir(worktree); await fsp.mkdir(path.join(fixture.home, '.clubhouse-dev'));
  row = { id: 'selected', name: 'Named human agent', color: 'indigo', createdAt: '2026-01-01T00:00:00.000Z', orchestrator: 'codex-cli', worktreePath: worktree };
  await fsp.writeFile(primary, JSON.stringify([row]));
  await fsp.writeFile(path.join(fixture.home, '.clubhouse-dev', 'projects.json'), JSON.stringify({ version: 1, projects: [{ id: 'project', name: 'Project', path: root, orchestrator: 'claude-code', addedAt: '2026-01-01T00:00:00.000Z' }] }));
  await fsp.writeFile(path.join(worktree, 'AGENTS.md'), 'Codex custom text'); await fsp.writeFile(path.join(worktree, 'CLAUDE.md'), 'Claude custom text');
  fixture.running = false; fixture.beforeAudit = undefined; fixture.handlers.clear(); clearAgentConfigCache(); registerBuiltinProviders(); registerAgentSettingsHandlers();
});
afterEach(async () => { clearAgentConfigCache(); await fsp.rm(fixture.home, { recursive: true, force: true }); expect(fixture.deny).not.toHaveBeenCalled(); });
const read = (folder = worktree) => fixture.handlers.get(IPC.AGENT.READ_INSTRUCTIONS)!({}, folder, root, 'selected');
const save = (text = 'Human edit', folder = worktree) => fixture.handlers.get(IPC.AGENT.SAVE_INSTRUCTIONS)!({}, folder, text, root, 'selected');
it('the actual local IPC uses selected Codex instead of the project default and leaves Claude bytes alone', async () => {
  await getDurableConfig(root, 'selected');
  expect(await read()).toBe('Codex custom text'); await save();
  expect(resolveOrchestrator).toHaveBeenCalledWith(root, 'codex-cli');
  expect(await fsp.readFile(path.join(worktree, 'AGENTS.md'), 'utf8')).toBe('Human edit');
  expect(await fsp.readFile(path.join(worktree, 'CLAUDE.md'), 'utf8')).toBe('Claude custom text');
});
it.each(['provider', 'incarnation', 'root', 'managed', 'running'])('refuses %s drift after actual audit await before any instruction mutation', async kind => {
  fixture.beforeAudit = async () => {
    if (kind === 'provider') row.orchestrator = 'claude-code';
    if (kind === 'incarnation') row.createdAt = 'replacement';
    if (kind === 'root') row.worktreePath = root;
    if (kind === 'managed') row.managed = { version: 1, blocks: [], skills: [], mcps: [] };
    if (kind === 'running') fixture.running = true;
    await fsp.writeFile(primary, JSON.stringify([row]));
  };
  await expect(save()).rejects.toThrow(/agent_instructions_/);
  expect(await fsp.readFile(path.join(worktree, 'AGENTS.md'), 'utf8')).toBe('Codex custom text');
  expect(await fsp.readFile(path.join(worktree, 'CLAUDE.md'), 'utf8')).toBe('Claude custom text');
  expect((await fsp.readdir(worktree)).sort()).toEqual(['AGENTS.md', 'CLAUDE.md']);
});
it('refuses a supplied folder outside the actual registered selection', async () => {
  await expect(read(root)).rejects.toThrow('agent_instructions_target_changed');
  await expect(save('Never', root)).rejects.toThrow('agent_instructions_target_changed');
});
it.each([false, true])('uses and declares a shared project root with an explicit saved root=%s', async explicit => {
  if (explicit) row.worktreePath = root; else delete row.worktreePath; await fsp.writeFile(primary, JSON.stringify([row])); await fsp.writeFile(path.join(root, 'AGENTS.md'), 'Shared text');
  const target = await captureAgentInstructionsTarget(root, 'selected', root);
  try { expect(target.scope).toBe('shared-project-root'); } finally { await target.close(); }
  expect(await read(root)).toBe('Shared text'); await save('Shared human edit', root);
  expect(await fsp.readFile(path.join(root, 'AGENTS.md'), 'utf8')).toBe('Shared human edit');
});
it('preserves local explicit creation on the selected provider without touching another provider file', async () => {
  await fsp.unlink(path.join(worktree, 'AGENTS.md')); expect(await read()).toBe(''); await save('New Codex file');
  expect(await fsp.readFile(path.join(worktree, 'AGENTS.md'), 'utf8')).toBe('New Codex file');
  expect(await fsp.readFile(path.join(worktree, 'CLAUDE.md'), 'utf8')).toBe('Claude custom text');
});

it('refuses an ambiguous saved managed marker instead of treating it as ordinary ownership', async () => {
  row.managed = false; await fsp.writeFile(primary, JSON.stringify([row]));
  await expect(read()).rejects.toThrow('agent_instructions_target_changed'); await expect(save()).rejects.toThrow('agent_instructions_target_changed');
  expect(await fsp.readFile(path.join(worktree, 'AGENTS.md'), 'utf8')).toBe('Codex custom text');
});

it('remote native capture requires an existing complete32KiB source and returns its actual ownership/provider', async () => {
  const source = await captureAgentInstructionsFile(root, 'selected', () => {});
  try { expect(source).toMatchObject({ content: 'Codex custom text', provider: 'codex-cli', relative: 'AGENTS.md', scope: 'agent-worktree' }); }
  finally { await source.close(); }
  await fsp.writeFile(path.join(worktree, 'AGENTS.md'), '🙂'.repeat(8193));
  await expect(captureAgentInstructionsFile(root, 'selected', () => {})).rejects.toThrow('agent_instructions_unavailable');
  await fsp.unlink(path.join(worktree, 'AGENTS.md'));
  await expect(captureAgentInstructionsFile(root, 'selected', () => {})).rejects.toThrow();
  expect(await fsp.readdir(worktree)).toEqual(['CLAUDE.md']);
});
it('withholds a deferred native capture after original authority retires', async () => {
  let finish!: (text: string) => void, began!: () => void, alive = true;
  const started = new Promise<void>(resolve => { began = resolve; });
  vi.spyOn(getProvider('codex-cli')!, 'inspectInstructions').mockImplementationOnce(() => new Promise(resolve => { finish = resolve; began(); }));
  const read = captureAgentInstructionsFile(root, 'selected', () => { if (!alive) throw new Error('original authority retired'); });
  await Promise.race([started, read.then(() => { throw new Error('Expected the deferred native reader'); })]);
  alive = false; finish('Codex custom text');
  await expect(read).rejects.toThrow('original authority retired');
});
it('native remote replacement retains original file and target but has no own admission ledger or retry', async () => {
  const source = await captureAgentInstructionsFile(root, 'selected', () => {}), effect = vi.fn();
  try {
    fixture.running = true;
    await expect(source.replace('Never', effect)).rejects.toThrow('agent_instructions_agent_running'); expect(effect).not.toHaveBeenCalled();
    fixture.running = false;
    expect(await source.replace('Bounded human edit', effect)).toBe(true); expect(effect).toHaveBeenCalledOnce();
    await expect(source.replace('Cannot replay stale source', effect)).rejects.toThrow('agent_instructions_unavailable');
    expect(effect).toHaveBeenCalledOnce(); expect(await fsp.readFile(path.join(worktree, 'AGENTS.md'), 'utf8')).toBe('Bounded human edit');
  } finally { await source.close(); }
});

it('an original native source refuses same-scalar pairing renewal before replacement without a new effect', async () => {
  const peer: AnnexPeer = { fingerprint: 'human', publicKey: 'synthetic-public', tlsCertificateFingerprint: 'same-pin', role: 'controller', kind: 'mobile', pairedAt: 'same-time', lastSeen: '', alias: 'Human', color: 'indigo', icon: 'phone' };
  const lifetimes = new HumanPairingLifetimes(() => ({ peer, session: true }), value => JSON.stringify([value.tlsCertificateFingerprint, value.role, value.pairedAt]));
  const original = lifetimes.capture('human');
  const source = await captureAgentInstructionsFile(root, 'selected', () => { if (!original.current()) throw new Error('authorization_revoked'); });
  const effect = vi.fn();
  try {
    lifetimes.renew('human');
    await expect(source.replace('Never', effect)).rejects.toThrow('authorization_revoked'); expect(effect).not.toHaveBeenCalled();
    expect(await fsp.readFile(path.join(worktree, 'AGENTS.md'), 'utf8')).toBe('Codex custom text');
  } finally { await source.close(); }
});
it('an original native source refuses a same-ID registered replacement before replacement', async () => {
  const source = await captureAgentInstructionsFile(root, 'selected', () => {}), effect = vi.fn();
  try {
    row.createdAt = 'replacement-incarnation'; await fsp.writeFile(primary, JSON.stringify([row]));
    await expect(source.replace('Never', effect)).rejects.toThrow('agent_instructions_target_changed'); expect(effect).not.toHaveBeenCalled();
    expect(await fsp.readFile(path.join(worktree, 'AGENTS.md'), 'utf8')).toBe('Codex custom text');
  } finally { await source.close(); }
});

it('keeps a metadata-only publication witness after closing capture descriptors without reviving native writes', async () => {
  const source = await captureAgentInstructionsFile(root, 'selected', () => {});
  await source.close();
  expect(() => source.publicationCurrent()).not.toThrow();
  const response = { destroyed: false, statusCode: 0, setHeader: vi.fn(), end: vi.fn() };
  expect(sendPrivateJson(response, 200, { text: source.content }, source.publicationCurrent)).toBe(true);
  expect(response.end).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ text: source.content }));
  expect(() => source.current()).toThrow('agent_instructions_target_changed');
  const effect = vi.fn(); await expect(source.replace('Never', effect)).rejects.toThrow('agent_instructions_target_changed');
  expect(effect).not.toHaveBeenCalled();
});
it.each(['pairing', 'file', 'ancestor'] as const)('withholds direct private bytes after %s retires between serialization and first body write', async kind => {
  row.orchestrator = 'copilot-cli'; await fsp.writeFile(primary, JSON.stringify([row]));
  const folder = path.join(worktree, '.github'), file = path.join(folder, 'copilot-instructions.md');
  await fsp.mkdir(folder); await fsp.writeFile(file, 'Private original instruction text');
  const peer: AnnexPeer = { fingerprint: 'human', publicKey: 'synthetic-public', tlsCertificateFingerprint: 'same-pin', role: 'controller', kind: 'mobile', pairedAt: 'same-time', lastSeen: '', alias: 'Human', color: 'indigo', icon: 'phone' };
  const lifetimes = new HumanPairingLifetimes(() => ({ peer, session: true }), value => JSON.stringify([value.tlsCertificateFingerprint, value.role, value.pairedAt]));
  const original = lifetimes.capture('human');
  const source = await captureAgentInstructionsFile(root, 'selected', () => { if (!original.current()) throw new Error('authorization_revoked'); });
  await source.close(); // No open registration handle needs to survive publication or cancellation.
  expect(() => source.publicationCurrent()).not.toThrow();
  const response = { destroyed: false, statusCode: 0, end: vi.fn(), setHeader: vi.fn(() => {
    if (kind === 'pairing') lifetimes.renew('human');
    if (kind === 'file') syncFs.writeFileSync(file, 'Changed file text on host');
    if (kind === 'ancestor') {
      syncFs.renameSync(folder, folder + '-retained'); syncFs.mkdirSync(folder); syncFs.writeFileSync(file, 'Private original instruction text');
    }
  }) };
  expect(sendPrivateJson(response, 200, { text: source.content }, source.publicationCurrent)).toBe(false);
  expect(response.statusCode).toBe(403); expect(response.end).toHaveBeenCalledExactlyOnceWith('{"error":"authorization_revoked"}');
  expect(JSON.stringify(response.end.mock.calls)).not.toContain(source.content);
});

it.each(['file', 'agent'] as const)('versions the original %s incarnation even with equal rendered instruction bytes', async kind => {
  const first = await captureAgentInstructionsFile(root, 'selected', () => {}); await first.close();
  if (kind === 'file') { await fsp.rename(path.join(worktree, 'AGENTS.md'), path.join(worktree, 'retained')); await fsp.writeFile(path.join(worktree, 'AGENTS.md'), first.content); }
  else { row.createdAt = '2026-12-01T00:00:00.000Z'; await fsp.writeFile(primary, JSON.stringify([row])); }
  const next = await captureAgentInstructionsFile(root, 'selected', () => {});
  try {
    expect(first.revision).toMatch(/^[a-f0-9]{64}$/); expect(next.content).toBe(first.content); expect(next.revision).not.toBe(first.revision);
    expect(() => first.publicationCurrent()).toThrow();
  } finally { await next.close(); }
});

it.each(['', null, 'relative-folder', 42])('refuses malformed saved worktree %s instead of falling back to the project root', async value => {
  row.worktreePath = value; await fsp.writeFile(primary, JSON.stringify([row]));
  await fsp.writeFile(path.join(root, 'AGENTS.md'), 'Shared root must remain untouched');
  await expect(read(root)).rejects.toThrow('agent_instructions_target_changed');
  await expect(save('Never', root)).rejects.toThrow('agent_instructions_target_changed');
  expect(await fsp.readFile(path.join(root, 'AGENTS.md'), 'utf8')).toBe('Shared root must remain untouched');
});
