import { removeTestTempDirSync } from '../../../../test/temp-dir';
import * as fs from 'fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OrchestratorConventions } from '../../orchestrators/types';

const io = vi.hoisted(() => ({ rename: vi.fn<typeof import('fs/promises').rename>() }));
vi.mock('fs', async original => ({ ...await original<typeof import('fs')>(), promises: await import('fs/promises') }));
vi.mock('fs/promises', async original => ({ ...await original<typeof import('fs/promises')>(), rename: io.rename }));

vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => os.tmpdir() } }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));

import { createAssetCatalogStore, type AssetCatalogStore } from '../asset-catalog/store';
import { _resetSettingsAuditForTesting, withSettingsSurface } from '../settings-audit';
import { createManagedStateStore, type ManagedStateStore } from './state-store';
import { createManagedAgentsService, type ManagedAgentsService, type ManagedAgentsDeps } from './service';
import { discoverManagedAssets } from './discovery';
import { planManagedPluginProjection } from './projection';
import { BUILTIN_PROVIDER_IDS } from '../../../shared/providers/descriptors';
import { prepareManagedAssetImport, type ManagedAssetImportRequest } from './imports';

const conventions: OrchestratorConventions = {
  configDir: '.github', skillsDir: 'skills', mcpConfigFile: '.github/mcp.json',
  localInstructionsFile: 'copilot-instructions.md', legacyInstructionsFile: 'AGENTS.md', localSettingsFile: 'settings.json',
};
let root: string, service: ManagedAgentsService, candidateId: string;
const user = <T>(fn: () => T) => withSettingsSurface('ui', undefined, fn);
const prepare = (request: ManagedAssetImportRequest) => prepareManagedAssetImport(service, { root, conventions }, request, 'project-1');
const makeService = (catalog: AssetCatalogStore, state: ManagedStateStore, overrides: Partial<ManagedAgentsDeps> = {}) => createManagedAgentsService({
  catalog, state, listProjects: async () => [], listAgents: async () => [], getAgent: async () => null,
  setManagedSetup: async () => { throw new Error('Import must not assign or convert anything.'); }, isRunning: () => false,
  listProjectsChecked: async () => ({ readable: true, projects: [] }),
  listAgentsChecked: async () => ({ readable: true, agents: [] }),
  ...overrides,
});

beforeEach(async () => {
  const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises');
  io.rename.mockImplementation(actual.rename);
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'managed-import-')));
  fs.mkdirSync(path.join(root, '.github/skills/review'), { recursive: true });
  fs.writeFileSync(path.join(root, '.github/skills/review/SKILL.md'), '---\nname: review\n---\nReview it.\n');
  _resetSettingsAuditForTesting(false);
  service = makeService(createAssetCatalogStore({ dir: path.join(root, 'catalog') }), createManagedStateStore(path.join(root, 'managed')));
  candidateId = (await discoverManagedAssets({ root, conventions })).candidates[0].id;
});
afterEach(() => { removeTestTempDirSync(root); });

