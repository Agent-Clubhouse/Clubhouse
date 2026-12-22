import { spyOnAtomicFileWrites } from '../../../test/atomic-fs-mock';
/** Real local catalogue/service/config writers and disposable registered sources; inert audit/watch only. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { randomUUID } from 'node:crypto';
const fixture = vi.hoisted(() => ({ home: '', rename: vi.fn(), deny: vi.fn(() => { throw new Error('External operation outside native-setting fixture'); }) }));
vi.mock('electron', () => ({ app: { getPath: () => fixture.home, isPackaged: false, on: vi.fn(), once: vi.fn() } }));
vi.mock('child_process', () => ({ exec: fixture.deny, execSync: fixture.deny, execFile: fixture.deny, execFileSync: fixture.deny, spawn: fixture.deny }));
vi.mock('fs', async original => { const actual = await original<typeof import('fs')>(); return { ...actual, promises: await import('fs/promises'), watch: vi.fn() }; });
vi.mock('fs/promises', async original => { const actual = await original<typeof import('fs/promises')>(); return { ...actual, rename: fixture.rename }; });
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./agent-system', () => ({ resolveOrchestrator: fixture.deny }));
vi.mock('./free-agent-settings', () => ({ accessForNewAgent: fixture.deny, agentAccess: fixture.deny, getPermissionMode: () => false, getDefaultAccess: () => 'ask' }));
vi.mock('./orchestration-policy', () => ({ carryPersonaOrchestration: fixture.deny, setOrchestrationPolicy: fixture.deny }));
vi.mock('./settings-audit', async original => ({ ...await original<typeof import('./settings-audit')>(), auditChanged: vi.fn(), auditChanges: vi.fn() }));
vi.mock('./managed-agents/legacy-migration', () => ({ legacyClubhouseModeEnabled: () => false, materializedDefaults: fixture.deny, materializedInstructions: fixture.deny }));
vi.mock('./managed-agents/changed-notice', () => ({ noteManagedSettingsChanged: vi.fn() }));
vi.mock('./managed-agents', () => ({ managedAgents: fixture.deny }));
vi.mock('./agent-grants-service', () => ({ applyTemplateGrants: fixture.deny }));
import { createManagedSetupTarget } from './managed-setup-target';
import { createManagedMcpSource, type ManagedPayloadSourceDeps } from './managed-payload-source';
import { createManagedAgentsService, type ManagedAgentsService } from './managed-agents/service';
import { createAssetCatalogStore, type AssetCatalogStore } from './asset-catalog/store';
import { readSetupLibraryForDisplay } from './asset-catalog/display-metadata';
import { createManagedStateStore } from './managed-agents/state-store';
import { clearAgentConfigCache, getDurableConfig, setManagedSetup, peekDurableConfigsChecked, peekCachedDurableConfig, updateDurableConfig, flushAgentConfig as configFlush } from './agent-config';
import { CLUBHOUSE_MCP_PART_ID } from '../../shared/managed-agents-types';
import { HostOperationError } from './annex-host-operations';
import type { ManagedPartTarget } from '../../shared/remote-managed-parts';
import { withSettingsSurface } from './settings-audit';
let root: string, primary: string, catalogDir: string, stateDir: string, id: string, mcpId: string, active: boolean, catalog: AssetCatalogStore, local: ManagedAgentsService;
let captured: Awaited<ReturnType<ReturnType<typeof createManagedMcpSource>>> | undefined;
const current = () => { if (!active) throw new HostOperationError('managed_mcps_authorization_revoked'); };
const draft = { name: 'Human MCP', description: 'Custom description', content: { serverKey: 'human-mcp', transport: 'stdio' as const, command: 'node', args: ['--literal', 'Human literal text\r\n🙂'], envVars: ['HUMAN_MODE'] } };
beforeEach(async () => {
  const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises'); vi.mocked(fsp.rename).mockImplementation(actual.rename);
  fixture.home = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'managed-block-native-'))); root = path.join(fixture.home, 'project');
  catalogDir = path.join(fixture.home, 'catalog'); stateDir = path.join(fixture.home, 'managed');
  await fsp.mkdir(path.join(root, '.clubhouse'), { recursive: true }); await fsp.mkdir(path.join(fixture.home, '.clubhouse-dev'));
  let next = 0; catalog = createAssetCatalogStore({ dir: catalogDir, newId: () => `asset-${++next}` });
  mcpId = (await catalog.createAsset({ kind: 'mcp', name: 'Original MCP', payload: { serverKey: 'original-mcp', transport: 'stdio', command: 'node', args: ['Original text'], env: { MODE: 'development' }, auth: 'external', upstream: { package: 'vendor-pkg', version: '1.2.3' } } })).id;
  id = 'durable_' + randomUUID(); primary = path.join(root, '.clubhouse', 'agents.json'); active = true;
  await fsp.writeFile(primary, JSON.stringify([{ id, name: 'Native fixture', color: 'indigo', createdAt: '2026-01-01T00:00:00.000Z', worktreePath: path.join(root, 'worktree'),
    managed: { version: 1, blocks: [], skills: [], mcps: [CLUBHOUSE_MCP_PART_ID, mcpId] }, model: 'Kept model', access: 'ask', freeAgentMode: false, sandbox: 'workspace-write', approvalPolicy: 'on-request' }]));
  await fsp.writeFile(path.join(fixture.home, '.clubhouse-dev', 'projects.json'), JSON.stringify({ version: 1, projects: [{ id: 'project', name: 'Project', path: root, addedAt: '2026-01-01T00:00:00.000Z' }] }));
  vi.mocked(fs.watch).mockImplementation((() => Object.assign(new EventEmitter(), { close: vi.fn() })) as typeof fs.watch);
  local = createManagedAgentsService({ catalog, state: createManagedStateStore(stateDir), listProjects: async () => [{ path: root, name: 'Project' }],
    listAgents: async p => (await peekDurableConfigsChecked(p)).agents, getAgent: getDurableConfig, setManagedSetup, isRunning: () => false });
});
afterEach(async () => { await captured?.close(); captured = undefined; clearAgentConfigCache(); await fsp.rm(fixture.home, { recursive: true, force: true }); });
const target = (partId: string | undefined = mcpId): ManagedPartTarget => ({ projectId: 'project', agentId: id, ...(partId && { partId }) });
const capture = (overrides: Partial<ManagedPayloadSourceDeps> = {}) => createManagedMcpSource({ catalogDir: () => catalogDir, stateDir: () => stateDir, service: () => local,
  consumers: part => local.consumers(part), target: createManagedSetupTarget({ library: () => readSetupLibraryForDisplay(catalogDir) }), ...overrides });
const prepare = async (selection = target(), overrides: Partial<ManagedPayloadSourceDeps> = {}) => captured = await capture(overrides)(selection, current);
it('reads a whole native MCP without metadata creation, cache warming or external effects', async () => {
  const before = await fsp.readFile(primary, 'utf8'), source = await prepare();
  expect(source.part).toMatchObject({ id: mcpId, builtin: false, content: { serverKey: 'original-mcp', command: 'node', envVars: ['MODE'] } });
  expect(JSON.stringify(source.part)).not.toContain('development'); expect(JSON.stringify(source.part)).not.toContain('auth'); expect(JSON.stringify(source.part)).not.toContain('upstream');
  expect(source.selected).toBe(true); expect(fs.existsSync(stateDir)).toBe(false); expect(peekCachedDurableConfig(root, id)).toBeNull();
  expect(await fsp.readFile(primary, 'utf8')).toBe(before); expect(fixture.deny).not.toHaveBeenCalled();
  await source.close(); expect(() => source.publicationCurrent()).not.toThrow();
});
it('creates and selects literal MCP parts with the native service, keeping policies', async () => {
  const source = await prepare({ projectId: 'project', agentId: id }); source.validate('create', draft);
  const outcome = await source.apply('create', draft, current);
  expect(outcome).toMatchObject({ applied: true, result: { complete: true, catalog: 'committed', metadata: 'saved', selection: 'observed' } });
  const created = outcome.result!.partId!;
  expect(await local.getPart(created)).toMatchObject({ name: draft.name, description: draft.description, content: { kind: 'mcp', ...draft.content } });
  const saved = JSON.parse(await fsp.readFile(primary, 'utf8'))[0]; expect(saved.managed.mcps).toEqual([CLUBHOUSE_MCP_PART_ID, mcpId, created]);
  expect(saved).toMatchObject({ access: 'ask', freeAgentMode: false, sandbox: 'workspace-write', approvalPolicy: 'on-request', model: 'Kept model' });
  expect(fixture.deny).not.toHaveBeenCalled();
});
it('updates literal content and metadata without changing agent selection or execution settings', async () => {
  const before = await fsp.readFile(primary, 'utf8'), source = await prepare(); source.validate('update', draft);
  expect(await source.apply('update', draft, current)).toMatchObject({ applied: true, result: { complete: true, selection: 'not_requested' } });
  expect(await local.getPart(mcpId)).toMatchObject({ name: draft.name, description: draft.description, revision: 2, content: { kind: 'mcp', ...draft.content } });
  const saved = await catalog.readRevision(mcpId, 2); expect(saved).toMatchObject({ auth: 'external', upstream: { package: 'vendor-pkg', version: '1.2.3' } });
  expect(await fsp.readFile(primary, 'utf8')).toBe(before);
});
it('forks and returns to shared through the original guarded native selection', async () => {
  const first = await prepare(), forked = await first.apply('fork', undefined, current);
  expect(forked).toMatchObject({ applied: true, result: { complete: true, selection: 'observed' } });
  const copy = forked.result!.partId!; expect(copy).not.toBe(mcpId); expect(peekCachedDurableConfig(root, id)?.managed?.mcps).toEqual([CLUBHOUSE_MCP_PART_ID, copy]);
  await first.close(); const second = await prepare(target(copy)); expect(second.part?.forkedFrom).toBe(mcpId);
  expect(await second.apply('back_to_shared', undefined, current)).toMatchObject({ applied: true, result: { complete: true, catalog: 'not_changed', metadata: 'not_changed', selection: 'observed' } });
  expect(peekCachedDurableConfig(root, id)?.managed?.mcps).toEqual([CLUBHOUSE_MCP_PART_ID, mcpId]); expect((await catalog.read()).assets[copy]).toBeDefined();
});
it('keeps a created id after an uncertain metadata write and never selects a second copy', async () => {
  const source = await prepare({ projectId: 'project', agentId: id }), actual = await vi.importActual<typeof import('fs/promises')>('fs/promises');
  vi.mocked(fsp.rename).mockImplementation(async (from, to) => { if (String(to) === path.join(stateDir, 'state.json')) throw Object.assign(new Error('Fixture storage failure'), { code: 'ENOSPC' }); return actual.rename(from, to); });
  const result = await source.apply('create', draft, current); expect(result).toMatchObject({ applied: true, result: { complete: false, catalog: 'committed', metadata: 'unknown', selection: 'unknown' } });
  expect(result.result?.partId).toBeTruthy(); expect(peekCachedDurableConfig(root, id)?.managed?.mcps ?? [CLUBHOUSE_MCP_PART_ID, mcpId]).toEqual([CLUBHOUSE_MCP_PART_ID, mcpId]);
  expect(Object.values((await catalog.read()).assets).filter(p => p.name === draft.name)).toHaveLength(1);
});
it('refuses a revoked agents.json pre-rename, retires only its unsaved selection, and permits later local edits', async () => {
  const source = await prepare(), before = await fsp.readFile(primary, 'utf8');
  let revoked = false;
  const sync = spyOnAtomicFileWrites(fsp).mockImplementation(async (...args) => {
    if (path.dirname(args[0]) === path.dirname(primary) && path.basename(args[0]).startsWith('.agents.json.tmp-') && !revoked) { revoked = true; active = false; }
  });
  try {
    const outcome = await source.apply('fork', undefined, current); expect(revoked).toBe(true);
    expect(outcome).toMatchObject({ applied: true, result: { complete: false, catalog: 'committed', selection: 'unknown' } });
    expect(await fsp.readFile(primary, 'utf8')).toBe(before);
    await updateDurableConfig(root, id, { mission: 'Later local mission' }); await configFlush(root);
    const saved = JSON.parse(await fsp.readFile(primary, 'utf8'))[0]; expect(saved.managed.mcps).toEqual([CLUBHOUSE_MCP_PART_ID, mcpId]); expect(saved.mission).toBe('Later local mission');
  } finally { sync.mockRestore(); }
});
it('withholds a delayed private publication after same-path revision bytes or the target change', async () => {
  const source = await prepare(); await source.close();
  const file = path.join(catalogDir, 'revisions', mcpId, '1.json'), bytes = await fsp.readFile(file);
  await fsp.writeFile(file, bytes); expect(() => source.publicationCurrent()).toThrow();
});
it('keeps target retirement in the MCP error domain after the original read lease closes', async () => {
  const source = await prepare(); await source.close();
  await updateDurableConfig(root, id, { mission: 'Later local mission' }); await configFlush(root);
  expect(() => source.publicationCurrent()).toThrow('managed_mcps_stale');
});

it('refuses an oversized immutable read as staging capacity, before allocating or parsing MCP content', async () => {
  const { MANAGED_PAYLOAD_LIMITS } = await import('../../shared/remote-managed-payloads');
  await fsp.truncate(path.join(catalogDir, 'revisions', mcpId, '1.json'), MANAGED_PAYLOAD_LIMITS.payloadBytes + 1);
  await expect(prepare()).rejects.toThrow('managed_mcps_staging_busy');
  expect(peekCachedDurableConfig(root, id)).toBeNull(); expect(fixture.deny).not.toHaveBeenCalled();
});

it('reads the built-in Clubhouse MCP under native reserved-field rules without executing it', async () => {
  await local.ensureBuiltins();
  const source = await prepare(target(CLUBHOUSE_MCP_PART_ID));
  expect(source.part).toMatchObject({ id: CLUBHOUSE_MCP_PART_ID, builtin: true, content: { serverKey: 'clubhouse' } });
  expect(() => source.validate('fork')).toThrow('managed_mcps_invalid');
  expect(fixture.deny).not.toHaveBeenCalled();
});

it.each(['sandbox', 'approvalPolicy'] as const)('refuses selection writes when a warm cache hides corrupt saved %s', async axis => {
  await updateDurableConfig(root, id, { mission: 'Warm cache fixture' }); await configFlush(root);
  expect(peekCachedDurableConfig(root, id)?.sandbox).toBe('workspace-write');
  expect(peekCachedDurableConfig(root, id)?.approvalPolicy).toBe('on-request');
  const rows = JSON.parse(await fsp.readFile(primary, 'utf8')); rows[0][axis] = null;
  await fsp.writeFile(primary, JSON.stringify(rows));
  const originalPrimary = await fsp.readFile(primary, 'utf8'), originalCatalog = await fsp.readFile(path.join(catalogDir, 'catalog.json'), 'utf8');
  const source = await prepare();
  await expect(source.apply('fork', undefined, current)).rejects.toThrow('managed_mcps_unavailable');
  expect(await fsp.readFile(primary, 'utf8')).toBe(originalPrimary); expect(await fsp.readFile(path.join(catalogDir, 'catalog.json'), 'utf8')).toBe(originalCatalog);
});

it.each(['create', 'update', 'fork'] as const)('a legitimate paired human %s reaches the native MCP catalog writer', async action => {
  const source = await prepare(action === 'create' ? { projectId: 'project', agentId: id } : target());
  source.validate(action, action === 'fork' ? undefined : draft);
  const outcome = await withSettingsSurface('annex_desktop', 'original-paired-human-fingerprint', () => source.apply(action, action === 'fork' ? undefined : draft, current));
  expect(outcome).toMatchObject({ applied: true, result: { complete: true, catalog: 'committed' } });
});

it.each(['sandbox', 'approvalPolicy'] as const)('back-to-shared refuses corrupt saved %s even with a warm cache', async axis => {
  const first = await prepare(), made = await first.apply('fork', undefined, current);
  expect(made.result?.complete).toBe(true);
  const copy = made.result!.partId!;
  await first.close(); await configFlush(root);
  const rows = JSON.parse(await fsp.readFile(primary, 'utf8')); rows[0][axis] = null;
  await fsp.writeFile(primary, JSON.stringify(rows));
  const before = await fsp.readFile(primary, 'utf8'), catalogBefore = await catalog.read();
  const source = await prepare(target(copy));
  await expect(source.apply('back_to_shared', undefined, current)).rejects.toThrow('managed_mcps_unavailable');
  expect(await fsp.readFile(primary, 'utf8')).toBe(before);
  expect(await catalog.read()).toEqual(catalogBefore);
});

it('revocation during a Windows rename retry preserves the original MCP selection', async () => {
  const source = await prepare(), before = await fsp.readFile(primary, 'utf8');
  const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises');
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  let attempted = 0;
  vi.mocked(fsp.rename).mockImplementation(async (from, to) => {
    if (String(to) === primary) { attempted++; active = false; throw Object.assign(new Error('Sharing fixture'), { code: 'EPERM' }); }
    return actual.rename(from, to);
  });
  try {
    const outcome = await source.apply('fork', undefined, current);
    expect(outcome).toMatchObject({ applied: true, result: { complete: false, catalog: 'committed', selection: 'unknown' } });
    expect(attempted).toBe(1);
    expect(await fsp.readFile(primary, 'utf8')).toBe(before);
    vi.mocked(fsp.rename).mockImplementation(actual.rename);
    await updateDurableConfig(root, id, { mission: 'After retry refusal' }); await configFlush(root);
    expect(JSON.parse(await fsp.readFile(primary, 'utf8'))[0]).toMatchObject({ mission: 'After retry refusal', managed: { mcps: [CLUBHOUSE_MCP_PART_ID, mcpId] } });
  } finally { Object.defineProperty(process, 'platform', platform); }
});

it('independent review repro: native-valid long MCP descriptions remain readable remotely', async () => {
  const value = { ...draft, description: 'd'.repeat(2001) };
  const created = await local.createPart({ ...value, content: { kind: 'mcp', ...value.content } });
  expect((await local.getPart(created.id)).description).toBe(value.description);
  // A native-valid saved MCP must remain available to remote read/fork/update.
  const source = await prepare(target(created.id));
  expect(source.part?.description).toBe(value.description);
});
