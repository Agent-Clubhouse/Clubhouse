/** Real native policy/identity writer, registered primary and target fences; inert runtime/audit/watch leaves. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as fsp from 'fs/promises';
import * as syncFs from 'fs';
import * as os from 'os';
import * as path from 'path';
const fixture = vi.hoisted(() => ({ home: '', running: false, beforeAudit: undefined as undefined | (() => Promise<void>), handlers: new Map<string, (...args: unknown[]) => unknown>(), deny: vi.fn(() => { throw new Error('External operation outside native-setting fixture'); }) }));
vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: vi.fn(() => ({ isDestroyed: () => false })) },
  ipcMain: { handle: (name: string, handler: (...args: unknown[]) => unknown) => fixture.handlers.set(name, handler) },
  app: { getPath: () => fixture.home, isPackaged: false, on: vi.fn(), once: vi.fn() },
}));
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

vi.mock('../services/agent-settings-service', () => ({ readClaudeMd: fixture.deny, writeClaudeMd: fixture.deny, readProjectAgentDefaults: vi.fn() }));
vi.mock('../services/config-provenance-service', () => ({ getProjectConfigBreakdown: fixture.deny, removePluginInjectionItem: fixture.deny, saveProjectUserDefaults: fixture.deny }));
vi.mock('../services/plugin-parts', () => ({ setPluginManagedParts: fixture.deny, readPluginManagedParts: fixture.deny }));
import { registerAgentSettingsHandlers } from './agent-settings-handlers';
import { installTestHostEntryUrl, TEST_HOST_ENTRY_URL } from './__test-utils__/mock-host-event';
import { IPC } from '../../shared/ipc-channels';
import { registerBuiltinProviders } from '../orchestrators';
import { clearAgentConfigCache, getDurableConfig } from '../services/agent-config';
import { resolveOrchestrator } from '../services/agent-system';
import { captureAgentInstructionsTarget } from '../services/agent-instructions-target';
import { captureAgentInstructionsFile, createAnnexAgentInstructions } from '../services/annex-agent-instructions-host';
import { getProvider } from '../orchestrators';
import { sendPrivateJson } from '../services/annex-private-read';
import { HumanPairingLifetimes } from '../services/annex-human-pairing';
import type { AnnexPeer } from '../../shared/types';
import { auditChanged } from '../services/settings-audit';
let root: string, worktree: string, primary: string, row: Record<string, unknown>;
const hosts: ReturnType<typeof createAnnexAgentInstructions>[] = [];
beforeEach(async () => {
  fixture.home = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'instructions-local-')));
  root = path.join(fixture.home, 'project'); worktree = path.join(root, 'agent'); primary = path.join(root, '.clubhouse', 'agents.json');
  await fsp.mkdir(path.dirname(primary), { recursive: true }); await fsp.mkdir(worktree); await fsp.mkdir(path.join(fixture.home, '.clubhouse-dev'));
  row = { id: 'selected', name: 'Named human agent', color: 'indigo', createdAt: '2026-01-01T00:00:00.000Z', orchestrator: 'codex-cli', worktreePath: worktree };
  await fsp.writeFile(primary, JSON.stringify([row]));
  await fsp.writeFile(path.join(fixture.home, '.clubhouse-dev', 'projects.json'), JSON.stringify({ version: 1, projects: [{ id: 'project', name: 'Project', path: root, orchestrator: 'claude-code', addedAt: '2026-01-01T00:00:00.000Z' }] }));
  await fsp.writeFile(path.join(worktree, 'AGENTS.md'), 'Codex custom text'); await fsp.writeFile(path.join(worktree, 'CLAUDE.md'), 'Claude custom text');
  fixture.running = false; fixture.beforeAudit = undefined; fixture.handlers.clear(); clearAgentConfigCache(); installTestHostEntryUrl(); registerBuiltinProviders(); registerAgentSettingsHandlers();
});
afterEach(async () => { for (const host of hosts.splice(0)) host.operations.close(); clearAgentConfigCache(); await fsp.rm(fixture.home, { recursive: true, force: true }); expect(fixture.deny).not.toHaveBeenCalled(); });
const mainFrame = { processId: 1, routingId: 1, url: TEST_HOST_ENTRY_URL };
const sender = { isDestroyed: () => false, getType: () => 'window', mainFrame, on: vi.fn(), once: vi.fn() };
const event = { sender, senderFrame: mainFrame };
const tokens = new Map<string, string>();
const read = async (folder = worktree) => {
  const view = await fixture.handlers.get(IPC.AGENT.READ_INSTRUCTIONS)!(event, folder, root, 'selected') as { text: string; token: string };
  tokens.set(folder, view.token); return view.text;
};
const save = async (text = 'Human edit', folder = worktree) => {
  const result = await fixture.handlers.get(IPC.AGENT.SAVE_INSTRUCTIONS)!(event, tokens.get(folder), text);
  expect(result).toMatchObject({ status: 'saved' }); return result;
};
it('protects folder and Dispatcher saves without an agentId, and rejects another document', async () => {
  const view = await fixture.handlers.get(IPC.AGENT.READ_INSTRUCTIONS)!(event, worktree, root) as { token: string; text: string };
  expect(view.text).toBe('Claude custom text');
  const otherFrame = { processId: 1, routingId: 2, url: TEST_HOST_ENTRY_URL };
  const other = { sender: { ...sender, mainFrame: otherFrame }, senderFrame: otherFrame };
  expect(await fixture.handlers.get(IPC.AGENT.SAVE_INSTRUCTIONS)!(other, view.token, 'NEVER')).toEqual({ status: 'read_retired' });
  expect(await fixture.handlers.get(IPC.AGENT.SAVE_INSTRUCTIONS)!(event, view.token, 'Dispatcher edit')).toMatchObject({ status: 'saved' });
  expect(await fsp.readFile(path.join(worktree, 'CLAUDE.md'), 'utf8')).toBe('Dispatcher edit');
});
it('retires the local read when its document navigates', async () => {
  await read();
  const callback = sender.on.mock.calls.filter(([name]) => name === 'did-start-navigation').slice(-1)[0][1];
  callback();
  expect(await fixture.handlers.get(IPC.AGENT.SAVE_INSTRUCTIONS)!(event, tokens.get(worktree), 'NEVER')).toEqual({ status: 'read_retired' });
  expect(await fsp.readFile(path.join(worktree, 'AGENTS.md'), 'utf8')).toBe('Codex custom text');
});
it('the actual local IPC uses selected Codex instead of the project default and leaves Claude bytes alone', async () => {
  const write = vi.spyOn(getProvider('codex-cli')!, 'writeInstructions');
  await getDurableConfig(root, 'selected');
  expect(await read()).toBe('Codex custom text'); await save();
  expect(resolveOrchestrator).toHaveBeenCalledWith(root, 'codex-cli');
  expect(write).not.toHaveBeenCalled(); // The editor now uses the shared strict writer.
  expect(auditChanged).toHaveBeenCalledWith('agent', 'agent.instructions', 'private-project-target');
  expect(await fsp.readFile(path.join(worktree, 'AGENTS.md'), 'utf8')).toBe('Human edit');
  expect(await fsp.readFile(path.join(worktree, 'CLAUDE.md'), 'utf8')).toBe('Claude custom text');
});
it.each(['provider', 'incarnation', 'root', 'managed', 'running'])('remote replacement refuses %s drift after actual audit await before any instruction mutation', async kind => {
  const source = await captureAgentInstructionsFile(root, 'selected', () => {});
  fixture.beforeAudit = async () => {
    if (kind === 'provider') row.orchestrator = 'claude-code';
    if (kind === 'incarnation') row.createdAt = 'replacement';
    if (kind === 'root') row.worktreePath = root;
    if (kind === 'managed') row.managed = { version: 1, blocks: [], skills: [], mcps: [] };
    if (kind === 'running') fixture.running = true;
    await fsp.writeFile(primary, JSON.stringify([row]));
  };
  try { await expect(source.replace('Never', () => {})).rejects.toThrow(/agent_instructions_/); }
  finally { await source.close(); }
  expect(await fsp.readFile(path.join(worktree, 'AGENTS.md'), 'utf8')).toBe('Codex custom text');
  expect(await fsp.readFile(path.join(worktree, 'CLAUDE.md'), 'utf8')).toBe('Claude custom text');
  expect((await fsp.readdir(worktree)).sort()).toEqual(['AGENTS.md', 'CLAUDE.md']);
});
it('local selection chooses only the provider filename and preserves the legacy supplied folder', async () => {
  await fsp.writeFile(path.join(root, 'AGENTS.md'), 'Local project-folder text');
  expect(await read(root)).toBe('Local project-folder text'); await save('Explicit local folder edit', root);
  expect(await fsp.readFile(path.join(root, 'AGENTS.md'), 'utf8')).toBe('Explicit local folder edit');
  expect(await fsp.readFile(path.join(worktree, 'AGENTS.md'), 'utf8')).toBe('Codex custom text');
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

it('remote capture refuses an ambiguous saved managed marker instead of treating it as ordinary ownership', async () => {
  row.managed = false; await fsp.writeFile(primary, JSON.stringify([row]));
  await expect(captureAgentInstructionsFile(root, 'selected', () => {})).rejects.toThrow('agent_instructions_target_changed');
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

it.each(['', null, 'relative-folder', 42])('remote capture refuses malformed saved worktree %s instead of falling back to the project root', async value => {
  row.worktreePath = value; await fsp.writeFile(primary, JSON.stringify([row]));
  await fsp.writeFile(path.join(root, 'AGENTS.md'), 'Shared root must remain untouched');
  await expect(captureAgentInstructionsFile(root, 'selected', () => {})).rejects.toThrow('agent_instructions_target_changed');
  expect(await fsp.readFile(path.join(root, 'AGENTS.md'), 'utf8')).toBe('Shared root must remain untouched');
});

it.skipIf(process.platform === 'win32')('local Claude override follows CLAUDE.md -> AGENTS.md for read/save and preserves the link', async () => {
  row.orchestrator = 'claude-code'; await fsp.writeFile(primary, JSON.stringify([row]));
  const file = path.join(worktree, 'CLAUDE.md'); await fsp.unlink(file); await fsp.symlink('AGENTS.md', file, 'file');
  const before = await fsp.lstat(file);
  const readProvider = vi.spyOn(getProvider('claude-code')!, 'readInstructions'), writeProvider = vi.spyOn(getProvider('claude-code')!, 'writeInstructions');
  await expect(captureAgentInstructionsFile(root, 'selected', () => {})).rejects.toThrow();
  expect(await read()).toBe('Codex custom text'); await save('Human linked file edit');
  expect(resolveOrchestrator).toHaveBeenCalledWith(root, 'claude-code');
  expect(readProvider).not.toHaveBeenCalled(); expect(writeProvider).not.toHaveBeenCalled(); // Paired capture and strict target writer.
  expect(await fsp.readFile(path.join(worktree, 'AGENTS.md'), 'utf8')).toBe('Human linked file edit');
  expect((await fsp.lstat(file)).isSymbolicLink()).toBe(true); expect((await fsp.lstat(file)).ino).toBe(before.ino); expect(await fsp.readlink(file)).toBe('AGENTS.md');
});
it.each(['non-utf8', 'large'] as const)('local provider retains legacy %s read/write while remote strict capture refuses it', async kind => {
  const bytes = kind === 'non-utf8' ? Buffer.from([0xff, 0x61]) : Buffer.alloc(2 * 1024 * 1024 + 1, 0x61);
  await fsp.writeFile(path.join(worktree, 'AGENTS.md'), bytes);
  await expect(captureAgentInstructionsFile(root, 'selected', () => {})).rejects.toThrow();
  expect(await read()).toBe(bytes.toString('utf8')); await save('Literal local replacement');
  expect(await fsp.readFile(path.join(worktree, 'AGENTS.md'), 'utf8')).toBe('Literal local replacement');
});
it('local native provider resolution has no display-provider or strict registration prerequisite', async () => {
  delete row.orchestrator; delete row.createdAt; row.creation = { state: 'creating' }; await fsp.writeFile(primary, JSON.stringify([row]));
  await fsp.writeFile(path.join(fixture.home, '.clubhouse-dev', 'projects.json'), 'unreadable display registry');
  vi.mocked(resolveOrchestrator).mockImplementation(async () => getProvider('codex-cli')!);
  expect(await read()).toBe('Codex custom text'); await save('Local pending-registration edit');
  expect(resolveOrchestrator).toHaveBeenCalledWith(root);
  expect(await fsp.readFile(path.join(worktree, 'AGENTS.md'), 'utf8')).toBe('Local pending-registration edit');
  expect(await fsp.readFile(path.join(worktree, 'CLAUDE.md'), 'utf8')).toBe('Claude custom text');
});

const target = { projectId: 'project', agentId: 'selected' };
const current = () => {};
const host = () => { const value = createAnnexAgentInstructions(); hosts.push(value); return value; };
const commit = (value: { operation: string; admission: string }) => ({ operation: value.operation, admission: value.admission });
const submit = async (h: ReturnType<typeof host>, owner: string, admission: { operation: string; admission: string }, fence = current) => {
  let work: Promise<void> | undefined;
  await h.operations.submit(owner, commit(admission), fence, value => { work = value; }); await work;
  return h.operations.status(owner, admission.operation, current);
};
it('the real disposable provider/primary bridge reviews full text and applies once under a fresh submit request', async () => {
  const h = host(); let reviewLive = true;
  const reviewCurrent = () => { if (!reviewLive) throw new Error('Ended original read/review request'); };
  const view = await h.read(target, 'original owner epoch', reviewCurrent);
  expect(view.data).toMatchObject({ target, provider: 'codex-cli', content: 'Codex custom text', relative: 'AGENTS.md', scope: 'agent-worktree', editable: true });
  const reviewed = await h.operations.admit('original owner epoch', { target, revision: view.data.revision, content: '\uFEFFFull human text🙂' }, reviewCurrent);
  expect(reviewed.data.summary.content).toBe('\uFEFFFull human text🙂'); reviewed.assertRecoveryCurrent();
  reviewLive = false; expect(() => reviewed.assertRecoveryCurrent()).toThrow();
  const receipt = await submit(h, 'original owner epoch', reviewed.data);
  expect(receipt).toMatchObject({ applied: true, state: 'settled', result: { saved: true } });
  expect(await fsp.readFile(path.join(worktree, 'AGENTS.md'), 'utf8')).toBe('\uFEFFFull human text🙂');
  expect(await h.operations.submit('original owner epoch', commit(reviewed.data), current)).toEqual(receipt);
  expect(await fsp.readFile(path.join(worktree, 'CLAUDE.md'), 'utf8')).toBe('Claude custom text');
  expect(JSON.stringify(receipt)).not.toContain('Full human text'); expect(JSON.stringify(receipt)).not.toContain(root);
});
it('binds view revisions and admissions to the original owner/epoch without sending that key', async () => {
  const h = host(), first = await h.read(target, 'original pairing epoch', current), next = await h.read(target, 'same-pin renewed epoch', current);
  expect(next.data.revision).not.toBe(first.data.revision);
  await expect(h.operations.admit('same-pin renewed epoch', { target, revision: first.data.revision, content: 'Never' }, current)).rejects.toThrow('agent_instructions_stale');
  const reviewed = await h.operations.admit('original pairing epoch', { target, revision: first.data.revision, content: 'Never' }, current);
  await expect(h.operations.submit('same-pin renewed epoch', commit(reviewed.data), current)).rejects.toThrow('agent_instructions_admission_invalid');
  expect(() => h.operations.status('same-pin renewed epoch', reviewed.data.operation, current)).toThrow('agent_instructions_outcome_unknown');
  expect(JSON.stringify(first.data)).not.toContain('original pairing epoch');
  expect(await fsp.readFile(path.join(worktree, 'AGENTS.md'), 'utf8')).toBe('Codex custom text');
});
it.each(['agent', 'file', 'provider', 'running'] as const)('refuses reviewed %s drift before the native write', async kind => {
  const h = host(), view = await h.read(target, 'owner', current);
  const reviewed = await h.operations.admit('owner', { target, revision: view.data.revision, content: 'Never' }, current);
  if (kind === 'agent') { row.createdAt = 'replacement'; await fsp.writeFile(primary, JSON.stringify([row])); }
  if (kind === 'provider') { row.orchestrator = 'claude-code'; await fsp.writeFile(primary, JSON.stringify([row])); }
  if (kind === 'file') { await fsp.rename(path.join(worktree, 'AGENTS.md'), path.join(worktree, 'retained')); await fsp.writeFile(path.join(worktree, 'AGENTS.md'), view.data.content); }
  if (kind === 'running') fixture.running = true;
  expect(await submit(h, 'owner', reviewed.data)).toMatchObject({ applied: false });
  expect(await fsp.readFile(path.join(worktree, 'AGENTS.md'), 'utf8')).toBe('Codex custom text');
  expect(await fsp.readFile(path.join(worktree, 'CLAUDE.md'), 'utf8')).toBe('Claude custom text');
});
it('uses the actual native audit await then refuses original submit authority retirement without mutation', async () => {
  const h = host(), view = await h.read(target, 'owner', current);
  const reviewed = await h.operations.admit('owner', { target, revision: view.data.revision, content: 'Never' }, current);
  let live = true; fixture.beforeAudit = async () => { live = false; };
  expect(await submit(h, 'owner', reviewed.data, () => { if (!live) throw new Error('Retired submit request'); })).toMatchObject({ applied: false });
  expect(await fsp.readFile(path.join(worktree, 'AGENTS.md'), 'utf8')).toBe('Codex custom text');
  expect((await fsp.readdir(worktree)).sort()).toEqual(['AGENTS.md', 'CLAUDE.md']);
});
it.each(['changed', 'replaced', 'removed'] as const)('reports staged-file %s before rename as not applied, without replaying the effect', async drift => {
  const h = host(), view = await h.read(target, 'owner', current);
  const reviewed = await h.operations.admit('owner', { target, revision: view.data.revision, content: 'New intent' }, current);
  const real = await vi.importActual<typeof import('fs/promises')>('fs/promises');
  let injected = false;
  const stat = vi.spyOn(fsp, 'lstat').mockImplementation((async (...args: Parameters<typeof fsp.lstat>) => {
    const result = await real.lstat(...args);
    if (!injected && String(args[0]) === path.join(worktree, 'AGENTS.md')) {
      const temp = (await real.readdir(worktree)).find(name => name.startsWith('AGENTS.md.') && name.endsWith('.tmp'));
      if (temp) {
        injected = true;
        const staged = path.join(worktree, temp);
        if (drift === 'replaced') { await real.rename(staged, staged + '.retained'); await real.writeFile(staged, 'New intent'); }
        if (drift === 'changed') await real.writeFile(staged, 'Changed staged bytes');
        if (drift === 'removed') await real.unlink(staged);
      }
    }
    return result;
  }) as typeof fsp.lstat);
  try {
    const receipt = await submit(h, 'owner', reviewed.data);
    expect(injected).toBe(true);
    expect(receipt).toMatchObject({ state: 'settled', applied: false, error: 'agent_instructions_not_applied' });
    expect(fsp.rename).not.toHaveBeenCalled();
    expect(await h.operations.submit('owner', commit(reviewed.data), current)).toEqual(receipt);
    expect(h.operations.status('owner', reviewed.data.operation, current)).toEqual(receipt);
    expect(fsp.rename).not.toHaveBeenCalled();
    expect(await real.readFile(path.join(worktree, 'AGENTS.md'), 'utf8')).toBe('Codex custom text');
    expect(await real.readFile(path.join(worktree, 'CLAUDE.md'), 'utf8')).toBe('Claude custom text');
    expect((await real.readdir(worktree)).filter(name => name.endsWith('.tmp'))).toEqual([]);
  } finally { stat.mockRestore(); }
});
it.each(['before-completion', 'after-completion'] as const)('retains an honest unknown receipt after a dispatched rename fails %s and never replays the native effect', async failure => {
  const h = host(), view = await h.read(target, 'owner', current);
  const reviewed = await h.operations.admit('owner', { target, revision: view.data.revision, content: 'New intent' }, current);
  const real = await vi.importActual<typeof import('fs/promises')>('fs/promises');
  vi.mocked(fsp.rename).mockImplementationOnce(async (...args) => {
    if (failure === 'after-completion') await real.rename(...args);
    throw new Error('Private installer-independent I/O detail');
  });
  const receipt = await submit(h, 'owner', reviewed.data);
  expect(receipt).toMatchObject({ applied: null, error: 'agent_instructions_outcome_unknown' });
  const calls = vi.mocked(fsp.rename).mock.calls.length;
  expect(await h.operations.submit('owner', commit(reviewed.data), current)).toEqual(receipt);
  expect(h.operations.status('owner', reviewed.data.operation, current)).toEqual(receipt);
  expect(vi.mocked(fsp.rename).mock.calls.length).toBe(calls);
  expect(JSON.stringify(receipt)).not.toContain('Private');
  expect(await fsp.readFile(path.join(worktree, 'AGENTS.md'), 'utf8')).toBe(failure === 'after-completion' ? 'New intent' : 'Codex custom text');
});
it('does not issue a usable read or admission for an absent primary, wrong project or unbounded/foreign fields', async () => {
  const h = host();
  await expect(h.read({ ...target, projectId: 'other' }, 'owner', current)).rejects.toThrow();
  await fsp.unlink(path.join(worktree, 'AGENTS.md'));
  await expect(h.read(target, 'owner', current)).rejects.toThrow();
  await expect(h.operations.admit('owner', { target, revision: 'a'.repeat(64), content: 'x'.repeat(32769) }, current)).rejects.toThrow('agent_instructions_invalid');
  await expect(h.operations.admit('owner', { target, revision: 'a'.repeat(64), content: 'Never', path: '/controller/path' }, current)).rejects.toThrow('agent_instructions_invalid');
  expect(await fsp.readdir(worktree)).toEqual(['CLAUDE.md']);
});
it.each(['before-review', 'after-temporary-write'] as const)('refuses equal-scalar re-PIN %s with the actual lifetime and native file writer', async stage => {
  const peer: AnnexPeer = { fingerprint: 'human', publicKey: 'synthetic-public', tlsCertificateFingerprint: 'same-pin', role: 'controller', kind: 'mobile', pairedAt: 'same-time', lastSeen: '', alias: 'Human', color: 'indigo', icon: 'phone' };
  const lifetimes = new HumanPairingLifetimes(() => ({ peer, session: true }), value => JSON.stringify([value.tlsCertificateFingerprint, value.role, value.pairedAt]));
  const original = lifetimes.capture('human'), check = () => { if (!original.current()) throw new Error('Retired original pairing'); };
  const h = host(), view = await h.read(target, original.key, check);
  const intent = { target, revision: view.data.revision, content: 'Never under renewed authority' };
  if (stage === 'before-review') {
    lifetimes.renew('human'); const fresh = lifetimes.capture('human');
    expect(peer.tlsCertificateFingerprint).toBe('same-pin'); expect(peer.pairedAt).toBe('same-time'); expect(fresh.key).not.toBe(original.key);
    await expect(h.operations.admit(fresh.key, intent, current)).rejects.toThrow('agent_instructions_stale');
  } else {
    const reviewed = await h.operations.admit(original.key, intent, check), real = await vi.importActual<typeof import('fs/promises')>('fs/promises');
    const writes = vi.spyOn(fsp, 'writeFile').mockImplementation(async (...args) => { await real.writeFile(...args); lifetimes.renew('human'); });
    const renames = vi.mocked(fsp.rename).mock.calls.length;
    try {
      expect(await submit(h, original.key, reviewed.data, check)).toMatchObject({ applied: false });
      expect(writes).toHaveBeenCalledOnce(); expect(vi.mocked(fsp.rename).mock.calls.length).toBe(renames);
    } finally { writes.mockRestore(); }
    expect((await fsp.readdir(worktree)).sort()).toEqual(['AGENTS.md', 'CLAUDE.md']);
  }
  expect(await fsp.readFile(path.join(worktree, 'AGENTS.md'), 'utf8')).toBe('Codex custom text');
});