describe('controlled managed library imports (#2855)', () => {
  describe('a prepared independent copy', () => {
    let plan: Awaited<ReturnType<typeof prepare>>;
    beforeEach(async () => {
      plan = await prepare({ candidateId, mode: 'copy', name: 'Imported review' });
    });

    it('previews without a write, then commits a complete independent copy with path-free provenance', async () => {
      expect(await service.listParts('skill')).toEqual([]);
      expect(plan.preview).toMatchObject({ mode: 'copy', files: [{ path: 'SKILL.md' }], dependencies: { status: 'none_declared', declared: [] }, providerLoaded: 'not_confirmed' });
      expect(JSON.stringify(plan.preview)).not.toContain('Review it.');
      expect(JSON.stringify(plan.preview)).not.toContain(root);
      const saved = await user(() => plan.commit('Dispatcher'));
      expect((await service.getPart(saved.id)).content).toMatchObject({ kind: 'skill', files: [{ path: 'SKILL.md', content: expect.stringContaining('Review it.') }] });
      expect((await service.liveEntries())[saved.id].source).toEqual({ kind: 'import', from: 'project-skill', projectId: 'project-1', nativeName: 'review' });
    }, 10_000); // Real payload, catalog and managed-state atomic writes plus readback.
  });

  it('requires explicit exact shared reuse and never edits or silently forks a matching part', async () => {
    const copied = await user(async () => (await prepare({ candidateId, mode: 'copy', name: 'Shared review' })).commit('Dispatcher'));
    const plan = await prepare({ candidateId, mode: 'reuse', partId: copied.id });
    expect(plan.preview.shared).toMatchObject({ id: copied.id, revision: copied.revision });
    expect((await user(() => plan.commit('Dispatcher'))).id).toBe(copied.id);
    expect(await service.listParts('skill')).toHaveLength(1);
    const fork = await prepare({ candidateId, mode: 'copy', name: 'Independent review' });
    expect(fork.preview.matches).toMatchObject([{ id: copied.id }]);
    const independent = await user(() => fork.commit('Dispatcher'));
    expect(independent.id).not.toBe(copied.id);
    fs.writeFileSync(path.join(root, '.github/skills/review/SKILL.md'), '---\nname: review\n---\nChanged.\n');
    await expect(prepare({ candidateId, mode: 'reuse', partId: copied.id })).rejects.toThrow('does not exactly match');
  });

  it('changes the confirmation fingerprint for source, library revisions and copy choices', async () => {
    const request = { candidateId, mode: 'copy' as const, name: 'Original name' };
    const first = await prepare(request);
    expect((await prepare({ ...request, name: 'Different name' })).fingerprint).not.toBe(first.fingerprint);
    const part = await user(() => first.commit('Dispatcher'));
    expect((await prepare(request)).fingerprint).not.toBe(first.fingerprint);
    const reuse = { candidateId, mode: 'reuse' as const, partId: part.id };
    const before = await prepare(reuse);
    await user(() => service.updatePart({ id: part.id, expectedRevision: part.revision, description: 'Updated description' }));
    expect((await prepare(reuse)).fingerprint).not.toBe(before.fingerprint);
  });

  it('revalidates source bytes at commit, not only when the confirmation plan was prepared', async () => {
    const plan = await prepare({ candidateId, mode: 'copy', name: 'Changed at effect boundary' });
    fs.writeFileSync(path.join(root, '.github/skills/review/SKILL.md'), 'Changed during import preparation.\n');
    await expect(user(() => plan.commit('Dispatcher'))).rejects.toMatchObject({ code: 'stale' });
    expect(await service.listParts('skill')).toEqual([]);
  });

  it('refuses source edits while the final library snapshot is being read', async () => {
    const plan = await prepare({ candidateId, mode: 'copy', name: 'Source edited during final snapshot' });
    const entries = service.liveEntries.bind(service);
    vi.spyOn(service, 'liveEntries').mockImplementationOnce(async () => {
      fs.writeFileSync(path.join(root, '.github/skills/review/SKILL.md'), 'Changed during the final snapshot.\n');
      return entries();
    });
    await expect(user(() => plan.commit('Dispatcher'))).rejects.toMatchObject({ code: 'stale' });
    expect(await service.listParts('skill')).toEqual([]);
  });

  it('checks matching library metadata after asynchronous authorization preparation', async () => {
    const copied = await user(async () => (await prepare({ candidateId, mode: 'copy', name: 'Original shared match' })).commit('Dispatcher'));
    const plan = await prepare({ candidateId, mode: 'copy', name: 'Library edited during authorization' });
    await expect(user(() => plan.commit('Dispatcher', async () => {
      await service.updatePart({ id: copied.id, expectedRevision: 1, description: 'Changed while authorization resolved' });
      return () => undefined;
    }))).rejects.toMatchObject({ code: 'stale' });
    expect(await service.listParts('skill')).toHaveLength(1);
  });

  it('revalidates source bytes after asynchronous payload writes, before the catalog commit', async () => {
    let changed = false;
    const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises');
    io.rename.mockImplementation(async (from, to) => {
      await actual.rename(from, to);
      if (!changed && String(to).startsWith(path.join(root, 'late-catalog', 'revisions') + path.sep)) {
        changed = true;
        fs.writeFileSync(path.join(root, '.github/skills/review/SKILL.md'), 'Changed during payload IO.\n');
      }
    });
    const catalog = createAssetCatalogStore({ dir: path.join(root, 'late-catalog') });
    const late = makeService(catalog, createManagedStateStore(path.join(root, 'late-state')));
    const plan = await prepareManagedAssetImport(late, { root, conventions }, { candidateId, mode: 'copy', name: 'Late source edit' }, 'project-1');
    await expect(user(() => plan.commit('Dispatcher'))).rejects.toMatchObject({ code: 'stale' });
    expect(await late.listParts('skill')).toEqual([]);
    expect(Object.keys((await catalog.read()).assets)).toEqual([]);
  });

  it('rechecks the library snapshot after waiting in the serialized catalog write queue', async () => {
    let entered!: () => void, release!: () => void, queued!: () => void;
    const writing = new Promise<void>((resolve) => { entered = resolve; });
    const wait = new Promise<void>((resolve) => { release = resolve; });
    const importQueued = new Promise<void>((resolve) => { queued = resolve; });
    let paused = false;
    const catalogDir = path.join(root, 'queued-catalog');
    const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises');
    io.rename.mockImplementation(async (from, to) => {
      if (!paused && String(to) === path.join(catalogDir, 'catalog.json')) { paused = true; entered(); await wait; }
      await actual.rename(from, to);
    });
    const catalog = createAssetCatalogStore({ dir: catalogDir });
    const late = makeService(catalog, createManagedStateStore(path.join(root, 'queued-state')));
    const writer = user(() => catalog.createAsset({ kind: 'block', name: 'Concurrent library change', payload: { content: 'Unrelated block' } }));
    await writing;
    try {
      const plan = await prepareManagedAssetImport(late, { root, conventions }, { candidateId, mode: 'copy', name: 'Queued import' }, 'project-1');
      const create = catalog.createAsset.bind(catalog);
      vi.spyOn(catalog, 'createAsset').mockImplementationOnce((...args) => { const result = create(...args); queued(); return result; });
      const outcome = user(() => plan.commit('Dispatcher')).catch((error: unknown) => error);
      await importQueued;
      release(); await writer;
      expect(await outcome).toMatchObject({ code: 'stale' });
      expect(await late.listParts('skill')).toEqual([]);
    } finally { release(); await writer; }
  });

  it('reports the durable created part and unfinished metadata stage instead of a false full failure', async () => {
    const catalog = createAssetCatalogStore({ dir: path.join(root, 'partial-catalog') });
    const backing = createManagedStateStore(path.join(root, 'partial-state'));
    const failing = makeService(catalog, { read: backing.read, update: async () => { throw new Error('password=private-value at /private/state'); } });
    const plan = await prepareManagedAssetImport(failing, { root, conventions }, { candidateId, mode: 'copy', name: 'Durable partial import' }, 'project-1');
    const outcome = await user(() => plan.commit('Dispatcher')).catch((error: unknown) => error);
    const persisted = Object.values((await catalog.read()).assets).filter((entry) => !entry.deletedAt);
    expect(persisted).toHaveLength(1);
    expect(outcome).toMatchObject({
      code: 'failed',
      receipt: { partId: persisted[0].id, revision: 1, catalog: 'committed', metadata: 'not_saved', unfinishedStage: 'metadata' },
      message: expect.stringContaining('Do not retry creation'),
    });
    expect(JSON.stringify(outcome)).not.toMatch(/private-value|\/private\/state/);
    expect((await failing.getPart(persisted[0].id)).content.kind).toBe('skill');
  });

  it('distinguishes saved metadata from failed result readback without losing the durable part id', async () => {
    const catalog = createAssetCatalogStore({ dir: path.join(root, 'readback-catalog') });
    const backing = createManagedStateStore(path.join(root, 'readback-state'));
    let unreadable = false;
    const failing = makeService(catalog, {
      read: async () => { if (unreadable) throw new Error('password=private-readback'); return backing.read(); },
      update: async (fn) => { const result = await backing.update(fn); unreadable = true; return result; },
    });
    const plan = await prepareManagedAssetImport(failing, { root, conventions }, { candidateId, mode: 'copy', name: 'Readback partial import' }, 'project-1');
    const outcome = await user(() => plan.commit('Dispatcher')).catch((error: unknown) => error);
    const entry = Object.values((await catalog.read()).assets)[0];
    expect(outcome).toMatchObject({ receipt: { partId: entry.id, catalog: 'committed', metadata: 'saved', unfinishedStage: 'readback' } });
    expect(JSON.stringify(outcome)).not.toContain('private-readback');
    expect((await backing.read()).parts[entry.id]).toMatchObject({ updatedBy: 'Dispatcher' });
  });

  it.each([
    { mode: 'reuse' as const },
    { mode: 'copy' as const },
    { mode: 'copy' as const, name: 'A copy', partId: 'unasked-fork' },
    { mode: 'reuse' as const, partId: 'shared', name: 'Unasked rename' },
    { mode: 'copy' as const, name: 'password=private-value' },
  ])('refuses ambiguous shared/copy choices', async (request) => {
    await expect(prepare({ candidateId, ...request })).rejects.toThrow();
    expect(await service.listParts('skill')).toEqual([]);
  });
});

