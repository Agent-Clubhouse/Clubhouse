import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from 'electron';
import { removeTestTempDirSync } from '../../../../test/temp-dir';
import type { DurableAgentConfig } from '../../../shared/types';
import type { ManagedPluginPayload } from '../../../shared/asset-catalog-types';
import { CLUBHOUSE_MCP_PART_ID, type ManagedAgentSetup, type ManagedPluginImpactPreview } from '../../../shared/managed-agents-types';
import { ANTIGRAVITY_PROVIDER_ID } from '../../../shared/providers/antigravity';
import { BUILTIN_PROVIDER_IDS } from '../../../shared/providers/descriptors';
import { createAssetCatalogStore, installBuiltinAsset } from '../asset-catalog/store';
import { canonicalHash } from '../asset-catalog/canonical-hash';
import { _resetSettingsAuditForTesting, withSettingsSurface } from '../settings-audit';
import { createManagedStateStore } from './state-store';
import { createManagedAgentsService, ManagedError } from './service';
import { builtinParts } from './builtins';
import { planManagedPluginProjection, type CanonicalProjectionInput } from './projection';
import { compatibilityReceipt, pluginCarryOverDiff } from './compatibility';
import { managedActivationFor } from './activation';
import { resolveManagedSetup, setupFingerprint } from './delivery';
import { readPluginCandidate } from './plugin-import';
import { pluginConsumerFence } from './plugin-consumer-fence';
import { PluginMcpGovernance } from './plugin-mcp-governance';
import { resolveManagedRuntimePreference } from './runtime-preference';
import { resetAllSettingsStoresForTests } from '../settings-store';

vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => os.tmpdir() } }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
const user = <T>(fn: () => T) => withSettingsSurface('ui', undefined, fn);
let root: string;
let catalog: ReturnType<typeof createAssetCatalogStore>;
let state: ReturnType<typeof createManagedStateStore>;
let service: ReturnType<typeof createManagedAgentsService>;
let agents: DurableAgentConfig[];
let running: Set<string>;
let readable: boolean;
let generation: number;
let nativeGovernanceFence: boolean;
let assignmentsFail: boolean;
let changed: () => void;
let pluginId: string;
let original: ManagedPluginPayload;

beforeEach(async () => {
  _resetSettingsAuditForTesting(false);
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'plugin-lifecycle-'));
  catalog = createAssetCatalogStore({ dir: path.join(root, 'catalog') });
  const core = builtinParts().find(part => part.id === CLUBHOUSE_MCP_PART_ID)!;
  await withSettingsSurface('system', undefined, () => installBuiltinAsset(catalog, { assetId: core.id, kind: core.kind, name: core.name, builtinId: core.id, expectedRevision: 0, payload: core.payload }));
  state = createManagedStateStore(path.join(root, 'managed'));
  agents = []; running = new Set(); readable = true; generation = 0; nativeGovernanceFence = false; assignmentsFail = false; changed = vi.fn<() => void>();
  service = createManagedAgentsService({ catalog, state,
    listProjects: async () => [{ id: 'project', path: root, name: 'Project' }],
    listProjectsChecked: async () => ({ readable, projects: [{ id: 'project', path: root, name: 'Project' }] }),
    listAgents: async () => structuredClone(agents), listAgentsChecked: async () => ({ readable, agents: structuredClone(agents) }),
    getAgent: async (_project, id) => structuredClone(agents.find(agent => agent.id === id) ?? null),
    setManagedSetup: async (_project, id, setup, precondition) => {
      const agent = agents.find(row => row.id === id)!;
      await precondition?.prepare(); precondition?.check(agent);
      if (assignmentsFail) throw new Error('assignment unavailable');
      if (setup) agent.managed = setup;
    },
    pluginConsumerFence: () => {
      if (nativeGovernanceFence) return pluginConsumerFence(async () => ({ readable, projects: [{ path: root }] }));
      const captured = generation; return () => { if (captured !== generation) throw new ManagedError('stale'); };
    },
    isRunning: id => running.has(id), resolveProvider: async (_project, provider) => provider,
    onChanged: changed,
  });
  const child = await user(() => catalog.createAsset({ kind: 'rule', name: 'Style', payload: { content: 'Old style', sourceLocation: 'style.md', activation: 'always', originalTrigger: null } }));
  const payload = await catalog.readRevision(child.id, 1);
  const entry = await user(() => catalog.createPluginBundle({ name: 'Shared', children: [], plugin: {
    schemaVersion: 1, description: '', scope: { kind: 'app' }, bundleSha256: canonicalHash('original'),
    inventoryFiles: [{ path: 'style.md', content: 'Old style' }],
    provenance: { format: 'clubhouse', importerVersion: 1, sourceKey: 'fixture', manifestSha256: canonicalHash('manifest'), sourceSnapshotSha256: canonicalHash('source') },
  }, source: { kind: 'managed-plugin-import', format: 'clubhouse', sourceKey: 'fixture' },
  existingConstituents: [{ key: 'style', kind: 'rule', assetId: child.id, revision: 1, sha256: canonicalHash(payload) }] }));
  pluginId = entry.id; original = await catalog.readRevision(pluginId, 1) as ManagedPluginPayload;
});
afterEach(() => { vi.useRealTimers(); removeTestTempDirSync(root); });

