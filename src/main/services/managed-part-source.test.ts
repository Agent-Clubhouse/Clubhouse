/** Real local catalogue/service/config writers and disposable registered sources; inert audit/watch only. */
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
vi.mock('./settings-audit', () => ({ auditChanged: vi.fn(), auditChanges: vi.fn(), currentSettingsOrigin: () => ({ surface: 'ui' }) }));
vi.mock('./managed-agents/legacy-migration', () => ({ legacyClubhouseModeEnabled: () => false, materializedDefaults: fixture.deny, materializedInstructions: fixture.deny }));
vi.mock('./managed-agents/changed-notice', () => ({ noteManagedSettingsChanged: vi.fn() }));
vi.mock('./managed-agents', () => ({ managedAgents: fixture.deny }));
vi.mock('./agent-grants-service', () => ({ applyTemplateGrants: fixture.deny }));
import { createManagedSetupTarget } from './managed-setup-target';
import { createManagedPartSource, type ManagedPartSourceDeps } from './managed-part-source';
import { createAnnexManagedParts } from './annex-managed-parts-host';
import { createManagedAgentsService, type ManagedAgentsService } from './managed-agents/service';
import { createAssetCatalogStore, type AssetCatalogStore } from './asset-catalog/store';
import { readSetupLibraryForDisplay } from './asset-catalog/display-metadata';
import { createManagedStateStore } from './managed-agents/state-store';
import { clearAgentConfigCache, getDurableConfig, setManagedSetup, peekDurableConfigsChecked, peekCachedDurableConfig, updateDurableConfig } from './agent-config';
import { CLUBHOUSE_MCP_PART_ID } from '../../shared/managed-agents-types';
import { HostOperationError } from './annex-host-operations';
import type { ManagedPartTarget, ManagedPartChange } from '../../shared/remote-managed-parts';
let root: string, primary: string, catalogDir: string, stateDir: string, id: string, blockId: string, active: boolean, catalog: AssetCatalogStore, local: ManagedAgentsService;
let captured: Awaited<ReturnType<ReturnType<typeof createManagedPartSource>>> | undefined;
const current = () => { if (!active) throw new HostOperationError('managed_parts_authorization_revoked'); };
const draft = { name: 'Human block', description: 'Custom description', content: '\uFEFFHuman literal text\r\n🙂\0' };
beforeEach(async () => {
  fixture.home = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'managed-block-native-'))); root = path.join(fixture.home, 'project');
  catalogDir = path.join(fixture.home, 'catalog'); stateDir = path.join(fixture.home, 'managed');
  await fsp.mkdir(path.join(root, '.clubhouse'), { recursive: true }); await fsp.mkdir(path.join(fixture.home, '.clubhouse-dev'));
  let next = 0; catalog = createAssetCatalogStore({ dir: catalogDir, newId: () => `asset-${++next}` });
  blockId = (await catalog.createAsset({ kind: 'block', name: 'Original block', payload: { content: 'Original text' } })).id;
  id = 'durable_' + randomUUID(); primary = path.join(root, '.clubhouse', 'agents.json'); active = true;
  await fsp.writeFile(primary, JSON.stringify([{ id, name: 'Native fixture', color: 'indigo', createdAt: '2026-01-01T00:00:00.000Z', worktreePath: path.join(root, 'worktree'),
    managed: { version: 1, blocks: [blockId], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID] }, model: 'Kept model', access: 'ask', freeAgentMode: false, sandbox: 'workspace-write', approvalPolicy: 'on-request' }]));
  await fsp.writeFile(path.join(fixture.home, '.clubhouse-dev', 'projects.json'), JSON.stringify({ version: 1, projects: [{ id: 'project', name: 'Project', path: root, addedAt: '2026-01-01T00:00:00.000Z' }] }));
  vi.mocked(fs.watch).mockImplementation((() => Object.assign(new EventEmitter(), { close: vi.fn() })) as typeof fs.watch);
  const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises'); vi.mocked(fsp.rename).mockImplementation(actual.rename);
  local = createManagedAgentsService({ catalog, state: createManagedStateStore(stateDir), listProjects: async () => [{ path: root, name: 'Project' }],
    listAgents: async p => (await peekDurableConfigsChecked(p)).agents, getAgent: getDurableConfig, setManagedSetup, isRunning: () => false });
});
afterEach(async () => { await captured?.close(); captured = undefined; clearAgentConfigCache(); await fsp.rm(fixture.home, { recursive: true, force: true }); });
const target = (partId: string | undefined = blockId): ManagedPartTarget => ({ projectId: 'project', agentId: id, ...(partId && { partId }) });
const capture = (overrides: Partial<ManagedPartSourceDeps> = {}) => createManagedPartSource({ catalogDir: () => catalogDir, stateDir: () => stateDir, service: () => local,
  consumers: part => local.consumers(part), target: createManagedSetupTarget({ library: () => readSetupLibraryForDisplay(catalogDir) }), ...overrides });
