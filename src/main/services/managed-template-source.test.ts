/** Disposable native catalog/state/config/grant writers; external operations, audit and tool notices inert. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
const f = vi.hoisted(() => ({ home: '', surface: 'system', contextCatalog: false, rename: vi.fn(), deny: vi.fn(() => { throw new Error('External action outside template fixture'); }), grants: vi.fn() }));
vi.mock('electron', () => ({ app: { getPath: () => f.home, isPackaged: false, on: vi.fn(), once: vi.fn() } }));
vi.mock('child_process', () => ({ exec: f.deny, execSync: f.deny, execFile: f.deny, execFileSync: f.deny, spawn: f.deny }));
vi.mock('fs', async original => { const actual = await original<typeof import('fs')>(); return { ...actual, promises: { ...actual.promises, rename: f.rename }, watch: vi.fn() }; });
vi.mock('fs/promises', async original => { const actual = await original<typeof import('fs/promises')>(); return { ...actual, rename: f.rename }; });
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./agent-system', () => ({ resolveOrchestrator: () => f.contextCatalog ? Promise.resolve({ id: 'copilot-cli', getContextWindowOptions: async () => ({ configurable: true, kind: 'tier', label: 'Context', description: 'Tier', defaultLabel: 'CLI default', choices: [{ id: 'long_context', label: 'Long context' }], defaultTokens: null, maxTokens: null, costNote: '', applies: ['launch', 'resume'] }) }) : f.deny() }));
vi.mock('./free-agent-settings', () => ({ accessForNewAgent: f.deny, agentAccess: (a: { access?: string }) => a.access ?? 'ask', getPermissionMode: () => 'skip-all', getDefaultAccess: () => 'ask', readAgentAccessForDisplay: (a: { access?: string }) => ({ state: 'ok', value: a.access ?? 'ask', inputs: [] }) }));
vi.mock('./orchestration-policy', () => ({ carryPersonaOrchestration: f.deny, setOrchestrationPolicy: f.deny }));
vi.mock('./settings-audit', () => ({ auditChanged: vi.fn(), auditChanges: vi.fn(), appendSettingsAudit: vi.fn(), currentSettingsOrigin: () => ({ surface: f.surface }) }));
vi.mock('./managed-agents/legacy-migration', () => ({ legacyClubhouseModeEnabled: () => false, materializedDefaults: f.deny, materializedInstructions: f.deny }));
vi.mock('./managed-agents/changed-notice', () => ({ noteManagedSettingsChanged: vi.fn() }));
vi.mock('./managed-agents', () => ({ managedAgents: f.deny }));
vi.mock('./agent-grants-service', () => ({ applyTemplateGrants: (...args: unknown[]) => f.grants(...args), carriedAgentGrants: () => [], templateLayerGrants: () => [] }));
vi.mock('./clubhouse-mcp/orchestration-gate', () => ({ notifyToolGateChange: vi.fn() }));
import { createManagedTemplateSource, type ManagedTemplateSourceDeps } from './managed-template-source';
import { applyManagedSettings } from './managed-agents/agents';
import { createAnnexManagedTemplates } from './annex-managed-templates-host';
import { createManagedAgentsService, type ManagedAgentsService } from './managed-agents/service';
import { createAssetCatalogStore, installBuiltinAsset } from './asset-catalog/store';
import { createManagedStateStore } from './managed-agents/state-store';
import { clearAgentConfigCache, peekCachedDurableConfig, getDurableConfig, setManagedSetup, peekDurableConfigsChecked, updateDurableConfig, onAgentConfigChanged, flushAgentConfig, flushAllAgentConfigs, retireUnpersistedAgentConfig } from './agent-config';
import { getAgentGrantChanges, updateAgentGrantChanges } from './agent-grants-store';
import { withTemplateGrants } from '../../shared/agent-grant-changes';
import { resetAllSettingsStoresForTests } from './settings-store';
import { CLUBHOUSE_MCP_PART_ID } from '../../shared/managed-agents-types';
import { HostOperationError } from './annex-host-operations';
import type { TemplateChange, TemplateDraft } from '../../shared/remote-managed-templates';
let base: string, root: string, primary: string, stateDir: string, catalogDir: string, id: string, local: ManagedAgentsService, active: boolean;
const current = () => { if (!active) throw new HostOperationError('managed_templates_authorization_revoked'); };
const authority = vi.fn((_level: string) => current());
const capture = (overrides: Partial<ManagedTemplateSourceDeps> = {}) => createManagedTemplateSource({ root: () => base, stateDir: () => stateDir, catalogDir: () => catalogDir, service: () => local, ...overrides });
let opened: Awaited<ReturnType<ReturnType<typeof createManagedTemplateSource>>> | undefined;
const open = async (existing = true) => opened = await capture()(existing ? { templateId: id } : {}, current);
const edited = (): TemplateDraft => ({ name: 'Edited template', description: 'Human literal\r\n🙂', setup: { blocks: [], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID] }, settings: { model: 'new-model', access: 'ask', sandbox: 'read-only' } });
const request = (action: TemplateChange['action'], draft = edited()): TemplateChange => ({ target: action === 'create' ? {} : { templateId: id }, revision: 'a'.repeat(64), action, draft, ...(action === 'push' && { consumers: [{ projectId: 'project', agentId: 'one' }, { projectId: 'project', agentId: 'two' }] }) });
beforeEach(async () => {
  resetAllSettingsStoresForTests(); clearAgentConfigCache(); authority.mockClear(); f.deny.mockClear(); f.grants.mockClear(); active = true;
  f.contextCatalog = false; f.surface = 'system'; f.home = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'template-native-'))); base = path.join(f.home, '.clubhouse-dev'); root = path.join(f.home, 'project'); stateDir = path.join(f.home, 'managed'); catalogDir = path.join(f.home, 'catalog');
  await fsp.mkdir(path.join(root, '.clubhouse'), { recursive: true }); await fsp.mkdir(base);
  vi.mocked(fs.watch).mockImplementation((() => Object.assign(new EventEmitter(), { close: vi.fn() })) as typeof fs.watch);
  const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises'); vi.mocked(fsp.rename).mockImplementation(actual.rename);
  const catalog = createAssetCatalogStore({ dir: catalogDir });
  await installBuiltinAsset(catalog, { assetId: CLUBHOUSE_MCP_PART_ID, kind: 'mcp', name: 'Clubhouse', builtinId: CLUBHOUSE_MCP_PART_ID, expectedRevision: 0, payload: { serverKey: 'clubhouse', transport: 'stdio', command: 'clubhouse' } });
  f.surface = 'ui';
  local = createManagedAgentsService({ catalog, state: createManagedStateStore(stateDir), listProjects: async () => [{ path: root, name: 'Project' }], listAgents: async p => (await peekDurableConfigsChecked(p)).agents, getAgent: getDurableConfig, setManagedSetup, isRunning: () => false });
  id = (await local.saveTemplate({ name: 'Original', description: 'Keep', setup: { blocks: [], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID] }, settings: { model: 'old-model', access: 'ask', sandbox: 'read-only', approvalPolicy: 'never' } })).id;
  primary = path.join(root, '.clubhouse', 'agents.json');
  await fsp.writeFile(primary, JSON.stringify(['one', 'two'].map((agentId, index) => ({ id: agentId, name: agentId, color: 'indigo', createdAt: '2026-01-01T00:00:00.000Z', worktreePath: path.join(root, agentId), managed: { version: 1, templateId: id, blocks: [], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID] }, model: 'old-model', access: index ? 'full_access' : 'ask', freeAgentMode: index === 1, sandbox: index ? 'danger-full-access' : 'read-only', approvalPolicy: 'never' }))));
  await fsp.writeFile(path.join(base, 'projects.json'), JSON.stringify({ version: 1, projects: [{ id: 'project', name: 'Project', path: root, addedAt: '2026-01-01T00:00:00.000Z' }] }));
  f.grants.mockImplementation((agentId, grants, guard) => updateAgentGrantChanges(agentId, saved => withTemplateGrants(saved, grants), guard));
});
afterEach(async () => { vi.useRealTimers(); await opened?.close();opened = undefined; clearAgentConfigCache(); resetAllSettingsStoresForTests(); await fsp.rm(f.home, { recursive: true, force: true }); });
it('reads only primary template/library metadata without warming agent caches or writing', async () => {
  const before = await fsp.readFile(primary, 'utf8'), source = await open();
  expect(source.template?.id).toBe(id); expect(source.consumers).toHaveLength(2); expect(peekCachedDurableConfig(root, 'one')).toBeNull();
  expect(await fsp.readFile(primary, 'utf8')).toBe(before); expect(f.deny).not.toHaveBeenCalled();
  await source.close(); expect(() => source.publicationCurrent()).not.toThrow();
});
it('creates and copies through local saveTemplate and retains exact native-created IDs without consumer writes', async () => {
  const before = await fsp.readFile(primary, 'utf8'), first = await open(false), create = request('create'); await first.plan(create, authority);
  const made = await first.apply(create, current, authority); expect(made).toMatchObject({ applied: true, result: { complete: true, template: 'saved' } });
  expect(made.result?.templateId).toBeTruthy(); await first.close(); const source = await open();
  const copy = request('copy', { ...edited(), name: 'Separate copy' }); await source.plan(copy, authority); const result = await source.apply(copy, current, authority);
  expect(result).toMatchObject({ applied: true, result: { complete: true } }); expect(result.result?.templateId).not.toBe(id); expect(await fsp.readFile(primary, 'utf8')).toBe(before);
});
it('pushes using the real local algorithm and native setup/settings writers, checking each resulting consumer and retained axes', async () => {
  const source = await open(), change = request('push'), plan = await source.plan(change, authority);
  expect(plan.requiredAccess).toEqual([{ projectId: 'project', agentId: 'one', access: 'auto' }, { projectId: 'project', agentId: 'two', access: 'full_access' }]);
  expect(await source.apply(change, current, authority)).toMatchObject({ applied: true, result: { complete: true, template: 'saved', consumers: [{ persistence: 'observed' }, { persistence: 'observed' }] } });
  const saved = JSON.parse(await fsp.readFile(primary, 'utf8')); expect(saved.map((a: { model: string }) => a.model)).toEqual(['new-model', 'new-model']);
  expect(saved[0].sandbox).toBe('read-only'); expect(saved[0].approvalPolicy).toBeUndefined(); expect(saved[1].sandbox).toBe('danger-full-access');
  expect(authority.mock.calls.some(([required]) => required === 'full_access')).toBe(true); expect(f.deny).not.toHaveBeenCalled();
  // Both consumers took their settings, so nothing is kept to push again.
  expect(JSON.parse(await fsp.readFile(path.join(stateDir, 'state.json'), 'utf8'))).not.toHaveProperty('unapplied');
});
it('keeps what a consumer missed when its settings cannot be applied, for a later push (#4434)', async () => {
  opened = await capture({ settings: async (...args) => { if (args[1] === 'two') throw new Error('fixture refusal'); await applyManagedSettings(...args); } })({ templateId: id }, current);
  expect(await opened.apply(request('push'), current, authority)).toMatchObject({ result: { complete: false } });
  const preview = await local.previewTemplatePush(id, edited());
  expect(preview.changes.map(c => c.kind === 'setting' && c.key)).toContain('model');
  expect(preview.targets.find(t => t.agentId === 'two')!.applicable).toBeGreaterThan(0);
});
it('refuses a reset needing broader defaults before any native effect when the authority is insufficient', async () => {
  const source = await open(), before = await fsp.readFile(primary, 'utf8'), state = await fsp.readFile(path.join(stateDir, 'state.json'), 'utf8');
  const limited = (required: string) => { if (required === 'full_access') throw new HostOperationError('managed_templates_authorization_revoked'); };
  await expect(source.plan(request('push'), limited)).rejects.toThrow('managed_templates_authorization_revoked');
  expect(await fsp.readFile(primary, 'utf8')).toBe(before); expect(await fsp.readFile(path.join(stateDir, 'state.json'), 'utf8')).toBe(state);
});
it.each([null, 'corrupt'])('refuses corrupt saved execution policy %s rather than using a guessed default', async value => {
  const rows = JSON.parse(await fsp.readFile(primary, 'utf8')); rows[1].sandbox = value; await fsp.writeFile(primary, JSON.stringify(rows)); const source = await open();
  await expect(source.plan(request('push'), authority)).rejects.toThrow(); expect(peekCachedDurableConfig(root, 'one')).toBeNull();
});
it('does not adopt a competing synchronous native listener while advancing its own accepted-cache receipt', async () => {
  const source = await open(), before = await fsp.readFile(path.join(stateDir, 'state.json'), 'utf8');
  let raced = false, racing: Promise<void> | undefined; const off = onAgentConfigChanged(p => { if (!raced && p === root) { raced = true; racing = updateDurableConfig(root, 'two', { model: 'Competing model' }); } });
  try { const result = await source.apply(request('push'), current, authority); expect(result).toMatchObject({ applied: true, result: { complete: false } }); }
  finally { off(); await racing; }
  expect(raced).toBe(true); expect(await fsp.readFile(path.join(stateDir, 'state.json'), 'utf8')).toBe(before);
});
it('reports an actual atomic persistence failure honestly and never retries it from GET outcome', async () => {
  const host = createAnnexManagedTemplates(capture()), selection = { templateId: id };
  try {
    const view = await host.read(selection, 'human', current), admission = (await host.operations.admit('human', { ...request('save'), revision: view.data.revision }, current)).data;
    const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises'); vi.mocked(fsp.rename).mockImplementation(async (from, to) => { if (String(to) === path.join(stateDir, 'state.json')) throw Object.assign(new Error('fixture ENOSPC'), { code: 'ENOSPC' }); return actual.rename(from, to); });
    let work: Promise<void> | undefined; await host.operations.submit('human', { operation: admission.operation, admission: admission.admission }, current, p => { work = p; }); await work;
    const outcome = host.operations.status('human', admission.operation, current); expect(outcome.applied).toBeNull(); expect(outcome.result?.complete).toBe(false);
    const calls = vi.mocked(fsp.rename).mock.calls.length; for (let i = 0; i < 3; i++) expect(host.operations.status('human', admission.operation, current)).toEqual(outcome); expect(vi.mocked(fsp.rename).mock.calls).toHaveLength(calls);
  } finally { host.operations.close(); }
});

it('refuses unreadable consumer primary JSON while retaining the editable template metadata', async () => {
  await fsp.writeFile(primary, '{unreadable'); const source = await open(); expect(source.template?.id).toBe(id); expect(source.consumers).toBeNull();
  await expect(source.plan(request('push'), authority)).rejects.toThrow('managed_templates_unavailable'); expect(await fsp.readFile(primary, 'utf8')).toBe('{unreadable');
});
it('rechecks every consumer before any setup write even when apply is reached without a preceding UI preview', async () => {
  const source = await open(), before = await fsp.readFile(primary, 'utf8'), metadata = await fsp.readFile(path.join(stateDir, 'state.json'), 'utf8');
  const limited = (required: string) => { if (required === 'full_access') throw new HostOperationError('managed_templates_authorization_revoked'); };
  await expect(source.apply(request('push'), current, limited)).rejects.toThrow('managed_templates_authorization_revoked');
  expect(await fsp.readFile(primary, 'utf8')).toBe(before); expect(await fsp.readFile(path.join(stateDir, 'state.json'), 'utf8')).toBe(metadata);
});
it('applies the native template grant layer under unchanged personal permissions and records its atomic persistence', async () => {
  const personal = { action: 'agent.read' as const, target: { kind: 'self' as const }, mode: 'off' as const };
  await updateAgentGrantChanges('one', () => ({ changes: [personal] }));
  const source = await open(), change = request('push', { ...edited(), settings: { ...edited().settings, grants: [{ action: 'agent.read', target: { kind: 'connected' }, mode: 'allow' }] } });
  await source.plan(change, authority); const outcome = await source.apply(change, current, authority);
  expect(outcome).toMatchObject({ applied: true, result: { complete: true } }); expect(f.grants).toHaveBeenCalledTimes(2);
  expect(getAgentGrantChanges('one')).toMatchObject({ changes: [personal], template: [{ action: 'agent.read', target: { kind: 'connected' }, mode: 'allow' }] });
  expect(JSON.parse(await fsp.readFile(path.join(f.home, 'agent-grants.json'), 'utf8')).agents.one.changes).toEqual([personal]);
});
it('retains an earlier own primary commit while accepting the next consumer settings during template grants', async () => {
  const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises');
  let entered!: () => void, release!: () => void, renamed!: () => void, held = false, armed = false;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const committed = new Promise<void>(resolve => { renamed = resolve; });
  f.rename.mockImplementation(async (from, to) => {
    if (String(to) === primary && armed && !held) {
      held = true; entered(); await blocked; await actual.rename(from, to); renamed(); return;
    }
    await actual.rename(from, to);
  });
  let background: Promise<void> | undefined;
  f.grants.mockImplementation(async (agentId, grants, guard) => {
    if (agentId === 'one') {
      armed = true;
      background = flushAgentConfig(root); void background.catch(() => {});
      await Promise.race([started, background]);
      if (!held) armed = false;
    } else if (held) { release(); await Promise.race([committed, background!]); }
    return updateAgentGrantChanges(agentId, saved => withTemplateGrants(saved, grants), guard);
  });
  opened = await capture({ flush: async project => { if (held) release(); await flushAgentConfig(project); } })({ templateId: id }, current);
  const source = opened, change = request('push', { ...edited(), settings: { ...edited().settings, grants: [{ action: 'agent.read', target: { kind: 'connected' }, mode: 'allow' }] } });
  try {
    await source.plan(change, authority);
    expect(await source.apply(change, current, authority)).toMatchObject({ applied: true, result: { complete: true } });
    await background;
    expect(JSON.parse(await fsp.readFile(primary, 'utf8')).map((agent: { model: string }) => agent.model)).toEqual(['new-model', 'new-model']);
    expect(f.grants).toHaveBeenCalledTimes(2);
  } finally { release(); await background?.catch(() => {}); }
});
it('does not retry a failed prior consumer drain or wedge a later independent local save', async () => {
  const source = await open(), before = await fsp.readFile(primary, 'utf8');
  const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises'); let attempts = 0;
  f.rename.mockImplementation(async (from, to) => {
    if (String(to) === primary) { attempts++; throw Object.assign(new Error('fixture prior write failure'), { code: 'EIO' }); }
    await actual.rename(from, to);
  });
  expect(await source.apply(request('push'), current, authority)).toMatchObject({ applied: true, result: { complete: false } });
  expect(attempts).toBe(1); expect(await fsp.readFile(primary, 'utf8')).toBe(before);
  f.rename.mockImplementation(actual.rename);
  await updateDurableConfig(root, 'one', { mission: 'Local after failed drain' });
  await flushAgentConfig(root);
  const saved = JSON.parse(await fsp.readFile(primary, 'utf8'));
  expect(saved[0].mission).toBe('Local after failed drain');
  expect(saved.map((row: { model: string }) => row.model)).toEqual(['old-model', 'old-model']);
});
it('drains other accepted consumer projects before shared grant persistence advances its receipt', async () => {
  const secondRoot = path.join(f.home, 'second-project'), secondPrimary = path.join(secondRoot, '.clubhouse', 'agents.json');
  await fsp.mkdir(path.dirname(secondPrimary), { recursive: true });
  const rows = JSON.parse(await fsp.readFile(primary, 'utf8'));
  await fsp.writeFile(primary, JSON.stringify([rows[0]])); await fsp.writeFile(secondPrimary, JSON.stringify([rows[1]]));
  await fsp.writeFile(path.join(base, 'projects.json'), JSON.stringify({ version: 1, projects: [{ id: 'project', name: 'Project', path: root, addedAt: '2026-01-01T00:00:00.000Z' }, { id: 'second-project', name: 'Second project', path: secondRoot, addedAt: '2026-01-01T00:00:00.000Z' }] }));
  const source = await open(), actual = await vi.importActual<typeof import('fs/promises')>('fs/promises');
  let interleaved = false;
  f.rename.mockImplementation(async (from, to) => {
    await actual.rename(from, to);
    if (String(to) === path.join(f.home, 'agent-grants.json') && !interleaved) {
      interleaved = true;
      await flushAgentConfig(secondRoot);
    }
  });
  const change = { ...request('push', { ...edited(), settings: { ...edited().settings, grants: [{ action: 'agent.read' as const, target: { kind: 'connected' as const }, mode: 'allow' as const }] } }), consumers: [{ projectId: 'project', agentId: 'one' }, { projectId: 'second-project', agentId: 'two' }] };
  expect(await source.apply(change, current, authority)).toMatchObject({ applied: true, result: { complete: true } });
  expect(interleaved).toBe(true);
  expect(JSON.parse(await fsp.readFile(primary, 'utf8'))[0].model).toBe('new-model');
  expect(JSON.parse(await fsp.readFile(secondPrimary, 'utf8'))[0].model).toBe('new-model');
});
it('confines a failed cross-project drain to that operation and permits later local and template writes', async () => {
  const secondRoot = path.join(f.home, 'second-project'), secondPrimary = path.join(secondRoot, '.clubhouse', 'agents.json');
  await fsp.mkdir(path.dirname(secondPrimary), { recursive: true });
  const rows = JSON.parse(await fsp.readFile(primary, 'utf8'));
  await fsp.writeFile(primary, JSON.stringify([rows[0]])); await fsp.writeFile(secondPrimary, JSON.stringify([rows[1]]));
  await fsp.writeFile(path.join(base, 'projects.json'), JSON.stringify({ version: 1, projects: [{ id: 'project', name: 'Project', path: root, addedAt: '2026-01-01T00:00:00.000Z' }, { id: 'second-project', name: 'Second project', path: secondRoot, addedAt: '2026-01-01T00:00:00.000Z' }] }));
  const source = await open(), actual = await vi.importActual<typeof import('fs/promises')>('fs/promises');
  const before = await fsp.readFile(secondPrimary);
  const failure = Object.assign(new Error('fixture cross-project write failure'), { code: 'EIO' });
  const refusedRename = vi.fn(async () => { throw failure; });
  f.rename.mockImplementation(async (from, to) => {
    if (String(to) === secondPrimary) return refusedRename();
    await actual.rename(from, to);
  });
  const change = { ...request('push', { ...edited(), settings: { ...edited().settings, grants: [{ action: 'agent.read' as const, target: { kind: 'connected' as const }, mode: 'allow' as const }] } }), consumers: [{ projectId: 'project', agentId: 'one' }, { projectId: 'second-project', agentId: 'two' }] };
  expect(await source.apply(change, current, authority)).toMatchObject({ applied: true, result: { complete: false } });
  await source.close();
  // EIO schedules normal background flush retries; their count is not the contract.
  expect(refusedRename.mock.calls.length).toBeGreaterThanOrEqual(1);
  expect(refusedRename.mock.settledResults).toEqual(refusedRename.mock.calls.map(() => ({ type: 'rejected', value: failure })));
  expect(await fsp.readFile(secondPrimary)).toEqual(before);
  f.rename.mockImplementation(actual.rename);
  await updateDurableConfig(secondRoot, 'two', { mission: 'Local after cross-project drain' }); await flushAgentConfig(secondRoot);
  expect(JSON.parse(await fsp.readFile(secondPrimary, 'utf8'))[0]).toMatchObject({ model: 'old-model', mission: 'Local after cross-project drain' });
  const next = await open(); await next.plan(change, authority);
  expect(await next.apply(change, current, authority)).toMatchObject({ applied: true, result: { complete: true } });
  expect(JSON.parse(await fsp.readFile(primary, 'utf8'))[0].model).toBe('new-model');
  expect(JSON.parse(await fsp.readFile(secondPrimary, 'utf8'))[0]).toMatchObject({ model: 'new-model', mission: 'Local after cross-project drain' });
});
it('keeps acknowledged setup/template stages when authority retires before settings instead of rolling back or retrying', async () => {
  opened = await capture({ settings: async (...args) => { active = false; await applyManagedSettings(...args); } })({ templateId: id }, current);
  const result = await opened.apply(request('push'), current, authority);
  expect(result).toMatchObject({ applied: true, result: { complete: false } }); expect(peekCachedDurableConfig(root, 'one')?.model).toBe('old-model');
  expect(result.result?.consumers.some(c => c.settings === 'unknown')).toBe(true);
});
it('native acceptance receipts are detached and delivered before listeners; observer errors cannot reject accepted settings', async () => {
  let accepted = false, seen = false; const off = onAgentConfigChanged(() => { seen = accepted; });
  try {
    await setManagedSetup(root, 'one', { version: 1, templateId: id, blocks: [], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID] }, { prepare: async () => {}, check: () => {}, accepted: snapshot => { accepted = true; (snapshot as { name: string }).name = 'Observer mutation'; throw new Error('Observer failure'); } });
    expect(seen).toBe(true); expect(peekCachedDurableConfig(root, 'one')?.name).toBe('one');
  } finally { off(); }
});

it('pins the real Electron settings directory independently of library/project metadata and refuses changed saved Access defaults', async () => {
  const source = await open(); await fsp.writeFile(path.join(f.home, 'free-agent-settings.json'), JSON.stringify({ defaultMode: 'auto' }));
  expect(() => source.publicationCurrent()).toThrow(); await expect(source.apply(request('push'), current, authority)).rejects.toThrow();
});

it('refuses the native primary rename after the original authority retires during the consumer temp write, including later unscoped drains', async () => {
  const source = await open(), before = await fsp.readFile(primary, 'utf8');
  const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises'); let retired = false;
  vi.spyOn(fsp, 'writeFile').mockImplementation(async (...args) => {
    await actual.writeFile(...args);
    if (String(args[0]).startsWith(primary + '.tmp.')) { retired = true; active = false; }
  });
  const result = await source.apply(request('push'), current, authority);
  expect(retired).toBe(true); expect(result).toMatchObject({ applied: true, result: { complete: false } });
  expect(result.result?.consumers.every(c => c.persistence === 'unknown')).toBe(true);
  expect(peekCachedDurableConfig(root, 'one')?.model).toBe('old-model'); expect(peekCachedDurableConfig(root, 'two')?.model).toBe('old-model');
  expect(await fsp.readFile(primary, 'utf8')).toBe(before);
  expect(f.rename.mock.calls.filter(([, to]) => String(to) === primary)).toHaveLength(0);
  expect((await fsp.readdir(path.dirname(primary))).filter(name => name.startsWith('agents.json.tmp.'))).toEqual([]);
  const writes = vi.mocked(fsp.writeFile).mock.calls.length;
  await expect(flushAgentConfig(root)).resolves.toBeUndefined();
  await expect(flushAllAgentConfigs()).resolves.toBeUndefined();
  expect(vi.mocked(fsp.writeFile)).toHaveBeenCalledTimes(writes); expect(await fsp.readFile(primary, 'utf8')).toBe(before);
  await updateDurableConfig(root, 'one', { mission: 'Local edit after refusal' }); await flushAgentConfig(root);
  const saved = JSON.parse(await fsp.readFile(primary, 'utf8'));
  expect(saved[0].mission).toBe('Local edit after refusal'); expect(saved.map((row: { model: string }) => row.model)).toEqual(['old-model', 'old-model']);
  expect(saved[0].sandbox).toBe('read-only'); expect(saved[0].approvalPolicy).toBe('never'); expect(saved[1].sandbox).toBe('danger-full-access');
});
it('checks the original authority when the accepted consumer write is queued, before creating a temp file', async () => {
  opened = await capture({ flush: async project => { active = false; await flushAgentConfig(project); } })({ templateId: id }, current);
  const before = await fsp.readFile(primary, 'utf8'), write = vi.spyOn(fsp, 'writeFile');
  expect(await opened.apply(request('push'), current, authority)).toMatchObject({ applied: true, result: { complete: false } });
  expect(write.mock.calls.filter(([file]) => String(file).startsWith(primary + '.tmp.'))).toHaveLength(0);
  expect(await fsp.readFile(primary, 'utf8')).toBe(before);
});
it('retains the original commit fence for a debounced setup write after an authority-retiring synchronous listener', async () => {
  const source = await open(), before = await fsp.readFile(primary, 'utf8'); let retired = false;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const off = onAgentConfigChanged(() => { retired = true; active = false; });
    try { expect(await source.apply(request('push'), current, authority)).toMatchObject({ applied: true, result: { complete: false } }); } finally { off(); }
    expect(retired).toBe(true);
    await vi.advanceTimersByTimeAsync(150);
  } finally {
    vi.useRealTimers();
  }
  expect(f.rename.mock.calls.filter(([, to]) => String(to) === primary)).toHaveLength(0); expect(await fsp.readFile(primary, 'utf8')).toBe(before);
});

it.each(['sandbox', 'approvalPolicy'] as const)('refuses a corrupt saved %s even when a warm cache still holds a valid consumer', async axis => {
  await setManagedSetup(root, 'one', { version: 1, templateId: id, blocks: [], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID] }); await flushAgentConfig(root);
  const rows = JSON.parse(await fsp.readFile(primary, 'utf8')); rows[1][axis] = null; await fsp.writeFile(primary, JSON.stringify(rows));
  expect(peekCachedDurableConfig(root, 'two')?.[axis]).toBe(axis === 'sandbox' ? 'danger-full-access' : 'never');
  const source = await open(), before = await fsp.readFile(primary, 'utf8'), state = await fsp.readFile(path.join(stateDir, 'state.json'), 'utf8');
  await expect(source.plan(request('push'), authority)).rejects.toThrow('managed_templates_unavailable');
  await expect(source.apply(request('push'), current, authority)).rejects.toThrow('managed_templates_unavailable');
  expect(peekCachedDurableConfig(root, 'one')?.model).toBe('old-model'); expect(peekCachedDurableConfig(root, 'two')?.model).toBe('old-model');
  expect(await fsp.readFile(primary, 'utf8')).toBe(before); expect(await fsp.readFile(path.join(stateDir, 'state.json'), 'utf8')).toBe(state);
});
it.each(['sandbox', 'approvalPolicy'] as const)('retires the primary %s witness between preview and effect instead of preferring the cached value', async axis => {
  await setManagedSetup(root, 'one', { version: 1, templateId: id, blocks: [], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID] }); await flushAgentConfig(root);
  const source = await open(); await source.plan(request('push'), authority);
  const rows = JSON.parse(await fsp.readFile(primary, 'utf8')); rows[1][axis] = null; await fsp.writeFile(primary, JSON.stringify(rows));
  const before = await fsp.readFile(primary, 'utf8'); await expect(source.apply(request('push'), current, authority)).rejects.toThrow();
  expect(peekCachedDurableConfig(root, 'one')?.model).toBe('old-model'); expect(await fsp.readFile(primary, 'utf8')).toBe(before);
});

it('preserves a later local field accepted during the refused remote temp write while retiring only the remote delta', async () => {
  const source = await open(), actual = await vi.importActual<typeof import('fs/promises')>('fs/promises'); let retired = false;
  vi.spyOn(fsp, 'writeFile').mockImplementation(async (...args) => {
    await actual.writeFile(...args);
    if (!retired && String(args[0]).startsWith(primary + '.tmp.') && String(args[1]).includes('new-model')) {
      retired = true; await updateDurableConfig(root, 'one', { mission: 'Local while remote write waits' }); active = false;
    }
  });
  expect(await source.apply(request('push'), current, authority)).toMatchObject({ applied: true, result: { complete: false } });
  expect(retired).toBe(true); expect(peekCachedDurableConfig(root, 'one')?.mission).toBe('Local while remote write waits');
  await flushAgentConfig(root); const saved = JSON.parse(await fsp.readFile(primary, 'utf8'));
  expect(saved[0].mission).toBe('Local while remote write waits'); expect(saved.map((row: { model: string }) => row.model)).toEqual(['old-model', 'old-model']);
});
it('keeps a successful primary commit when authority retires before backup refresh, and later local writes stay independent', async () => {
  const source = await open(), actual = await vi.importActual<typeof import('fs/promises')>('fs/promises');
  f.rename.mockImplementation(async (from, to) => {
    await actual.rename(from, to);
    if (String(to) === primary && JSON.parse(await actual.readFile(primary, 'utf8')).every((row: { model: string }) => row.model === 'new-model')) active = false;
  });
  const result = await source.apply(request('push'), current, authority); expect(result).toMatchObject({ applied: true, result: { complete: false } });
  expect(JSON.parse(await fsp.readFile(primary, 'utf8')).map((row: { model: string }) => row.model)).toEqual(['new-model', 'new-model']);
  expect(peekCachedDurableConfig(root, 'one')?.model).toBe('new-model'); expect(peekCachedDurableConfig(root, 'two')?.model).toBe('new-model');
  await updateDurableConfig(root, 'two', { mission: 'Local after committed primary' }); await flushAgentConfig(root);
  const saved = JSON.parse(await fsp.readFile(primary, 'utf8')); expect(saved[1].mission).toBe('Local after committed primary'); expect(saved.map((row: { model: string }) => row.model)).toEqual(['new-model', 'new-model']);
});

it('keeps an earlier consumer project committed while retiring only the later refused project and allowing its next local write', async () => {
  const secondRoot = path.join(f.home, 'second-project'), secondPrimary = path.join(secondRoot, '.clubhouse', 'agents.json');
  await fsp.mkdir(path.dirname(secondPrimary), { recursive: true });
  const rows = JSON.parse(await fsp.readFile(primary, 'utf8')); await fsp.writeFile(primary, JSON.stringify([rows[0]])); await fsp.writeFile(secondPrimary, JSON.stringify([rows[1]]));
  await fsp.writeFile(path.join(base, 'projects.json'), JSON.stringify({ version: 1, projects: [{ id: 'project', name: 'Project', path: root, addedAt: '2026-01-01T00:00:00.000Z' }, { id: 'second-project', name: 'Second project', path: secondRoot, addedAt: '2026-01-01T00:00:00.000Z' }] }));
  const source = await open(), change = { ...request('push'), consumers: [{ projectId: 'project', agentId: 'one' }, { projectId: 'second-project', agentId: 'two' }] };
  const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises'); let retired = false;
  vi.spyOn(fsp, 'writeFile').mockImplementation(async (...args) => {
    await actual.writeFile(...args);
    if (String(args[0]).startsWith(secondPrimary + '.tmp.') && String(args[1]).includes('new-model')) { retired = true; active = false; }
  });
  // Only the push's own ordered drains may write. A slow run otherwise lets the 100ms debounce start the second
  // project's refused write, which apply does not await and the flush below would then join and reject with (#5139).
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  expect(await source.apply(change, current, authority)).toMatchObject({ applied: true, result: { complete: false } }); expect(retired).toBe(true);
  expect(JSON.parse(await fsp.readFile(primary, 'utf8'))[0].model).toBe('new-model'); expect(JSON.parse(await fsp.readFile(secondPrimary, 'utf8'))[0].model).toBe('old-model');
  expect(peekCachedDurableConfig(root, 'one')?.model).toBe('new-model'); expect(peekCachedDurableConfig(secondRoot, 'two')?.model).toBe('old-model');
  await updateDurableConfig(secondRoot, 'two', { mission: 'Local after partial cross-project push' }); await flushAgentConfig(secondRoot);
  expect(JSON.parse(await fsp.readFile(secondPrimary, 'utf8'))[0]).toMatchObject({ model: 'old-model', mission: 'Local after partial cross-project push' });
  expect(JSON.parse(await fsp.readFile(primary, 'utf8'))[0].model).toBe('new-model');
});

it('retires a newer unpersisted revision when an older atomic write commits concurrently with cancellation, without wedging a later local write', async () => {
  const persistence = { prepare: async () => {}, check: () => {} }, guarded = { prepare: async () => {}, check: () => {}, persistence };
  await updateDurableConfig(root, 'one', { model: 'Committed remote stage' }, undefined, guarded);
  const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises'); let interrupted = false;
  f.rename.mockImplementation(async (from, to) => {
    await actual.rename(from, to);
    if (!interrupted && String(to) === primary) {
      interrupted = true;
      await updateDurableConfig(root, 'one', { model: 'Unpersisted remote stage' }, undefined, guarded);
      await updateDurableConfig(root, 'one', { mission: 'Independent local stage' });
      retireUnpersistedAgentConfig(persistence);
    }
  });
  await expect(flushAgentConfig(root)).rejects.toThrow('backup refresh was refused');
  expect(peekCachedDurableConfig(root, 'one')).toMatchObject({ model: 'Committed remote stage', mission: 'Independent local stage' });
  await flushAgentConfig(root);
  expect(JSON.parse(await fsp.readFile(primary, 'utf8'))[0]).toMatchObject({ model: 'Committed remote stage', mission: 'Independent local stage' });
});

it.each(['away-and-back', 'same-value'] as const)('preserves the newer explicit local model writer after %s instead of treating equality as remote ownership', async variant => {
  const persistence = { prepare: async () => {}, check: () => {} }, guarded = { prepare: async () => {}, check: () => {}, persistence };
  await updateDurableConfig(root, 'one', { model: 'Committed remote stage' }, undefined, guarded);
  const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises'); let interrupted = false;
  f.rename.mockImplementation(async (from, to) => {
    await actual.rename(from, to);
    if (!interrupted && String(to) === primary) {
      interrupted = true;
      await updateDurableConfig(root, 'one', { model: 'Unpersisted remote stage' }, undefined, guarded);
      if (variant === 'away-and-back') await updateDurableConfig(root, 'one', { model: 'Local intermediate choice' });
      await updateDurableConfig(root, 'one', { model: 'Unpersisted remote stage', mission: 'Independent local edit' });
      retireUnpersistedAgentConfig(persistence);
    }
  });
  await expect(flushAgentConfig(root)).rejects.toThrow('backup refresh was refused');
  expect(peekCachedDurableConfig(root, 'one')).toMatchObject({ model: 'Unpersisted remote stage', mission: 'Independent local edit' });
  await flushAgentConfig(root);
  expect(JSON.parse(await fsp.readFile(primary, 'utf8'))[0]).toMatchObject({ model: 'Unpersisted remote stage', mission: 'Independent local edit' });
});
it('does not resurrect an overwritten refused ancestor when its later guarded field writer also retires', async () => {
  const first = { prepare: async () => {}, check: () => {} }, second = { prepare: async () => {}, check: () => {} };
  await updateDurableConfig(root, 'one', { model: 'First refused model' }, undefined, { ...first, persistence: first });
  await updateDurableConfig(root, 'one', { model: 'Second refused model' }, undefined, { ...second, persistence: second });
  retireUnpersistedAgentConfig(first); expect(peekCachedDurableConfig(root, 'one')?.model).toBe('Second refused model');
  retireUnpersistedAgentConfig(second); expect(peekCachedDurableConfig(root, 'one')?.model).toBe('old-model');
  await updateDurableConfig(root, 'one', { mission: 'Local after both refusals' }); await flushAgentConfig(root);
  expect(JSON.parse(await fsp.readFile(primary, 'utf8'))[0]).toMatchObject({ model: 'old-model', mission: 'Local after both refusals' });
});

it('preserves an explicit same-value local Access save and its native legacy mirror when the older remote writer retires', async () => {
  const persistence = { prepare: async () => {}, check: () => {} }, guarded = { prepare: async () => {}, check: () => {}, persistence };
  await updateDurableConfig(root, 'one', { access: 'full_access' }, undefined, guarded);
  await updateDurableConfig(root, 'one', { access: 'full_access', mission: 'Local Access save' });
  retireUnpersistedAgentConfig(persistence); await flushAgentConfig(root);
  expect(JSON.parse(await fsp.readFile(primary, 'utf8'))[0]).toMatchObject({ access: 'full_access', freeAgentMode: true, mission: 'Local Access save' });
});
it('preserves the newer explicit local null reset even when the older guarded writer had already cleared that policy field', async () => {
  const persistence = { prepare: async () => {}, check: () => {} }, guarded = { prepare: async () => {}, check: () => {}, persistence };
  await updateDurableConfig(root, 'one', { approvalPolicy: null }, undefined, guarded);
  await updateDurableConfig(root, 'one', { approvalPolicy: null, mission: 'Local reset save' });
  retireUnpersistedAgentConfig(persistence); await flushAgentConfig(root);
  const saved = JSON.parse(await fsp.readFile(primary, 'utf8'))[0]; expect(saved.approvalPolicy).toBeUndefined(); expect(saved.mission).toBe('Local reset save');
});

it('keeps a native-valid template description over 2000 characters readable remotely', async () => {
  const value = { ...edited(), name: 'Long description template', description: 'd'.repeat(2001) };
  const created = await local.saveTemplate(value); id = created.id;
  expect(created.description).toBe(value.description);
  const source = await open();
  expect(source.template?.description).toBe(value.description);
});

it('pushes Context to an existing sleeping template consumer on disk without lifecycle effects and prepares its next-wake tier (#4297)', async () => {
  f.contextCatalog = true;
  const source = await open();
  const draft = { ...edited(), settings: { model: 'old-model', contextWindow: 'long_context' } };
  const change = { ...request('push', draft), consumers: [{ projectId: 'project', agentId: 'one' }] };
  await source.plan(change, authority);
  const result = await source.apply(change, current, authority);
  expect(result).toMatchObject({ applied: true, result: { complete: true } });
  const rows = JSON.parse(await fsp.readFile(primary, 'utf8'));
  const saved = rows.find((row: { id: string }) => row.id === 'one');
  expect(saved.contextWindow).toBe('long_context');
  expect(rows.find((row: { id: string }) => row.id === 'two').contextWindow).toBeUndefined();
  expect(f.deny).not.toHaveBeenCalled(); // Every spawn/exec and external lifecycle operation is denied by this fixture.
  const { contextWindowForLaunch } = await import('./context-window');
  expect(await contextWindowForLaunch(root, 'copilot-cli', saved.id, saved.model, saved.contextWindow)).toEqual({ value: 'long_context' });
  expect(f.deny).not.toHaveBeenCalled();
});

it.each([
  { action: 'save', incoming: undefined, allowed: false },
  { action: 'copy', incoming: [], allowed: false },
  { action: 'push', incoming: [{ action: 'connection.manage', target: { kind: 'self' }, mode: 'allow' }], allowed: false },
  { action: 'save', incoming: [{ action: 'connection.read', target: { kind: 'self' }, mode: 'ask' }], allowed: true },
  { action: 'copy', incoming: [{ action: 'connection.read', target: { kind: 'self' }, mode: 'off' }], allowed: true },
  { action: 'save', incoming: [{ action: 'connection.read', target: { kind: 'self' }, mode: 'allow' }], allowed: true },
  { action: 'save', incoming: [{ action: 'connection.read', target: { kind: 'self' }, mode: null }], allowed: true },
] as const)('keeps saved view choices on paired $action: $incoming (allowed=$allowed)', async ({ action, incoming, allowed }) => {
  const template = await local.getTemplate(id);
  const stored = { action: 'connection.read', target: { kind: 'self' }, mode: 'ask' } as const;
  await local.saveTemplate({ ...template, settings: { ...template.settings, grants: [stored] } });
  const source = await open();
  const draft = { ...edited(), settings: { ...edited().settings, ...(incoming && { grants: [...incoming] }) } };
  const change = request(action, draft);
  const stateFile = path.join(stateDir, 'state.json');
  const before = await fsp.readFile(stateFile, 'utf8'), agentsBefore = await fsp.readFile(primary, 'utf8');
  if (!allowed) {
    await expect(source.plan(change, authority)).rejects.toThrow('managed_templates_connection_read_update_required');
    // The apply fence also refuses if called without a prior plan.
    await expect(source.apply(change, current, authority)).rejects.toThrow('managed_templates_connection_read_update_required');
    expect(await fsp.readFile(stateFile, 'utf8')).toBe(before);
    expect(await fsp.readFile(primary, 'utf8')).toBe(agentsBefore);
    expect(f.grants).not.toHaveBeenCalled();
  } else {
    await source.plan(change, authority);
    const result = await source.apply(change, current, authority);
    expect(result).toMatchObject({ applied: true, result: { complete: true } });
    const saved = await local.getTemplate(result.result!.templateId!);
    expect(saved.settings.grants).toEqual(incoming?.some(g => g.mode === null) ? undefined : incoming);
  }
});

it('accepts explicit Use default and pushes the view-row removal through the real writer', async () => {
  const template = await local.getTemplate(id), view = { action: 'connection.read', target: { kind: 'self' }, mode: 'ask' } as const;
  await local.saveTemplate({ ...template, settings: { ...template.settings, grants: [view] } });
  for (const agentId of ['one', 'two']) await updateAgentGrantChanges(agentId, saved => withTemplateGrants(saved, [view]));
  const source = await open(), draft = { ...edited(), settings: { ...edited().settings, grants: [{ ...view, mode: null }] } };
  await source.plan(request('push', draft), authority);
  expect(await source.apply(request('push', draft), current, authority)).toMatchObject({ applied: true, result: { complete: true } });
  for (const agentId of ['one', 'two']) expect(getAgentGrantChanges(agentId)?.template).toBeUndefined();
  expect((await local.getTemplate(id)).settings.grants).toBeUndefined();
});

it.each(['create', 'save'] as const)('refuses a view removal never returned by the selected host template on %s', async action => {
  const source = await open(action !== 'create');
  const draft: TemplateDraft = { ...edited(), settings: { grants: [{ action: 'connection.read', target: { kind: 'self' }, mode: null }] } };
  const before = await fsp.readFile(path.join(stateDir, 'state.json'), 'utf8');
  await expect(source.plan(request(action, draft), authority)).rejects.toThrow('managed_templates_connection_read_update_required');
  expect(await fsp.readFile(path.join(stateDir, 'state.json'), 'utf8')).toBe(before);
});