function addAgent(id: string, provider: string = BUILTIN_PROVIDER_IDS[0], templateId?: string): DurableAgentConfig {
  const agent: DurableAgentConfig = { id, name: id, color: 'blue', createdAt: '', worktreePath: path.join(root, id), orchestrator: provider,
    access: 'ask', sandbox: 'read-only', approvalPolicy: 'untrusted',
    managed: { version: 2, blocks: [], skills: [], mcps: [], plugins: [{ id: pluginId, enabled: true, excludedConstituents: [] }], ...(templateId && { templateId }) } };
  agents.push(agent); return agent;
}
async function updated(content = 'New style'): Promise<ManagedPluginPayload> {
  const rule = await user(() => catalog.createAsset({ kind: 'rule', name: 'Changed style', payload: { content, sourceLocation: 'style.md', activation: 'always', originalTrigger: null } }));
  const payload = await catalog.readRevision(rule.id, 1);
  return { ...original, bundleSha256: canonicalHash(content), inventoryFiles: [{ path: 'style.md', content }],
    constituents: [{ key: 'style', kind: 'rule', assetId: rule.id, revision: 1, sha256: canonicalHash(payload) }] };
}
async function commit(preview: ManagedPluginImpactPreview, actor = 'alice') {
  return user(() => service.commitPluginImpact(pluginId, preview.confirmationToken!, preview.targetPlanDigest, actor));
}
async function previewUpdate(content?: string) {
  return service.previewPluginImpact(pluginId, { operation: 'update', payload: await updated(content) }, 'alice');
}