const prepare = async (selection = target(), overrides: Partial<ManagedPartSourceDeps> = {}) => captured = await capture(overrides)(selection, current);
const change = (action: ManagedPartChange['action'], selection = target()): ManagedPartChange => ({ target: selection, action, revision: 'a'.repeat(64), ...((action === 'update' || action === 'create') && { draft }) });
it('reads the complete block without creating metadata, warming the agent cache or activating anything', async () => {
  const before = await fsp.readFile(primary, 'utf8'), source = await prepare();
  expect(source.part).toMatchObject({ id: blockId, content: 'Original text', builtin: false }); expect(source.selected).toBe(true);
  expect(fs.existsSync(stateDir)).toBe(false); expect(peekCachedDurableConfig(root, id)).toBeNull();
  expect(await fsp.readFile(primary, 'utf8')).toBe(before); expect(fixture.deny).not.toHaveBeenCalled();
  await source.close(); expect(() => source.publicationCurrent()).not.toThrow();
});
it('creates and selects a block through actual local service/catalogue/native setup writers, preserving policy', async () => {
  const selection = { projectId: 'project', agentId: id }, source = await prepare(selection), request = change('create', selection);
  source.validate(request); const result = await source.apply(request, current);
  expect(result).toMatchObject({ applied: true, result: { complete: true, catalog: 'committed', metadata: 'saved', selection: 'observed' } });
  const created = result.result!.partId!;
  expect(await local.getPart(created)).toMatchObject({ ...draft, content: { kind: 'block', content: draft.content } });
  const saved = JSON.parse(await fsp.readFile(primary, 'utf8'))[0];
  expect(saved.managed.blocks).toEqual([blockId, created]); expect(saved).toMatchObject({ access: 'ask', freeAgentMode: false, sandbox: 'workspace-write', approvalPolicy: 'on-request', model: 'Kept model' });
  expect(fixture.deny).not.toHaveBeenCalled();
});
it('updates literal content/name/description and keeps agent selection and custom policy fields unchanged', async () => {
  const before = await fsp.readFile(primary, 'utf8'), source = await prepare();
  expect(await source.apply(change('update'), current)).toMatchObject({ applied: true, result: { complete: true, selection: 'not_requested' } });
  expect(await local.getPart(blockId)).toMatchObject({ name: draft.name, description: draft.description, content: { kind: 'block', content: draft.content }, revision: 2 });
  expect(await fsp.readFile(primary, 'utf8')).toBe(before);
});
it('forks for this agent and returns it to shared through actual native selection guards', async () => {
  const first = await prepare(), forked = await first.apply(change('fork'), current);
  expect(forked).toMatchObject({ applied: true, result: { complete: true, selection: 'observed' } });
  const copy = forked.result!.partId!; expect(copy).not.toBe(blockId); expect(peekCachedDurableConfig(root, id)?.managed?.blocks).toEqual([copy]);
  await first.close(); const second = await prepare(target(copy));
  expect(second.part?.forkedFrom).toBe(blockId);
  expect(await second.apply(change('back_to_shared', target(copy)), current)).toMatchObject({ applied: true, result: { complete: true, catalog: 'not_changed', metadata: 'not_changed', selection: 'observed' } });
  expect(peekCachedDurableConfig(root, id)?.managed?.blocks).toEqual([blockId]); expect((await catalog.read()).assets[copy]).toBeDefined();
});
it('matches local copy metadata when its retained origin is deleted', async () => {
  const source = await prepare(), forked = await source.apply(change('fork'), current), copy = forked.result!.partId!;
  await source.close();
  const file = path.join(catalogDir, 'catalog.json'), index = JSON.parse(await fsp.readFile(file, 'utf8'));
  index.assets[blockId].deletedAt = '2026-12-02T00:00:00.000Z'; await fsp.writeFile(file, JSON.stringify(index));
  expect((await local.getPart(copy)).forkedFrom).toBeUndefined();
  const fresh = await prepare(target(copy)); expect(fresh.part?.forkedFrom).toBeUndefined();
  expect(() => fresh.validate(change('back_to_shared', target(copy)))).toThrow('managed_parts_invalid');
});
it('preserves a created library part and reports incomplete metadata without selecting or creating again', async () => {
  const create = vi.fn((...args: Parameters<typeof local.createPart>) => local.createPart(args[0], args[1], { ...args[2], metadata: { prepare: async () => { throw new Error('fixture metadata write failed'); }, check: args[2]!.metadata!.check } }));
  const selection = { projectId: 'project', agentId: id }, source = await prepare(selection, { service: () => ({ ...local, createPart: create }) });
  const result = await source.apply(change('create', selection), current);
  expect(result).toMatchObject({ applied: true, result: { complete: false, catalog: 'committed', metadata: 'unknown', selection: 'unknown' } });
  expect(result.result?.partId).toBeTruthy(); expect(Object.keys((await catalog.read()).assets)).toHaveLength(2);
  expect(JSON.parse(await fsp.readFile(primary, 'utf8'))[0].managed.blocks).toEqual([blockId]); expect(create).toHaveBeenCalledTimes(1);
});
it('retiring authority after revision bytes but before the index rename reports uncertainty with no primary publication', async () => {
  const create = (...args: Parameters<typeof local.createPart>) => local.createPart(args[0], async () => { active = false; }, args[2]);
  const selection = { projectId: 'project', agentId: id }, source = await prepare(selection, { service: () => ({ ...local, createPart: create }) });
  const before = await fsp.readFile(path.join(catalogDir, 'catalog.json'), 'utf8');
  expect(await source.apply(change('create', selection), current)).toMatchObject({ applied: null, result: { complete: false, catalog: 'unknown' } });
  expect(await fsp.readFile(path.join(catalogDir, 'catalog.json'), 'utf8')).toBe(before); expect(Object.keys((await catalog.read()).assets)).toHaveLength(1);
});
it('refuses an observed competing agent setting before any new catalogue writes', async () => {
  const source = await prepare(); await updateDurableConfig(root, id, { model: 'New local model' });
  expect(peekCachedDurableConfig(root, id)?.model).toBe('New local model');
  const before = await fsp.readFile(path.join(catalogDir, 'catalog.json'), 'utf8');
  await expect(source.apply(change('update'), current)).rejects.toThrow('managed_parts_stale');
  expect(await fsp.readFile(path.join(catalogDir, 'catalog.json'), 'utf8')).toBe(before);
});
it('carries actual payload-object evidence through publication and allows original aliases as locally', async () => {
  const file = path.join(catalogDir, 'revisions', blockId, '1.json'); await fsp.rename(file, file + '.retained'); await fsp.symlink(file + '.retained', file);
  const source = await prepare(); expect(source.part?.content).toBe('Original text');
  const payload = JSON.parse(await fsp.readFile(file, 'utf8')); payload.payload.content = 'Replaced private source'; await fsp.writeFile(file, JSON.stringify(payload));
  expect(() => source.publicationCurrent()).toThrow('managed_parts_stale');
  await expect(source.apply(change('update'), current)).rejects.toThrow('managed_parts_stale');
});
it('reports native selection persistence uncertainty after an actual rename failure, without replaying the created part', async () => {
  const source = await prepare({ projectId: 'project', agentId: id });
  const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises');
  vi.mocked(fsp.rename).mockImplementation(async (from, to) => { if (String(to) === primary) throw Object.assign(new Error('fixture ENOSPC'), { code: 'ENOSPC' }); return actual.rename(from, to); });
  const result = await source.apply(change('create', { projectId: 'project', agentId: id }), current);
  expect(result).toMatchObject({ applied: true, result: { complete: false, catalog: 'committed', selection: 'unknown' } });
  expect(Object.keys((await catalog.read()).assets)).toHaveLength(2); expect(peekCachedDurableConfig(root, id)?.managed?.blocks).toContain(result.result!.partId);
});
it('the real admission engine seals ownership, submits once and reads the original create outcome without reapplying or flushing', async () => {
  const service = createAnnexManagedParts(capture()), selection = { projectId: 'project', agentId: id };
  try {
    const view = await service.read(selection, 'human', current), request = { ...change('create', selection), revision: view.data.revision };
    await expect(service.operations.admit('other-human', request, current)).rejects.toThrow('managed_parts_stale');
    const admission = (await service.operations.admit('human', request, current)).data, commit = { operation: admission.operation, admission: admission.admission };
    let work: Promise<void> | undefined; await service.operations.submit('human', commit, current, p => { work = p; }); await work;
    const receipt = service.operations.status('human', admission.operation, current); expect(receipt).toMatchObject({ applied: true, result: { complete: true } });
    const primaryAfter = await fsp.readFile(primary, 'utf8');
    for (let index = 0; index < 3; index++) expect(service.operations.status('human', admission.operation, current)).toEqual(receipt);
    await service.operations.submit('human', commit, current); expect(Object.keys((await catalog.read()).assets)).toHaveLength(2);
    expect(await fsp.readFile(primary, 'utf8')).toBe(primaryAfter); expect(JSON.stringify(receipt)).not.toContain(draft.content);
  } finally { service.operations.close(); }
});

