/** Real native helper-field writer/cache/strict primary; synthetic catalog and inert audit/watch only. */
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
vi.mock('./settings-audit', () => ({ auditChanged: vi.fn(), auditChanges: vi.fn() }));
vi.mock('./managed-agents/legacy-migration', () => ({ legacyClubhouseModeEnabled: () => false, materializedDefaults: fixture.deny, materializedInstructions: fixture.deny }));
vi.mock('./managed-agents/changed-notice', () => ({ noteManagedSettingsChanged: vi.fn() }));
vi.mock('./managed-agents', () => ({ managedAgents: fixture.deny }));
vi.mock('./agent-grants-service', () => ({ applyTemplateGrants: fixture.deny }));
import { createAgentHelperTemplateHost } from './annex-agent-helper-template-host';
import { clearAgentConfigCache, flushAgentConfig, peekCachedDurableConfig, updateDurableConfig } from './agent-config';
import { AnnexAgentHelperTemplates, type PreparedAgentHelperTemplate } from './annex-agent-helper-template';
let root: string, primary: string, id: string, prepared: PreparedAgentHelperTemplate | undefined;
let active: boolean;
const current = () => { if (!active) throw new Error('retired original pairing'); };
const catalog = { templates: async () => [{ id: 'default', name: 'Host default' }, { id: 'chosen', name: 'Chosen' }], defaultTemplate: async () => 'default',
  template: async () => ({ name: 'Chosen', source: 'builtin' as const, truncated: false }) };
beforeEach(async () => {
  fixture.home = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'helper-template-native-'))); root = path.join(fixture.home, 'project');
  await fsp.mkdir(path.join(root, '.clubhouse'), { recursive: true }); await fsp.mkdir(path.join(fixture.home, '.clubhouse-dev'));
  id = 'durable_' + randomUUID(); primary = path.join(root, '.clubhouse', 'agents.json'); active = true;
  await fsp.writeFile(primary, JSON.stringify([{ id, name: 'Native fixture', color: 'indigo', createdAt: '2026-01-01T00:00:00.000Z', managed: { version: 1, blocks: [], skills: [], mcps: [] }, model: 'unchanged-model' }]));
  await fsp.writeFile(path.join(fixture.home, '.clubhouse-dev', 'projects.json'), JSON.stringify({ version: 1, projects: [{ id: 'project', name: 'Project', path: root, addedAt: '2026-01-01T00:00:00.000Z' }] }));
  vi.mocked(fs.watch).mockImplementation((() => Object.assign(new EventEmitter(), { close: vi.fn() })) as typeof fs.watch);
  const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises'); vi.mocked(fsp.rename).mockImplementation(actual.rename);
});
afterEach(async () => { await prepared?.close(); prepared = undefined; clearAgentConfigCache(); await fsp.rm(fixture.home, { recursive: true, force: true }); });
const prepare = async (overrides: Parameters<typeof createAgentHelperTemplateHost>[0] = {}) => prepared = await createAgentHelperTemplateHost({ ...catalog, ...overrides }).prepare({ projectId: 'project', agentId: id }, current);
it('runs actual applyManagedSettings/native precondition/cache acceptance/flush and strict primary observation', async () => {
  const result = await (await prepare()).apply('chosen', current);
  expect(result).toEqual({ applied: true, persistence: 'observed' });
  expect(peekCachedDurableConfig(root, id)?.helperTemplateId).toBe('chosen');
  const persisted = JSON.parse(await fsp.readFile(primary, 'utf8'))[0]; expect(persisted.helperTemplateId).toBe('chosen'); expect(persisted.model).toBe('unchanged-model');
  expect(fixture.deny).not.toHaveBeenCalled();
});
it('retiring pairing while native preparation awaits causes no helper-field cache or primary mutation', async () => {
  const before = await fsp.readFile(primary, 'utf8');
  const result = await prepare({ template: async () => { active = false; return { name: 'Chosen', source: 'builtin', truncated: false }; } });
  expect((await result.apply('chosen', current).catch(() => ({ applied: false }))).applied).toBe(false);
  expect(peekCachedDurableConfig(root, id)?.helperTemplateId).toBeUndefined(); expect(await fsp.readFile(primary, 'utf8')).toBe(before); expect(fixture.deny).not.toHaveBeenCalled();
});
it('an actual primary rename failure preserves accepted native cache and reports persistence unknown', async () => {
  const result = await prepare();
  const actual = await vi.importActual<typeof import('fs/promises')>('fs/promises');
  vi.mocked(fsp.rename).mockImplementation(async (from, to) => { if (String(to) === primary) throw Object.assign(new Error('fixture disk failure'), { code: 'ENOSPC' }); return actual.rename(from, to); });
  expect(await result.apply('chosen', current)).toMatchObject({ applied: true, persistence: 'unknown' });
  expect(peekCachedDurableConfig(root, id)?.helperTemplateId).toBe('chosen'); expect(JSON.parse(await fsp.readFile(primary, 'utf8'))[0].helperTemplateId).toBeUndefined();
  await result.close(); const fresh = await prepare();
  expect(fresh.view).toMatchObject({ value: 'chosen', primaryValue: null });
});
it('a competing native helper choice is rejected by the original expected-value precondition', async () => {
  const result = await prepare(); await updateDurableConfig(root, id, { helperTemplateId: 'local-newer' });
  expect((await result.apply('chosen', current).catch(() => ({ applied: false }))).applied).toBe(false);
  expect(peekCachedDurableConfig(root, id)?.helperTemplateId).toBe('local-newer'); expect(fixture.deny).not.toHaveBeenCalled();
});

it('a second real native writer after acceptance produces observed conflict without rolling back or reapplying the first choice', async () => {
  const result = await prepare({ flush: async p => { await updateDurableConfig(p, id, { helperTemplateId: 'local-after-acceptance' }); await flushAgentConfig(p); } });
  expect(await result.apply('chosen', current)).toEqual({ applied: true, persistence: 'conflict' });
  expect(peekCachedDurableConfig(root, id)?.helperTemplateId).toBe('local-after-acceptance');
  expect(JSON.parse(await fsp.readFile(primary, 'utf8'))[0].helperTemplateId).toBe('local-after-acceptance'); expect(fixture.deny).not.toHaveBeenCalled();
});

it('binds the original reviewed root incarnation even if replacement primary bytes and agent timestamps are identical', async () => {
  const service = new AnnexAgentHelperTemplates(createAgentHelperTemplateHost(catalog));
  try {
    const target = { projectId: 'project', agentId: id }, view = await service.read(target, current);
    const original = await fsp.readFile(primary); await fsp.rename(root, root + '.retained');
    await fsp.mkdir(path.join(root, '.clubhouse'), { recursive: true }); await fsp.writeFile(primary, original);
    await expect(service.admit('original-human', { target, revision: view.revision, expected: view.value, value: 'chosen' }, current)).rejects.toThrow('agent_helper_template_stale');
    expect(await fsp.readFile(primary)).toEqual(original); expect(peekCachedDurableConfig(root, id)).toBeNull();
  } finally { service.close(); }
});