describe('shared managed plugin lifecycle', () => {
  it('supports omitted-version templates and visits composite consumers once with deterministic order', async () => {
    const setup: Omit<ManagedAgentSetup, 'version' | 'templateId'> = { blocks: [], skills: [], mcps: [], plugins: [{ id: pluginId, enabled: true, excludedConstituents: [] }] };
    await state.update(saved => { saved.version = 2; saved.templates.team = { id: 'team', name: 'Team', description: '', builtin: false, setup, settings: {}, updatedAt: '' }; });
    addAgent('direct'); addAgent('both', BUILTIN_PROVIDER_IDS[0], 'team');
    const templateOnly = addAgent('template-only', BUILTIN_PROVIDER_IDS[0], 'team'); templateOnly.managed!.plugins = [];
    const preview = await previewUpdate();
    expect((await state.read()).templates.team.setup).not.toHaveProperty('version');
    expect(preview.unknownImpact).toBe(false); expect(preview.blocked).toBe(false);
    expect(preview.confirmationToken).toBeDefined();
    expect(preview.consumers).toHaveLength(4);
    expect(preview.consumers.find(c => c.id === 'both')?.paths).toEqual(['direct', 'template']);
    expect(preview.consumers.find(c => c.id === 'template-only')?.after[0].constituents).toHaveLength(0);
    for (const consumer of preview.consumers.filter(c => c.id !== 'template-only')) {
      for (const plan of consumer.after) {
        expect(plan.constituents).toHaveLength(1); expect(plan.instructionOrder).toEqual([`${pluginId}:style`]);
      }
    }
  });

  it('publishes a new immutable snapshot, reports running setup changes and preserves policies', async () => {
    const agent = addAgent('running'); running.add(agent.id);
    const before = structuredClone(agent);
    const preview = await previewUpdate();
    const receipt = await commit(preview);
    expect(receipt).toMatchObject({ catalog: 'committed', revision: 2, status: 'complete', consumers: [{ id: 'running', status: 'setup_changed' }] });
    expect(agents[0]).toEqual(before); expect(changed).toHaveBeenCalledOnce();
    expect(await catalog.readRevision(pluginId, 1)).toEqual(original);
    expect(JSON.stringify(receipt)).not.toMatch(/executionApproval|secret|command|envVars/);
    const compatibility = compatibilityReceipt({ desired: preview.consumers[0].after[0], materialized: preview.consumers[0].before[0], running: true });
    expect(compatibility).toMatchObject({ setupChanged: true, runningEvidence: 'recorded_at_start', matchesDesired: false });
    expect(compatibility.running?.executionPlanDigest).toEqual(preview.consumers[0].before[0].executionPlanDigest);
    expect(compatibilityReceipt({ desired: compatibility.desired, running: true }).running).toBeNull();
  });

  it.each(['actor', 'digest', 'consumer', 'source', 'fence', 'expiry'] as const)('refuses a stale %s before the shared write', async race => {
    addAgent('consumer'); const preview = await previewUpdate();
    let actor = 'alice';
    if (race === 'actor') actor = 'mallory';
    if (race === 'digest') preview.targetPlanDigest = '0'.repeat(64);
    if (race === 'consumer') agents[0].managed!.plugins![0].enabled = false;
    if (race === 'source') {
      const entry = (await catalog.read()).assets[pluginId];
      await user(() => catalog.saveRevision({ assetId: pluginId, expectedRevision: entry.headRevision, payload: { ...original, description: 'Changed' } }, { check: () => {} }, async () => {}));
    }
    if (race === 'fence') generation++;
    if (race === 'expiry') { vi.useFakeTimers(); vi.setSystemTime(Date.now() + 11 * 60 * 1000); }
    await expect(commit(preview, actor)).rejects.toThrow();
    expect((await catalog.read()).assets[pluginId].headRevision).toBe(race === 'source' ? 2 : 1);
  });

  it('rechecks live authorization at the native publication fence', async () => {
    addAgent('consumer'); const preview = await previewUpdate();
    const guard = vi.fn(() => { throw new ManagedError('not_permitted'); });
    await expect(user(() => service.commitPluginImpact(pluginId, preview.confirmationToken!, preview.targetPlanDigest, 'alice', async () => guard))).rejects.toMatchObject({ code: 'not_permitted' });
    expect(guard).toHaveBeenCalled(); expect((await catalog.read()).assets[pluginId].headRevision).toBe(1);
  });

  it('uses each confirmation once and preserves it after a different caller tries it', async () => {
    addAgent('consumer'); const preview = await previewUpdate();
    await expect(commit(preview, 'mallory')).rejects.toMatchObject({ code: 'stale' });
    await commit(preview);
    await expect(commit(preview)).rejects.toMatchObject({ code: 'stale' });
  });

  it('refuses unknown consumer impact and exposes no token or private error', async () => {
    readable = false;
    const preview = await previewUpdate();
    expect(preview).toMatchObject({ unknownImpact: true, blocked: true });
    expect(preview.confirmationToken).toBeUndefined();
    await expect(commit(preview)).rejects.toMatchObject({ code: 'stale' });
  });

  it.each([true, false])('refuses missing durable-agent setup versions before classifying non-use (references plugin: %s)', async referencesPlugin => {
    addAgent('affected');
    const agent = addAgent('unversioned');
    if (!referencesPlugin) agent.managed!.plugins = [];
    const malformed: Partial<ManagedAgentSetup> = agent.managed!;
    delete malformed.version;
    expect(agent.managed).not.toHaveProperty('version');
    const preview = await previewUpdate();
    expect(preview).toMatchObject({ unknownImpact: true, blocked: true });
    expect(preview.confirmationToken).toBeUndefined();
    expect((await catalog.read()).assets[pluginId].headRevision).toBe(1);
  });

  it.each([
    { name: 'future managed version', patch: { version: 3 } },
    { name: 'malformed blocks', patch: { blocks: 'not-an-array' } },
    { name: 'malformed skills', patch: { skills: [42] } },
    { name: 'missing MCP list', patch: { mcps: undefined } },
    { name: 'unknown managed field', patch: { futurePlugins: ['unseen'] } },
    { name: 'malformed template reference', patch: { templateId: 42 } },
    { name: 'malformed helper changes', patch: { helperChanges: { added: 'not-an-array', removed: [] as string[] } } },
  ])('refuses $name on an otherwise non-using consumer', async ({ patch }) => {
    addAgent('affected');
    const unrelated = addAgent('unrelated'); unrelated.managed!.plugins = [];
    Object.assign(unrelated.managed!, patch);
    const preview = await previewUpdate();
    expect(preview).toMatchObject({ unknownImpact: true, blocked: true });
    expect(preview.confirmationToken).toBeUndefined();
    expect((await catalog.read()).assets[pluginId].headRevision).toBe(1);
  });

  it.each([{ name: 'null', value: null }, { name: 'false', value: false }, { name: 'array', value: [] as unknown[] }])('refuses a malformed $name managed block before classifying a consumer as plain', async ({ value }) => {
    const unrelated = addAgent('unrelated');
    Object.assign(unrelated, { managed: value });
    const preview = await previewUpdate();
    expect(preview).toMatchObject({ unknownImpact: true, blocked: true });
    expect(preview.confirmationToken).toBeUndefined();
  });

  it('reports known-empty desired evidence when the final plugin is removed from a running agent', async () => {
    const agent = addAgent('running'); running.add(agent.id);
    const resolved = await resolveManagedSetup(service, agent.managed!, agent, { projectPath: root });
    const materialized = { ...setupFingerprint(agent, resolved), pluginProjection: resolved.pluginProjection };
    const preview = await service.previewPluginImpact(pluginId, { operation: 'remove' }, 'alice');
    expect((await commit(preview)).status).toBe('complete');
    expect(agent.managed!.plugins).toEqual([]);
    const activation = await managedActivationFor({ service, agent, running: true, materialized, deliveryFailed: false, projectPath: root });
    expect(activation.compatibility).toMatchObject({ matchesDesired: false, setupChanged: true, desired: { plugins: [] } });
    expect(activation.compatibility.running?.plugins.map(plugin => plugin.id)).toEqual([pluginId]);
    const unknown = compatibilityReceipt({ materialized: materialized.pluginProjection, running: true });
    expect(unknown.matchesDesired).toBeNull(); expect(unknown.setupChanged).toBe(false);
  });

  it('checks UTF-8 byte budget for every Antigravity consumer without truncation', async () => {
    addAgent('one', ANTIGRAVITY_PROVIDER_ID); addAgent('two', ANTIGRAVITY_PROVIDER_ID);
    const exact = await previewUpdate('é'.repeat(12000));
    expect(exact.blocked).toBe(false);
    expect(exact.consumers.every(c => c.after[0].antigravityBudget?.bytes === 24000)).toBe(true);
    const overflow = await previewUpdate('é'.repeat(12000) + 'x');
    expect(overflow.blocked).toBe(true); expect(overflow.confirmationToken).toBeUndefined();
    expect(overflow.consumers.every(c => c.after[0].reasons.some(reason => reason.code === 'antigravity_instructions_too_large'))).toBe(true);
  });

  it('rolls back as a new revision and keeps both previous immutable revisions', async () => {
    addAgent('consumer'); await commit(await previewUpdate());
    const preview = await service.previewPluginImpact(pluginId, { operation: 'rollback', revision: 1 }, 'alice');
    expect((await commit(preview)).revision).toBe(3);
    expect(await catalog.readRevision(pluginId, 3)).toEqual(original);
    expect(await catalog.readRevision(pluginId, 1)).toEqual(original);
  });

  it('forks Keep mine for one consumer and leaves shared consumers and execution policy intact', async () => {
    addAgent('mine'); addAgent('shared');
    const policy = { access: agents[0].access, sandbox: agents[0].sandbox, approvalPolicy: agents[0].approvalPolicy };
    const receipt = await user(() => service.forkPlugin(pluginId, { kind: 'agent', projectPath: root, agentId: 'mine' }, 'Personal copy', 'alice'));
    expect(receipt.status).toBe('complete'); expect(receipt.forkId).not.toBe(pluginId);
    expect(agents[0].managed!.plugins![0].id).toBe(receipt.forkId);
    expect(agents[1].managed!.plugins![0].id).toBe(pluginId); expect(agents[0]).toMatchObject(policy);
    expect(await catalog.readRevision(receipt.forkId!, 1)).toEqual(original);
    expect((await catalog.read()).assets[receipt.forkId!]).not.toHaveProperty('approvals');
  });

  it('reports an assigned-copy failure as partial with the retained independent identity', async () => {
    addAgent('mine'); assignmentsFail = true;
    const receipt = await user(() => service.forkPlugin(pluginId, { kind: 'agent', projectPath: root, agentId: 'mine' }, 'Retained copy', 'alice'));
    expect(receipt).toMatchObject({ status: 'partial', consumers: [{ id: 'mine', status: 'failed' }] });
    expect((await catalog.read()).assets[receipt.forkId!]).toBeDefined();
    expect(agents[0].managed!.plugins![0].id).toBe(pluginId);
  });

  it('previews removal and reports every failed post-publication cleanup without a restart', async () => {
    addAgent('running'); running.add('running'); assignmentsFail = true;
    const preview = await service.previewPluginImpact(pluginId, { operation: 'remove' }, 'alice');
    expect(preview.consumers[0].carryOver[0].removed).toHaveLength(1);
    const receipt = await commit(preview);
    expect(receipt).toMatchObject({ catalog: 'committed', status: 'partial', consumers: [{ id: 'running', status: 'failed' }] });
    expect((await catalog.read()).assets[pluginId]).toBeUndefined();
  });

  it('collapses identical child pins selected through two composite paths without duplicate delivery', async () => {
    const copy = await user(() => catalog.createPluginBundle({ name: 'Second selection', plugin: original, children: [], existingConstituents: original.constituents,
      source: { kind: 'managed-plugin-import', format: 'clubhouse', sourceKey: 'fixture' } }));
    const agent = addAgent('consumer');
    agent.managed!.plugins!.push({ id: copy.id, enabled: true, excludedConstituents: [] });
    const plan = await service.projectSetup(agent.managed!, { provider: BUILTIN_PROVIDER_IDS[0] });
    expect(plan.blocks).toHaveLength(1); expect(plan.summary.constituents).toHaveLength(2);
    expect(plan.rawInstructions).toBe('Old style');
  });

  it('reports skill collisions for every affected consumer and refuses confirmation', async () => {
    const skill = await user(() => catalog.createAsset({ kind: 'skill', name: 'Existing review', payload: { skillName: 'review', files: [{ path: 'SKILL.md', content: 'Existing' }] } }));
    const competing = await user(() => catalog.createAsset({ kind: 'skill', name: 'Plugin review', payload: { skillName: 'REVIEW', files: [{ path: 'SKILL.md', content: 'Different bytes' }] } }));
    const payload = await catalog.readRevision(competing.id, 1);
    addAgent('one').managed!.skills.push(skill.id); addAgent('two').managed!.skills.push(skill.id);
    const preview = await service.previewPluginImpact(pluginId, { operation: 'update', payload: { ...original, constituents: [
      { key: 'review', kind: 'skill', assetId: competing.id, revision: 1, sha256: canonicalHash(payload) },
    ] } }, 'alice');
    expect(preview.blocked).toBe(true); expect(preview.confirmationToken).toBeUndefined();
    expect(preview.consumers.every(consumer => consumer.after[0].reasons.some(reason => reason.code === 'skill_folder_collision'))).toBe(true);
  });

  it('keeps scoped rules inert and requires an explicit exclusion after an update', async () => {
    addAgent('consumer');
    const rule = await user(() => catalog.createAsset({ kind: 'rule', name: 'Scoped', payload: { content: 'Scoped guard', sourceLocation: 'style.md', activation: 'manual', originalTrigger: null } }));
    const payload = await catalog.readRevision(rule.id, 1);
    const preview = await service.previewPluginImpact(pluginId, { operation: 'update', payload: { ...original, constituents: [
      { key: 'style', kind: 'rule', assetId: rule.id, revision: 1, sha256: canonicalHash(payload) },
    ] } }, 'alice');
    expect(preview.blocked).toBe(true); expect(preview.consumers[0].carryOver[0].newlyInert).toHaveLength(1);
    expect(preview.consumers[0].after[0].inertConstituents[0]).toMatchObject({ reason: 'scoped_rule_unsupported' });
  });

  it('pushes plugin selections through resulting consumer policy checks and retains independent policy axes', async () => {
    const template = await user(() => service.saveTemplate({ name: 'Team', description: '', setup: { blocks: [], skills: [], mcps: [], plugins: [] }, settings: {} }));
    const agent = addAgent('consumer', BUILTIN_PROVIDER_IDS[0], template.id); agent.managed!.plugins = [];
    const next = { setup: { ...template.setup, plugins: [{ id: pluginId, enabled: true, excludedConstituents: [] }] }, settings: {} };
    const checkSettingsAccess = vi.fn(() => { throw new ManagedError('not_permitted'); });
    await expect(user(() => service.pushTemplate(template.id, next, [{ projectPath: root, agentId: agent.id }], { checkSettingsAccess }))).rejects.toMatchObject({ code: 'not_permitted' });
    expect(checkSettingsAccess).toHaveBeenCalledOnce(); expect(agent.managed!.plugins).toEqual([]);
    const checked = vi.fn();
    const results = await user(() => service.pushTemplate(template.id, next, [{ projectPath: root, agentId: agent.id }], { checkSettingsAccess: checked }));
    expect(results[0].changed).toBe(true); expect(checked).toHaveBeenCalledOnce();
    expect(agent.managed!.plugins).toEqual(next.setup.plugins);
    expect(agent).toMatchObject({ access: 'ask', sandbox: 'read-only', approvalPolicy: 'untrusted' });
  });

  it('preflights every template consumer budget before changing any selected setup', async () => {
    const template = await user(() => service.saveTemplate({ name: 'Budget team', description: '', setup: { blocks: [], skills: [], mcps: [], plugins: [] }, settings: {} }));
    const one = addAgent('one', BUILTIN_PROVIDER_IDS[0], template.id); one.managed!.plugins = [];
    const two = addAgent('two', ANTIGRAVITY_PROVIDER_ID, template.id); two.managed!.plugins = [];
    const huge = await user(() => catalog.createAsset({ kind: 'block', name: 'Unicode guard', payload: { content: 'é'.repeat(12000) + 'x' } }));
    two.managed!.blocks = [huge.id];
    const next = { setup: { ...template.setup, plugins: [{ id: pluginId, enabled: true, excludedConstituents: [] }] }, settings: {} };
    await expect(user(() => service.pushTemplate(template.id, next, agents.map(agent => ({ projectPath: root, agentId: agent.id }))))).rejects.toMatchObject({ code: 'invalid' });
    expect(one.managed!.plugins).toEqual([]); expect(two.managed!.plugins).toEqual([]);
  });

  it('requires lifecycle evidence for direct legacy plugin update and deletion', async () => {
    await expect(user(() => catalog.saveRevision({ assetId: pluginId, expectedRevision: 1, payload: original }))).rejects.toMatchObject({ code: 'invalid_payload' });
    await expect(user(() => catalog.deleteAsset({ assetId: pluginId, expectedRevision: 1 }))).rejects.toMatchObject({ code: 'invalid_payload' });
  });

  it.each(['manifest', 'support-file', 'new-member'] as const)('refuses a reimport source %s mutation inside beforeCommit', async mutation => {
    addAgent('consumer');
    const bundleRoot = path.join(root, 'source'); fs.mkdirSync(bundleRoot);
    const manifestPath = path.join(bundleRoot, 'plugin.json');
    const manifest = { schemaVersion: 1, id: 'fixture', name: 'Fixture', description: '', constituents: [
      { key: 'style', kind: 'rule', payload: { content: 'Reimported style', sourceLocation: 'plugin.json', activation: 'always', originalTrigger: null } },
    ] };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    fs.writeFileSync(path.join(bundleRoot, 'support.txt'), 'Original support bytes');
    const source = { root: bundleRoot, sourceKey: 'fixture', scope: { kind: 'app' as const }, bundleRoot: true };
    const { discoverPluginCandidates } = await import('./plugin-import');
    const candidate = (await discoverPluginCandidates(source))[0];
    const readSnapshot = () => readPluginCandidate(source, candidate.id);
    const preview = await service.previewPluginImpact(pluginId, { operation: 'reimport', readSnapshot }, 'alice');
    expect(preview.confirmationToken).toBeDefined();
    const before = structuredClone(agents[0]);
    const beforeCommit = vi.fn(async () => {
      if (mutation === 'manifest') fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, description: 'Changed during authorization' }));
      else fs.writeFileSync(path.join(bundleRoot, mutation === 'support-file' ? 'support.txt' : 'new.txt'), 'Changed during authorization');
    });
    await expect(user(() => service.commitPluginImpact(pluginId, preview.confirmationToken!, preview.targetPlanDigest, 'alice', beforeCommit))).rejects.toMatchObject({ code: 'stale' });
    expect(beforeCommit).toHaveBeenCalledOnce();
    expect((await catalog.read()).assets[pluginId].headRevision).toBe(1);
    expect(await catalog.readRevision(pluginId, 1)).toEqual(original);
    expect(agents[0]).toEqual(before); expect(changed).not.toHaveBeenCalled();
  });

  it('reimports a referenced shared plugin and refuses changed source evidence', async () => {
    addAgent('consumer');
    const bundleRoot = path.join(root, 'source'); fs.mkdirSync(bundleRoot);
    const manifest = { schemaVersion: 1, id: 'fixture', name: 'Fixture', description: '', constituents: [
      { key: 'style', kind: 'rule', payload: { content: 'Reimported style', sourceLocation: 'plugin.json', activation: 'always', originalTrigger: null } },
    ] };
    fs.writeFileSync(path.join(bundleRoot, 'plugin.json'), JSON.stringify(manifest));
    // A registered picker source confines the complete bundle before the lifecycle sees it.
    const source = { root: bundleRoot, sourceKey: 'fixture', scope: { kind: 'app' as const }, bundleRoot: true };
    const { discoverPluginCandidates } = await import('./plugin-import');
    const candidate = (await discoverPluginCandidates(source))[0];
    const readSnapshot = () => readPluginCandidate(source, candidate.id);
    const first = await service.previewPluginImpact(pluginId, { operation: 'reimport', readSnapshot }, 'alice');
    fs.writeFileSync(path.join(bundleRoot, 'plugin.json'), JSON.stringify({ ...manifest, description: 'source changed' }));
    await expect(commit(first)).rejects.toThrow();
    const current = await service.previewPluginImpact(pluginId, { operation: 'reimport', readSnapshot }, 'alice');
    const receipt = await commit(current);
    expect(receipt.revision).toBe(2);
    const identical = await service.previewPluginImpact(pluginId, { operation: 'reimport', readSnapshot }, 'alice');
    const unchanged = await commit(identical);
    expect(unchanged.revision).toBe(2);
    expect(unchanged.consumers[0].status).toBe('saved');
    expect((await catalog.readRevision(pluginId, 2) as ManagedPluginPayload).constituents[0].key).toBe('style');
    expect(await catalog.readRevision(pluginId, 1)).toEqual(original);
  });
});