it('round-trips a full 1 MiB block with worst-case JSON escaping through the real local writers and passive reader', async () => {
  const source = await prepare(), content = '\0'.repeat(1024 * 1024), request = { ...change('update'), draft: { ...draft, content } };
  source.validate(request); expect(await source.apply(request, current)).toMatchObject({ applied: true, result: { complete: true } });
  await source.close(); const fresh = await prepare(); expect(fresh.part?.content).toBe(content);
});
it('refuses invalid or conflicting new names at read-only review validation, preserving the existing catalogue', async () => {
  const source = await prepare({ projectId: 'project', agentId: id }), before = await fsp.readFile(path.join(catalogDir, 'catalog.json'), 'utf8');
  expect(() => source.validate({ ...change('create', { projectId: 'project', agentId: id }), draft: { ...draft, name: 'Original block' } })).toThrow('managed_parts_name_taken');
  expect(() => source.validate({ ...change('create', { projectId: 'project', agentId: id }), draft: { ...draft, content: '' } })).toThrow('managed_parts_invalid');
  expect(await fsp.readFile(path.join(catalogDir, 'catalog.json'), 'utf8')).toBe(before);
});

it('keeps a native-valid block description over 2000 characters readable remotely', async () => {
  const value = { ...draft, description: 'd'.repeat(2001) };
  const created = await local.createPart({ ...value, content: { kind: 'block', content: value.content } });
  expect((await local.getPart(created.id)).description).toBe(value.description);
  const source = await prepare(target(created.id));
  expect(source.part?.description).toBe(value.description);
});
