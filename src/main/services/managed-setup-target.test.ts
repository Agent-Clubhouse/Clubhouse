/** Real local managed service/catalog/native writer/cache/primary; inert audit/watch and library display receipt. */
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
vi.mock('./free-agent-settings', () => ({ accessForNewAgent: fixture.deny, agentAccess: fixture.deny, getPermissionMode: () => false, getDefaultAccess: () => 'ask' }));
vi.mock('./orchestration-policy', () => ({ carryPersonaOrchestration: fixture.deny, setOrchestrationPolicy: fixture.deny }));
vi.mock('./settings-audit', () => ({ auditChanged: vi.fn(), auditChanges: vi.fn(), currentSettingsOrigin: () => ({ surface: 'system' }) }));
vi.mock('./managed-agents/legacy-migration', () => ({ legacyClubhouseModeEnabled: () => false, materializedDefaults: fixture.deny, materializedInstructions: fixture.deny }));
vi.mock('./managed-agents/changed-notice', () => ({ noteManagedSettingsChanged: vi.fn() }));
vi.mock('./managed-agents', () => ({ managedAgents: fixture.deny }));
vi.mock('./agent-grants-service', () => ({ applyTemplateGrants: fixture.deny }));
import { createManagedSetupTarget, setupSelection } from './managed-setup-target';
import { clearAgentConfigCache, flushAgentConfig, peekCachedDurableConfig, setManagedSetup, getDurableConfig } from './agent-config';
import { createAnnexManagedSetup } from './annex-managed-setup-host';
import { createManagedAgentsService, type ManagedAgentsService } from './managed-agents/service';
import { createAssetCatalogStore, installBuiltinAsset } from './asset-catalog/store';
import { createManagedStateStore } from './managed-agents/state-store';
import { CLUBHOUSE_MCP_PART_ID } from '../../shared/managed-agents-types';
let root: string, primary: string, id: string, active: boolean, local: ManagedAgentsService;
let prepared: Awaited<ReturnType<ReturnType<typeof createManagedSetupTarget>>> | undefined;
const current = () => { if (!active) throw new Error('retired original pairing'); };
const next = { blocks: ['new-block'], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID] };
const library = { library: async () => ({ parts: [{ id: 'new-block', name: 'New block', kind: 'block' as const, revision: 1, builtin: false }], receipt: { current: () => true } }),
  check: (value: typeof next) => local.checkSetup(value),
  save: (p: string, agent: string, value: typeof next, guard: Parameters<typeof setManagedSetup>[3]) => local.saveSetup(p, agent, value, { precondition: guard }) };