const moves = BUILTIN_PROVIDER_IDS.flatMap(from => BUILTIN_PROVIDER_IDS.filter(to => to !== from).map(to => ({ from, to })));
describe('canonical provider carry-over', () => {
  it.each(moves)('accounts for every constituent on $from → $to', async ({ from, to }) => {
    const loaded = await service.readPluginBundle(pluginId);
    const input: Omit<CanonicalProjectionInput, 'target'> = { standaloneBlocks: [], standaloneSkills: [], standaloneMcps: [], loadedPlugins: new Map([[pluginId, loaded]]),
      selections: [{ id: pluginId, enabled: true, excludedConstituents: [] }] };
    const before = planManagedPluginProjection({ ...input, target: { provider: from } });
    const after = planManagedPluginProjection({ ...input, target: { provider: to } });
    const diff = pluginCarryOverDiff(before.summary, after.summary);
    expect(diff.newlyBlocked).toEqual([]); expect(diff.newlyInert).toEqual([]); expect(diff.removed).toEqual([]);
    expect(diff.retained.length + diff.destinationChanged.length).toBe(before.summary.constituents.length);
    expect(diff.antigravityBudgetDelta).toEqual({ before: 9, after: 9, delta: 0 });
    expect(before.executionPlanDigest.sha256).not.toBe(after.executionPlanDigest.sha256);
  });
});