describe('atomic inert managed plugin imports (#6004)', () => {
  function pluginSource() {
    const base = path.join(root, '.agents/plugins/review');
    fs.mkdirSync(path.join(base, 'hooks'), { recursive: true });
    fs.mkdirSync(path.join(base, 'skills/check/assets'), { recursive: true });
    fs.writeFileSync(path.join(base, 'plugin.json'), JSON.stringify({ $schema: 'https://antigravity.google/schemas/v1/plugin.json', name: 'review', description: 'Review' }));
    fs.writeFileSync(path.join(base, 'skills/check/SKILL.md'), 'Check it.\n');
    fs.writeFileSync(path.join(base, 'skills/check/assets/data.bin'), Buffer.from([0, 255, 17]));
    fs.writeFileSync(path.join(base, 'hooks/run.sh'), '#!/bin/sh\nexit 0\n');
    fs.chmodSync(path.join(base, 'hooks/run.sh'), 0o755);
    fs.writeFileSync(path.join(base, 'hooks.json'), JSON.stringify({ hooks: { BeforeTool: [{ command: 'sh hooks/run.sh', env: { API_TOKEN: 'never-retained' } }] } }));
    fs.writeFileSync(path.join(base, 'mcp_config.json'), JSON.stringify({ mcpServers: { tickets: { command: 'tickets', env: { API_TOKEN: 'never-retained' } } } }));
    return { root, conventions, plugins: { root, sourceKey: 'registered-source', projectId: 'project-1' } };
  }
  async function pluginPlan(name = 'Plugin copy') {
    const source = pluginSource();
    const candidate = (await discoverManagedAssets(source, { includePlugins: true })).candidates.find(c => c.kind === 'plugin')!;
    return { source, candidate, plan: await prepareManagedAssetImport(service, source, { candidateId: candidate.id, mode: 'copy', name }, 'project-1') };
  }
  it('publishes pinned children before the composite and keeps complete bytes/modes without secrets in previews', async () => {
    const { plan } = await pluginPlan();
    expect(JSON.stringify(plan.preview)).not.toContain('exit 0');
    expect(JSON.stringify(plan.preview)).not.toContain(root);
    expect(JSON.stringify(plan.preview)).not.toContain('never-retained');
    const imported = await user(() => plan.commit('Dispatcher'));
    const catalog = createAssetCatalogStore({ dir: path.join(root, 'catalog') });
    const payload = await catalog.readRevision(imported.id, imported.revision) as import('../../../shared/asset-catalog-types').ManagedPluginPayload;
    expect(payload.constituents.map(c => c.kind)).toEqual(['skill', 'mcp', 'hook']);
    for (const pin of payload.constituents) {
      const child = await catalog.readRevision(pin.assetId, pin.revision);
      const entry = (await catalog.read()).assets[pin.assetId];
      expect(entry.revisions[0].contentHash).toBe(pin.sha256);
      if (pin.kind === 'hook') expect(child).toMatchObject({ files: expect.arrayContaining([{ path: 'hooks/run.sh', content: '#!/bin/sh\nexit 0\n', ...(process.platform !== 'win32' && { executable: true }) }]) });
      if (pin.kind === 'skill') expect(child).toMatchObject({ files: expect.arrayContaining([{ path: 'assets/data.bin', content: 'AP8R', encoding: 'base64' }]) });
      expect(JSON.stringify(child)).not.toContain('never-retained');
    }
    expect(await service.listParts('mcp')).toEqual([]);
    expect(await service.listParts('skill')).toEqual([]);
    expect(JSON.stringify([imported, await createManagedStateStore(path.join(root, 'managed')).read()])).not.toContain('recordId');
    for (const provider of BUILTIN_PROVIDER_IDS) {
      const projected = planManagedPluginProjection({ standaloneBlocks: [], standaloneSkills: [], standaloneMcps: [],
        loadedPlugins: new Map([[imported.id, await service.readPluginBundle(imported.id)]]),
        selections: [{ id: imported.id, enabled: true, excludedConstituents: [] }], target: { provider }, projectId: 'project-1' });
      expect(projected.mcps).toEqual([]);
      expect(projected.summary.constituents.find(child => child.constituentKind === 'mcp')).toMatchObject({ compatibility: 'unsupported', approval: 'not_required', delivery: 'not_materialized' });
      expect(projected.reasons.some(reason => reason.code === 'bundled_mcp_disabled')).toBe(true);
    }

    await expect(service.checkSetup({ blocks: [], skills: [], mcps: [payload.constituents.find(c => c.kind === 'mcp')!.assetId] })).rejects.toThrow();
  });
  it('refuses source changes between preview and final index publication without partial catalog entries', async () => {
    const { source, plan } = await pluginPlan();
    fs.writeFileSync(path.join(source.root, '.agents/plugins/review/hooks/run.sh'), 'changed');
    await expect(user(() => plan.commit('Dispatcher'))).rejects.toThrow('changed');
    expect((await createAssetCatalogStore({ dir: path.join(root, 'catalog') }).read()).assets).toEqual({});
  });
  it('supports exact-content reuse without creating live edits or replacing children', async () => {
    const { source, candidate, plan } = await pluginPlan();
    const imported = await user(() => plan.commit('Dispatcher'));
    const reuse = await prepareManagedAssetImport(service, source, { candidateId: candidate.id, mode: 'reuse', partId: imported.id }, 'project-1');
    expect((await user(() => reuse.commit('Dispatcher'))).id).toBe(imported.id);
    expect(await service.listInertParts('plugin')).toHaveLength(1);
    const catalog = createAssetCatalogStore({ dir: path.join(root, 'catalog') });
    const plugin = await catalog.readRevision(imported.id, 1) as import('../../../shared/asset-catalog-types').ManagedPluginPayload;
    const skill = plugin.constituents.find(c => c.kind === 'skill')!;
    await user(() => catalog.saveRevision({ assetId: skill.assetId, expectedRevision: 1, payload: { skillName: 'changed', files: [{ path: 'SKILL.md', content: 'Changed child' }] } }));
    expect(await catalog.readRevision(skill.assetId, skill.revision)).toMatchObject({ skillName: 'review-skill-check' });
    expect((await catalog.readRevision(imported.id, 1) as import('../../../shared/asset-catalog-types').ManagedPluginPayload).constituents).toEqual(plugin.constituents);
  });
});