beforeEach(async () => {
  fixture.home = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'managed-setup-native-'))); root = path.join(fixture.home, 'project');
  await fsp.mkdir(path.join(root, '.clubhouse'), { recursive: true }); await fsp.mkdir(path.join(fixture.home, '.clubhouse-dev'));
  id = 'durable_' + randomUUID(); primary = path.join(root, '.clubhouse', 'agents.json'); active = true;
  await fsp.writeFile(primary, JSON.stringify([{ id, name: 'Native fixture', color: 'indigo', createdAt: '2026-01-01T00:00:00.000Z', worktreePath: path.join(root, 'worktree'), managed: { version: 1, blocks: [], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID] }, model: 'unchanged-model', freeAgentMode: false, access: 'ask', sandbox: 'workspace-write', approvalPolicy: 'on-request' }]));
  await fsp.writeFile(path.join(fixture.home, '.clubhouse-dev', 'projects.json'), JSON.stringify({ version: 1, projects: [{ id: 'project', name: 'Project', path: root, addedAt: '2026-01-01T00:00:00.000Z' }] }));
  vi.mocked(fs.watch).mockImplementation((() => Object.assign(new EventEmitter(), { close: vi.fn() })) as typeof fs.watch);
  const catalog = createAssetCatalogStore({ dir: path.join(fixture.home, 'catalog') });
  await installBuiltinAsset(catalog, { assetId: 'new-block', kind: 'block', name: 'New block', builtinId: 'fixture-block', expectedRevision: 0, payload: { content: 'Literal fixture custom text' } });
  local = createManagedAgentsService({ catalog, state: createManagedStateStore(path.join(fixture.home, 'managed')),
    listProjects: async () => [], listAgents: async () => [], getAgent: getDurableConfig, setManagedSetup, isRunning: () => false });
  const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises'); vi.mocked(fsp.rename).mockImplementation(actual.rename);
});
afterEach(async () => { await prepared?.close(); prepared = undefined; clearAgentConfigCache(); await fsp.rm(fixture.home, { recursive: true, force: true }); });
const prepare = async (overrides: Parameters<typeof createManagedSetupTarget>[0] = {}) => prepared = await createManagedSetupTarget({ ...library, ...overrides })({ projectId: 'project', agentId: id }, current);
it('commits with real native preconditions/cache acceptance/flush while retaining settings and policies', async () => {
  const target = await prepare(); await target.validate(next);
  expect(await target.apply(next, current)).toEqual({ applied: true, result: { saved: true, persistence: 'observed' } });
  const persisted = JSON.parse(await fsp.readFile(primary, 'utf8'))[0];
  expect(setupSelection(persisted.managed)).toEqual(next);
  expect(persisted).toMatchObject({ model: 'unchanged-model', freeAgentMode: false, access: 'ask', sandbox: 'workspace-write', approvalPolicy: 'on-request' });
  expect(fixture.deny).not.toHaveBeenCalled();
});
it('refuses a competing local setup before native acceptance', async () => {
  const target = await prepare(); await setManagedSetup(root, id, { version: 1, ...next, blocks: ['local-winner'] });
  await expect(target.apply(next, current)).rejects.toThrow('managed_setup_stale');
  expect(peekCachedDurableConfig(root, id)?.managed?.blocks).toEqual(['local-winner']);
});
it('refuses library changes without a write', async () => {
  let libraryCurrent = true;
  const target = await prepare({ library: async () => ({ ...(await library.library()), receipt: { current: () => libraryCurrent } }) });
  const before = await fsp.readFile(primary, 'utf8'); libraryCurrent = false;
  expect(() => target.publicationCurrent()).toThrow('managed_setup_stale');
  await expect(target.apply(next, current)).rejects.toThrow('managed_setup_stale'); expect(await fsp.readFile(primary, 'utf8')).toBe(before);
});
it('retiring authority during native prepare makes no cache/primary change', async () => {
  let checks = 0;
  const target = await prepare({ check: async value => { if (++checks > 1) active = false; return local.checkSetup(value); } });
  await target.validate(next); const before = await fsp.readFile(primary, 'utf8');
  expect((await target.apply(next, current)).applied).toBe(false); expect(await fsp.readFile(primary, 'utf8')).toBe(before);
  expect(peekCachedDurableConfig(root, id)?.managed?.blocks ?? []).toEqual([]);
});
it('records accepted native cache with persistence unknown on an actual rename failure, without reapplying', async () => {
  const target = await prepare();
  const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises');
  vi.mocked(fsp.rename).mockImplementation(async (from, to) => { if (String(to) === primary) throw Object.assign(new Error('fixture ENOSPC'), { code: 'ENOSPC' }); return actual.rename(from, to); });
  expect(await target.apply(next, current)).toMatchObject({ applied: true, result: { persistence: 'unknown' } });
  expect(peekCachedDurableConfig(root, id)?.managed?.blocks).toEqual(['new-block']); expect(JSON.parse(await fsp.readFile(primary, 'utf8'))[0].managed.blocks).toEqual([]);
});
it('reports a later native writer as persistence conflict without rollback', async () => {
  const target = await prepare({ flush: async p => { await setManagedSetup(p, id, { version: 1, ...next, blocks: ['later-local'] }); await flushAgentConfig(p); } });
  expect(await target.apply(next, current)).toMatchObject({ applied: true, result: { persistence: 'conflict' } });
  expect(JSON.parse(await fsp.readFile(primary, 'utf8'))[0].managed.blocks).toEqual(['later-local']);
});
it('binds sealed revision to the reviewed root incarnation even with byte-identical primary replacement', async () => {
  const service = createAnnexManagedSetup(createManagedSetupTarget(library));
  try {
    const target = { projectId: 'project', agentId: id }, view = await service.read(target, 'human', current);
    const original = await fsp.readFile(primary); await fsp.rename(root, root + '.retained');
    await fsp.mkdir(path.join(root, '.clubhouse'), { recursive: true }); await fsp.writeFile(primary, original);
    await expect(service.operations.admit('human', { target, revision: view.data.revision, setup: next }, current)).rejects.toThrow('managed_setup_stale');
    expect(await fsp.readFile(primary)).toEqual(original);
  } finally { service.operations.close(); }
});

it('runs the local service validation and refuses unknown parts before any native save', async () => {
  const target = await prepare(), before = await fsp.readFile(primary, 'utf8');
  await expect(target.validate({ ...next, blocks: ['missing-block'] })).rejects.toThrow();
  expect(await fsp.readFile(primary, 'utf8')).toBe(before);
});

it('normalizes duplicates and the required Clubhouse MCP through the actual local checkSetup', async () => {
  const target = await prepare();
  expect(await target.validate({ blocks: ['new-block', 'new-block'], skills: [], mcps: [] })).toEqual(next);
});

it('rejects an identical-id agent replacement with a new creation identity', async () => {
  const target = await prepare(), row = JSON.parse(await fsp.readFile(primary, 'utf8'))[0];
  row.createdAt = '2026-02-01T00:00:00.000Z'; await fsp.writeFile(primary, JSON.stringify([row]));
  await expect(target.apply(next, current)).rejects.toThrow('managed_setup_stale');
  expect(JSON.parse(await fsp.readFile(primary, 'utf8'))[0].managed.blocks).toEqual([]);
});
it('rejects a registry change during async native preparation before its synchronous commit', async () => {
  let generation = 0, checks = 0;
  const target = await prepare({ generation: () => ({ generation, pending: false }), check: async value => {
    if (++checks === 2) generation++;
    return local.checkSetup(value);
  } });
  await target.validate(next); const before = await fsp.readFile(primary, 'utf8');
  await expect(target.apply(next, current)).rejects.toThrow('managed_setup_stale'); expect(await fsp.readFile(primary, 'utf8')).toBe(before);
});