async function bundledPlugin(): Promise<void> {
  const bundle = await user(() => catalog.createPluginBundle({ name: 'Bundled search', plugin: { ...original, bundleSha256: canonicalHash('bundled') },
    source: { kind: 'managed-plugin-import', format: 'clubhouse', sourceKey: 'fixture' },
    children: [{ key: 'mcp:search', kind: 'mcp', name: 'Search MCP', payload: { serverKey: 'bundled-search', transport: 'stdio', command: 'node', args: ['private-server.js'], envVars: ['PRIVATE_TOKEN'] } }],
    existingConstituents: original.constituents }));
  pluginId = bundle.id;
  original = await catalog.readRevision(pluginId, 1) as ManagedPluginPayload;
}
const listGovernance = (agentId: string, caller = 'renderer:1') => service.listPluginMcpGovernance(root, agentId, caller);
const proposeGovernance = (agentId: string) => user(() => service.proposePluginMcp(root, agentId, pluginId, 'mcp:search', 'renderer:1'));

describe('bundled MCP governance across managed lifecycle boundaries', () => {
  it('keeps inert definitions unapproved on import and refuses enable without explicit exclusion', async () => {
    await bundledPlugin();
    const agent = addAgent('consumer'); agent.managed!.plugins![0].enabled = false;
    expect((await listGovernance(agent.id))[0]).toMatchObject({ state: 'unapproved', recordId: null, route: 'installation_route_disabled' });
    await expect(user(() => service.saveSetup(root, agent.id, { ...agent.managed!, plugins: [{ id: pluginId, enabled: true, excludedConstituents: [] }] }))).rejects.toMatchObject({ code: 'not_permitted' });
    await user(() => service.saveSetup(root, agent.id, { ...agent.managed!, plugins: [{ id: pluginId, enabled: true, excludedConstituents: ['mcp:search'] }] }));
    expect((await listGovernance(agent.id))[0]).toMatchObject({ state: 'unapproved', excluded: true, admission: 'blocked' });
    const resolved = await resolveManagedSetup(service, agents[0].managed!, agents[0], { projectPath: root });
    expect(resolved.mcps.map(part => part.id)).toEqual([CLUBHOUSE_MCP_PART_ID]);
    expect(JSON.stringify(resolved)).not.toContain('private-server.js');
    expect((await service.liveEntries())[original.constituents.find(child => child.kind === 'mcp')!.assetId]).toBeUndefined();
    expect(JSON.stringify(await state.read())).not.toContain('recordId');
  });

  it('requires a host human surface even with existing grants, Allow settings or a copied review token', async () => {
    await bundledPlugin();
    const agent = addAgent('consumer'); agent.access = 'full_access'; agent.managed!.plugins![0].excludedConstituents = ['mcp:search'];
    await expect(withSettingsSurface('dispatcher', 'Dispatcher', () => service.proposePluginMcp(root, agent.id, pluginId, 'mcp:search', 'renderer:1'))).rejects.toThrow('host human window');
    const proposal = await proposeGovernance(agent.id);
    const reviewed = await user(() => service.reviewPluginMcp(root, agent.id, pluginId, 'mcp:search', proposal.recordId!, proposal.digest, 'renderer:1'));
    expect(reviewed).toMatchObject({ review: 'route_unavailable', verification: 'unavailable', admission: 'blocked', consent: 'needs_you' });
    expect((await listGovernance(agent.id, 'renderer:2'))[0].recordId).toBeNull();
    await expect(user(() => service.reviewPluginMcp(root, agent.id, pluginId, 'mcp:search', proposal.recordId!, proposal.digest, 'renderer:2'))).rejects.toThrow('Propose again');
    expect((await resolveManagedSetup(service, agent.managed!, agent, { projectPath: root })).mcps.map(part => part.id)).toEqual([CLUBHOUSE_MCP_PART_ID]);
    const serialized = JSON.stringify([proposal, reviewed]);
    expect(serialized).not.toContain('private-server.js'); expect(serialized).not.toContain('PRIVATE_TOKEN'); expect(serialized).not.toContain(root);
  });

  it('copies definitions through Keep mine and templates without copying host records', async () => {
    await bundledPlugin();
    const agent = addAgent('mine'); agent.managed!.plugins![0].excludedConstituents = ['mcp:search'];
    const proposal = await proposeGovernance(agent.id);
    const template = await user(() => service.templateFromAgent(root, agent.id, 'Template copy'));
    const created = addAgent('new-owner'); created.managed = (await service.setupFromTemplate(template.id)).setup;
    expect((await listGovernance(created.id))[0]).toMatchObject({ state: 'unapproved', recordId: null });
    expect(JSON.stringify(template)).not.toContain(proposal.recordId!);
    expect(JSON.stringify(await state.read())).not.toContain(proposal.digest);
    const fork = await user(() => service.forkPlugin(pluginId, { kind: 'agent', projectPath: root, agentId: agent.id }, 'Keep mine MCP', 'human'));
    expect(fork.status).toBe('complete');
    expect((await listGovernance(agent.id))[0]).toMatchObject({ pluginId: fork.forkId, state: 'unapproved', recordId: null, admission: 'blocked' });
    expect((await listGovernance(created.id))[0].recordId).toBeNull();
  });

  it('retires reviews on provider moves, disabling and removal without ordinary delivery fallback', async () => {
    await bundledPlugin();
    const agent = addAgent('moving'); agent.managed!.plugins![0].excludedConstituents = ['mcp:search'];
    const proposal = await proposeGovernance(agent.id);
    agent.orchestrator = BUILTIN_PROVIDER_IDS[1];
    expect((await listGovernance(agent.id))[0]).toMatchObject({ state: 'retired', admission: 'blocked' });
    await expect(user(() => service.reviewPluginMcp(root, agent.id, pluginId, 'mcp:search', proposal.recordId!, proposal.digest, 'renderer:1'))).rejects.toThrow('Propose again');
    await proposeGovernance(agent.id);
    await user(() => service.saveSetup(root, agent.id, { ...agent.managed!, plugins: [{ id: pluginId, enabled: false, excludedConstituents: ['mcp:search'] }] }));
    expect((await listGovernance(agent.id))[0]).toMatchObject({ state: 'retired', enabled: false });
    const impact = await service.previewPluginImpact(pluginId, { operation: 'remove' }, 'human');
    expect(impact.blocked).toBe(false);
    await user(() => service.commitPluginImpact(pluginId, impact.confirmationToken!, impact.targetPlanDigest, 'human'));
    expect(await listGovernance(agent.id)).toEqual([]);
    expect((await resolveManagedSetup(service, agents[0].managed!, agents[0], { projectPath: root })).mcps.map(part => part.id)).toEqual([CLUBHOUSE_MCP_PART_ID]);
  });

  it('template pushes preserve inert exclusions and issue no inherited proposals', async () => {
    await bundledPlugin();
    const template = await user(() => service.saveTemplate({ name: 'Bundled template', description: '', setup: { blocks: [], skills: [], mcps: [], plugins: [{ id: pluginId, enabled: false, excludedConstituents: ['mcp:search'] }] }, settings: {} }));
    const agent = addAgent('pushed', BUILTIN_PROVIDER_IDS[0], template.id);
    agent.managed!.plugins = template.setup.plugins;
    const next = { setup: { ...template.setup, plugins: [{ id: pluginId, enabled: true, excludedConstituents: ['mcp:search'] }] }, settings: template.settings };
    await user(() => service.pushTemplate(template.id, next, [{ projectPath: root, agentId: agent.id }]));
    expect((await listGovernance(agent.id))[0]).toMatchObject({ state: 'unapproved', recordId: null, admission: 'blocked' });
    expect((await resolveManagedSetup(service, agents[0].managed!, agents[0], { projectPath: root })).mcps.map(part => part.id)).toEqual([CLUBHOUSE_MCP_PART_ID]);
    const blocked = { ...next, setup: { ...next.setup, plugins: [{ id: pluginId, enabled: true, excludedConstituents: [] }] } };
    await expect(user(() => service.pushTemplate(template.id, blocked, [{ projectPath: root, agentId: agent.id }]))).rejects.toMatchObject({ code: 'not_permitted' });
  });

  it('requires a new digest-pinned review after publishing a shared immutable revision', async () => {
    await bundledPlugin();
    const agent = addAgent('revision-owner'); agent.managed!.plugins![0].excludedConstituents = ['mcp:search'];
    const proposal = await proposeGovernance(agent.id);
    const preview = await service.previewPluginImpact(pluginId, { operation: 'update', payload: { ...original, description: 'Revised description' } }, 'human');
    expect(preview.blocked).toBe(false);
    await user(() => service.commitPluginImpact(pluginId, preview.confirmationToken!, preview.targetPlanDigest, 'human'));
    const status = (await listGovernance(agent.id))[0];
    expect(status).toMatchObject({ state: 'review_required', review: 'stale', admission: 'blocked' });
    expect(status.digest).not.toBe(proposal.digest);
    expect(status.proposalDigest).toBe(proposal.digest);
    await expect(user(() => service.reviewPluginMcp(root, agent.id, pluginId, 'mcp:search', proposal.recordId!, proposal.digest, 'renderer:1'))).rejects.toThrow('Propose again');
  });

  it('retires prior reviews on a new native session and does not transfer them to another owner', async () => {
    await bundledPlugin();
    const agent = addAgent('session-owner'); agent.managed!.plugins![0].excludedConstituents = ['mcp:search'];
    const proposal = await proposeGovernance(agent.id);
    agent.lastSessionId = 'new-native-session';
    expect((await listGovernance(agent.id))[0]).toMatchObject({ state: 'retired', admission: 'blocked' });
    const other = addAgent('another-owner'); other.managed!.plugins![0].excludedConstituents = ['mcp:search'];
    expect((await listGovernance(other.id))[0].recordId).toBeNull();
    await expect(user(() => service.reviewPluginMcp(root, other.id, pluginId, 'mcp:search', proposal.recordId!, proposal.digest, 'renderer:1'))).rejects.toThrow('Propose again');
  });

  it('fails closed on unreadable ownership or revoked grants without leaking native evidence', async () => {
    await bundledPlugin();
    const agent = addAgent('consumer'); agent.managed!.plugins![0].excludedConstituents = ['mcp:search'];
    const proposal = await proposeGovernance(agent.id);
    generation++;
    expect((await listGovernance(agent.id))[0]).toMatchObject({ state: 'review_required', review: 'stale' });
    await expect(user(() => service.reviewPluginMcp(root, agent.id, pluginId, 'mcp:search', proposal.recordId!, proposal.digest, 'renderer:1'))).rejects.toThrow('Propose again');
    readable = false;
    await expect(listGovernance(agent.id)).rejects.toThrow('Bundled MCP governance evidence is unavailable.');
  });
});