describe('complete hook-free plugin inventory (#6004 review)', () => {
  it.each(['mcp', 'rule'] as const)('persists every source byte and mode for a %s-only bundle independently of hook children', async kind => {
    const base = path.join(root, '.agents/plugins/hook-free');
    fs.mkdirSync(path.join(base, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(base, 'assets'), { recursive: true });
    const manifest = JSON.stringify({ $schema: 'https://antigravity.google/schemas/v1/plugin.json', name: 'hook-free', description: 'Complete inventory' });
    fs.writeFileSync(path.join(base, 'plugin.json'), manifest);
    fs.writeFileSync(path.join(base, 'assets/data.bin'), Buffer.from([0, 255, 17]));
    fs.writeFileSync(path.join(base, 'support.json'), '{ "support": true }\n');
    fs.writeFileSync(path.join(base, 'scripts/server.js'), 'process.stdout.write("support bytes");\n');
    fs.chmodSync(path.join(base, 'scripts/server.js'), 0o755);
    if (kind === 'mcp') fs.writeFileSync(path.join(base, 'mcp_config.json'), JSON.stringify({ mcpServers: { server: { command: 'node', args: ['scripts/server.js'] } } }));
    else { fs.mkdirSync(path.join(base, 'rules')); fs.writeFileSync(path.join(base, 'rules/style.md'), 'Be clear.\n'); }
    const source = { root, conventions, plugins: { root, sourceKey: 'registered-source', projectId: 'project-1' } };
    const candidate = (await discoverManagedAssets(source, { includePlugins: true })).candidates.find(c => c.kind === 'plugin')!;
    const request = { candidateId: candidate.id, mode: 'copy' as const, name: `Hook-free ${kind}` };
    const plan = await prepareManagedAssetImport(service, source, request, 'project-1');
    const imported = await user(() => plan.commit('Dispatcher'));
    const catalog = createAssetCatalogStore({ dir: path.join(root, 'catalog') });
    const payload = await catalog.readRevision(imported.id, 1) as import('../../../shared/asset-catalog-types').ManagedPluginPayload;
    expect(payload.constituents.map(c => c.kind)).toEqual([kind]);
    expect(payload.inventoryFiles).toEqual(expect.arrayContaining([
      { path: 'plugin.json', content: manifest },
      { path: 'assets/data.bin', content: 'AP8R', encoding: 'base64' },
      { path: 'support.json', content: '{ "support": true }\n' },
      { path: 'scripts/server.js', content: 'process.stdout.write("support bytes");\n', ...(process.platform !== 'win32' && { executable: true }) },
    ]));
    const metadata = (await catalog.read()).assets[imported.id].revisions[0].projection;
    expect(metadata).not.toHaveProperty('inventoryFiles');
    expect(JSON.stringify(metadata)).not.toContain('support bytes');
    expect(JSON.stringify(plan.preview)).not.toContain('support bytes');
    const reuseRequest = { candidateId: candidate.id, mode: 'reuse' as const, partId: imported.id };
    const reuse = await prepareManagedAssetImport(service, source, reuseRequest, 'project-1');
    expect((await user(() => reuse.commit('Dispatcher'))).id).toBe(imported.id);
    // A claimed bundle digest alone cannot authorize reuse when persisted support bytes differ.
    await user(() => catalog.saveRevision({ assetId: imported.id, expectedRevision: 1, payload: { ...payload,
      inventoryFiles: payload.inventoryFiles.map(f => f.path === 'support.json' ? { ...f, content: '{ "support": false }\n' } : f),
    } }, { check: () => {} }, async () => {}));
    await expect(prepareManagedAssetImport(service, source, reuseRequest, 'project-1')).rejects.toThrow('does not exactly match');
  });
});

describe('strict plugin reuse consumer evidence (#6004 review)', () => {
  async function fixture() {
    const base = path.join(root, '.agents/plugins/inert'); fs.mkdirSync(base, { recursive: true });
    fs.writeFileSync(path.join(base, 'plugin.json'), JSON.stringify({ $schema: 'https://antigravity.google/schemas/v1/plugin.json', name: 'inert', description: '' }));
    const source = { root, conventions, plugins: { root, sourceKey: 'registered-source', projectId: 'project-1' } };
    const candidate = (await discoverManagedAssets(source, { includePlugins: true })).candidates.find(c => c.kind === 'plugin')!;
    const copy = await prepareManagedAssetImport(service, source, { candidateId: candidate.id, mode: 'copy', name: 'Strict reuse' }, 'project-1');
    const imported = await user(() => copy.commit('Dispatcher'));
    const catalog = createAssetCatalogStore({ dir: path.join(root, 'catalog') }), state = createManagedStateStore(path.join(root, 'managed'));
    return { source, catalog, state, request: { candidateId: candidate.id, mode: 'reuse' as const, partId: imported.id } };
  }
  it.each(['registry', 'agents', 'throw', 'missing'] as const)('refuses reuse when %s consumer evidence is unavailable, even if display reports no consumers', async failure => {
    const { source, catalog, state, request } = await fixture();
    const unavailable = new Error('PRIVATE_SOURCE_PATH');
    service = makeService(catalog, state, {
      listProjects: async () => [{ path: '/unreadable', name: 'Unreadable' }], listAgents: async () => { throw unavailable; },
      listProjectsChecked: failure === 'missing' ? undefined : async () => ({ readable: failure !== 'registry', projects: [{ path: '/unreadable', name: 'Unreadable' }] }),
      listAgentsChecked: async () => { if (failure === 'throw') throw unavailable; return { readable: false, agents: [] }; },
    });
    expect((await service.getInertPart(request.partId))?.usedBy).toEqual([]);
    const error = await prepareManagedAssetImport(service, source, request, 'project-1').catch((e: Error) => e);
    expect(error).toMatchObject({ code: 'failed', message: expect.stringContaining('consumer state is unavailable') });
    expect(String(error)).not.toContain('PRIVATE_SOURCE_PATH');
    expect(await service.listInertParts('plugin')).toHaveLength(1);
  });
  it('rechecks strict consumer evidence at confirm and refuses when it becomes unreadable', async () => {
    const { source, catalog, state, request } = await fixture(); let readable = true;
    service = makeService(catalog, state, {
      listProjectsChecked: async () => ({ readable: true, projects: [{ path: '/registered', name: 'Registered' }] }),
      listAgentsChecked: async () => ({ readable, agents: [] }),
    });
    const plan = await prepareManagedAssetImport(service, source, request, 'project-1');
    readable = false;
    await expect(user(() => plan.commit('Dispatcher'))).rejects.toThrow('consumer state is unavailable');
    expect(await service.listInertParts('plugin')).toHaveLength(1);
  });
});

it('allows exact-byte reuse with complete shared consumer evidence even when the display scan omits them', async () => {
  const base = path.join(root, '.agents/plugins/referenced'); fs.mkdirSync(base, { recursive: true });
  fs.writeFileSync(path.join(base, 'plugin.json'), JSON.stringify({ $schema: 'https://antigravity.google/schemas/v1/plugin.json', name: 'referenced', description: '' }));
  const source = { root, conventions, plugins: { root, sourceKey: 'registered-source', projectId: 'project-1' } };
  const candidate = (await discoverManagedAssets(source, { includePlugins: true })).candidates.find(c => c.kind === 'plugin')!;
  const copy = await prepareManagedAssetImport(service, source, { candidateId: candidate.id, mode: 'copy', name: 'Strict reference' }, 'project-1');
  const saved = await user(() => copy.commit('Dispatcher'));
  service = makeService(createAssetCatalogStore({ dir: path.join(root, 'catalog') }), createManagedStateStore(path.join(root, 'managed')), {
    listProjectsChecked: async () => ({ readable: true, projects: [{ path: '/registered', name: 'Registered' }] }),
    listAgentsChecked: async () => ({ readable: true, agents: [{ id: 'consumer', name: 'Consumer', color: '', createdAt: '', managed: { version: 2, blocks: [], skills: [], mcps: [], plugins: [{ id: saved.id, enabled: false, excludedConstituents: [] }] } }] }),
  });
  const plan = await prepareManagedAssetImport(service, source, { candidateId: candidate.id, mode: 'reuse', partId: saved.id }, 'project-1');
  expect((await user(() => plan.commit('Dispatcher'))).id).toBe(saved.id);
});
