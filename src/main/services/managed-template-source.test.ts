/** Disposable native catalog/state/config/grant writers; external operations, audit and tool notices inert. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
const f = vi.hoisted(() => ({ home: '', surface: 'system', rename: vi.fn(), deny: vi.fn(() => { throw new Error('External action outside template fixture'); }), grants: vi.fn() }));
vi.mock('electron', () => ({ app: { getPath: () => f.home, isPackaged: false, on: vi.fn(), once: vi.fn() } }));
vi.mock('child_process', () => ({ exec: f.deny, execSync: f.deny, execFile: f.deny, execFileSync: f.deny, spawn: f.deny }));
vi.mock('fs', async original => { const actual = await original<typeof import('fs')>(); return { ...actual, promises: { ...actual.promises, rename: f.rename }, watch: vi.fn() }; });
vi.mock('fs/promises', async original => { const actual = await original<typeof import('fs/promises')>(); return { ...actual, rename: f.rename }; });
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./agent-system', () => ({ resolveOrchestrator: f.deny }));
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
import { clearAgentConfigCache, peekCachedDurableConfig, getDurableConfig, setManagedSetup, peekDurableConfigsChecked, updateDurableConfig, onAgentConfigChanged } from './agent-config';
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
  f.surface = 'system'; f.home = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'template-native-'))); base = path.join(f.home, '.clubhouse-dev'); root = path.join(f.home, 'project'); stateDir = path.join(f.home, 'managed'); catalogDir = path.join(f.home, 'catalog');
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
afterEach(async () => { await opened?.close(); opened = undefined; clearAgentConfigCache(); resetAllSettingsStoresForTests(); await fsp.rm(f.home, { recursive: true, force: true }); });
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