describe('bundled MCP effective runtime and native flag evidence', () => {
  beforeEach(() => {
    vi.spyOn(app, 'getPath').mockReturnValue(root);
    resetAllSettingsStoresForTests();
    nativeGovernanceFence = true;
    fs.writeFileSync(path.join(root, 'experimental-settings.json'), JSON.stringify({ chat: true }));
    fs.writeFileSync(path.join(root, 'experimental-settings.json.bak'), JSON.stringify({ chat: true }));
    fs.writeFileSync(path.join(root, 'chat-runtime-settings.json'), '{}');
  });
  afterEach(() => { vi.restoreAllMocks(); resetAllSettingsStoresForTests(); });

  it('pins the inherited production chat default, its driver and resolved authorization evidence', async () => {
    await bundledPlugin();
    const agent = addAgent('default-runtime', 'claude-code'); agent.managed!.plugins![0].excludedConstituents = ['mcp:search'];
    expect(agent.runtimeMode).toBeUndefined();
    expect(resolveManagedRuntimePreference(agent.orchestrator!, agent.runtimeMode)).toEqual({ mode: 'chat' });
    const statusRead = vi.spyOn(PluginMcpGovernance.prototype, 'status');
    const proposal = await proposeGovernance(agent.id);
    expect(statusRead).toHaveBeenLastCalledWith(expect.objectContaining({
      runtime: 'chat', driver: null, authorizationDigest: canonicalHash({ agent, runtime: { mode: 'chat' } }),
    }));
    expect(proposal).toMatchObject({ route: 'installation_route_disabled', admission: 'blocked', verification: 'unavailable' });
  });

  it.each([
    { chat: true, saved: 'terminal', runtimeMode: undefined, runtime: 'terminal' },
    { chat: true, saved: 'terminal', runtimeMode: 'chat', runtime: 'chat' },
    { chat: false, saved: 'chat', runtimeMode: 'chat', runtime: 'terminal' },
  ] as const)('previews agents for $runtime with Chat $chat, the CLI at $saved and the agent at $runtimeMode', async ({ chat, saved, runtimeMode, runtime }) => {
    nativeGovernanceFence = false;
    fs.writeFileSync(path.join(root, 'experimental-settings.json'), JSON.stringify({ chat }));
    fs.writeFileSync(path.join(root, 'chat-runtime-settings.json'), JSON.stringify({ 'claude-code': { mode: saved } }));
    resetAllSettingsStoresForTests();
    addAgent('previewed', 'claude-code').runtimeMode = runtimeMode;
    const [consumer] = (await previewUpdate()).consumers;
    expect(consumer.before[0].target).toMatchObject({ provider: 'claude-code', runtime });
    expect(consumer.after[0].target).toMatchObject({ provider: 'claude-code', runtime });
  });

  it('invalidates the native witness and changes the pinned digest when the global chat flag is toggled', async () => {
    await bundledPlugin();
    const agent = addAgent('flag-runtime', 'claude-code'); agent.managed!.plugins![0].excludedConstituents = ['mcp:search'];
    const proposal = await proposeGovernance(agent.id);
    const current = await pluginConsumerFence(async () => ({ readable: true, projects: [{ path: root }] }));
    fs.writeFileSync(path.join(root, 'experimental-settings.json'), JSON.stringify({ chat: false }));
    expect(current).toThrow('Shared plugin evidence changed.');
    resetAllSettingsStoresForTests();
    expect(resolveManagedRuntimePreference(agent.orchestrator!, agent.runtimeMode)).toEqual({ mode: 'terminal' });
    const statusRead = vi.spyOn(PluginMcpGovernance.prototype, 'status');
    const status = (await listGovernance(agent.id))[0];
    expect(statusRead).toHaveBeenLastCalledWith(expect.objectContaining({
      runtime: 'terminal', driver: null, authorizationDigest: canonicalHash({ agent, runtime: { mode: 'terminal' } }),
    }));
    expect(status.digest).not.toBe(proposal.digest);
    expect(status).toMatchObject({ state: 'retired', route: 'installation_route_disabled', admission: 'blocked' });
    await expect(user(() => service.reviewPluginMcp(root, agent.id, pluginId, 'mcp:search', proposal.recordId!, proposal.digest, 'renderer:1'))).rejects.toThrow('Propose again');
  });

  it('invalidates a pending review when the experimental backup changes even with unchanged effective mode', async () => {
    await bundledPlugin();
    const agent = addAgent('backup-runtime', 'claude-code'); agent.managed!.plugins![0].excludedConstituents = ['mcp:search'];
    const proposal = await proposeGovernance(agent.id);
    const current = await pluginConsumerFence(async () => ({ readable: true, projects: [{ path: root }] }));
    fs.writeFileSync(path.join(root, 'experimental-settings.json.bak'), JSON.stringify({ chat: false }));
    expect(current).toThrow('Shared plugin evidence changed.');
    const status = (await listGovernance(agent.id))[0];
    expect(status.digest).toBe(proposal.digest);
    expect(status).toMatchObject({ state: 'review_required', review: 'stale', admission: 'blocked' });
    await expect(user(() => service.reviewPluginMcp(root, agent.id, pluginId, 'mcp:search', proposal.recordId!, proposal.digest, 'renderer:1'))).rejects.toThrow('Propose again');
  });

  it('retires the prior digest when the inherited chat driver changes without any agent mutation', async () => {
    await bundledPlugin();
    const agent = addAgent('driver-runtime', 'claude-code'); agent.managed!.plugins![0].excludedConstituents = ['mcp:search'];
    const runtimeFile = path.join(root, 'chat-runtime-settings.json');
    fs.writeFileSync(runtimeFile, JSON.stringify({ [agent.orchestrator!]: { mode: 'chat', driver: 'claude_agent_sdk' } }));
    resetAllSettingsStoresForTests();
    const statusRead = vi.spyOn(PluginMcpGovernance.prototype, 'status');
    const before = structuredClone(agent), proposal = await proposeGovernance(agent.id);
    expect(statusRead).toHaveBeenLastCalledWith(expect.objectContaining({
      runtime: 'chat', driver: 'claude_agent_sdk', authorizationDigest: canonicalHash({ agent, runtime: { mode: 'chat', driver: 'claude_agent_sdk' } }),
    }));
    const current = await pluginConsumerFence(async () => ({ readable: true, projects: [{ path: root }] }));
    fs.writeFileSync(runtimeFile, JSON.stringify({ [agent.orchestrator!]: { mode: 'chat', driver: 'claude_stream_json' } }));
    expect(current).toThrow('Shared plugin evidence changed.');
    resetAllSettingsStoresForTests();
    const status = (await listGovernance(agent.id))[0];
    expect(agent).toEqual(before);
    expect(statusRead).toHaveBeenLastCalledWith(expect.objectContaining({
      runtime: 'chat', driver: 'claude_stream_json', authorizationDigest: canonicalHash({ agent, runtime: { mode: 'chat', driver: 'claude_stream_json' } }),
    }));
    expect(status.digest).not.toBe(proposal.digest);
    expect(status).toMatchObject({ state: 'retired', admission: 'blocked', verification: 'unavailable' });
    await expect(user(() => service.reviewPluginMcp(root, agent.id, pluginId, 'mcp:search', proposal.recordId!, proposal.digest, 'renderer:1'))).rejects.toThrow('Propose again');
  });
});
