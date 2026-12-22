/** Shared composite lifecycle. Public plans contain metadata only; payloads and authority remain host-owned. */
import { randomUUID } from 'node:crypto';
import type { CatalogEntry, ManagedPluginPayload } from '../../../shared/asset-catalog-types';
import type {
  ManagedAgentSetup, ManagedPluginConsumerImpact, ManagedPluginForkTarget, ManagedPluginImpactPreview,
  ManagedPluginLifecycleOperation, ManagedPluginLifecycleReceipt, ManagedTemplate,
} from '../../../shared/managed-agents-types';
import { managedPluginSelections, supportedManagedSetupVersion } from '../../../shared/managed-agents-types';
import { BUILTIN_PROVIDER_IDS } from '../../../shared/providers/descriptors';
import { canonicalHash } from '../asset-catalog/canonical-hash';
import { resolveManagedRuntimePreference } from './runtime-preference';
import type { DurableAgentConfig } from '../../../shared/types';
import type { ManagedAgentsDeps } from './service';
import { ManagedError, withClubhousePart } from './service';
import type { CanonicalProjectionInput, LoadedPluginBundle, LoadedPluginChild, LoadedPluginEntry } from './projection';
import { planManagedPluginProjection } from './projection';
import { pluginCarryOverDiff } from './compatibility';
import type { PluginSnapshot } from './plugin-import';
import { safePluginMetadata, nameIssues, validatePayload, isCatalogId, isAssetId } from '../asset-catalog/validation';

interface Consumer {
  kind: 'agent' | 'template'; id: string; name: string; projectPath?: string; projectId?: string;
  agent?: DurableAgentConfig; template?: ManagedTemplate; setup: ManagedAgentSetup;
  paths: Array<'direct' | 'template'>;
}
interface Target {
  operation: ManagedPluginLifecycleOperation;
  payload?: ManagedPluginPayload;
  snapshot?: PluginSnapshot;
  children?: Array<PluginSnapshot['children'][number] & { assetId: string }>;
  revision?: number;
  unchanged?: boolean;
  readSnapshot?: () => Promise<PluginSnapshot>;
}
export interface PluginLifecycleDependencies {
  deps: ManagedAgentsDeps;
  templates(): Promise<ManagedTemplate[]>;
  readBundle(id: string, revision?: number): Promise<LoadedPluginEntry>;
  inputs(setup: ManagedAgentSetup, agent?: DurableAgentConfig): Promise<Omit<CanonicalProjectionInput, 'selections' | 'target'>>;
  render(agent: DurableAgentConfig, projectPath: string, text: string, provider: string): string;
  changed(): void;
  retirePluginMcp?(pluginId: string): void;
  retirePluginHooks?(pluginId: string): void;
  retireHookTarget?(projectPath: string, agentId: string): void;
  invalidatePluginMcp?(pluginId: string): void;
  retirePluginMcpTarget?(projectPath: string, agentId: string): void;
}

export function createPluginLifecycle(host: PluginLifecycleDependencies) {
  const { deps } = host;
  const { catalog, state } = deps;
  const tokens = new Map<string, { actor: string; digest: string; expires: number; target: Target; pluginId: string; fence: () => void }>();
  const unavailable = () => new ManagedError('failed', 'Complete plugin consumer impact could not be verified. Repair consumer evidence and preview again.');
  const setupDigest = (setup: ManagedTemplate['setup']) => canonicalHash({ ...setup, mcps: withClubhousePart(setup.mcps), plugins: managedPluginSelections(setup.plugins) });
  const stale = () => new ManagedError('stale', 'Plugin source, plan, consumer or confirmation changed. Preview again.');

  function validateConsumerSetup(value: unknown, requireVersion: boolean): void {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw unavailable();
    const setup = value as Record<string, unknown>;
    const fields = ['version', 'plugins', 'blocks', 'skills', 'mcps', 'templateId', 'helperChanges', 'updatedBy', 'updatedAt'];
    const ids = (list: unknown, identifier = isAssetId) => Array.isArray(list) && list.every(identifier) && new Set(list).size === list.length;
    const supportedVersion = requireVersion ? setup.version === 1 || setup.version === 2 : supportedManagedSetupVersion(setup.version);
    if (!supportedVersion || Object.keys(setup).some(key => !fields.includes(key))
      || !ids(setup.blocks) || !ids(setup.skills) || !ids(setup.mcps)
      || setup.templateId !== undefined && !isCatalogId(setup.templateId)
      || setup.updatedBy !== undefined && typeof setup.updatedBy !== 'string'
      || setup.updatedAt !== undefined && typeof setup.updatedAt !== 'string') throw unavailable();
    if (setup.helperChanges !== undefined) {
      if (!setup.helperChanges || typeof setup.helperChanges !== 'object' || Array.isArray(setup.helperChanges)) throw unavailable();
      const changes = setup.helperChanges as Record<string, unknown>;
      if (Object.keys(changes).some(key => !['added', 'removed'].includes(key)) || !ids(changes.added, isCatalogId) || !ids(changes.removed, isCatalogId)) throw unavailable();
    }
    managedPluginSelections(setup.plugins);
  }

  async function inventory(pluginId: string): Promise<{ consumers: Consumer[]; digest: string }> {
    if (!deps.listProjectsChecked || !deps.listAgentsChecked) throw unavailable();
    const projects = await deps.listProjectsChecked({ strict: true });
    if (!projects.readable) throw unavailable();
    const templates = await host.templates();
    // Validate the entire schema before classifying even unrelated consumers as non-users.
    for (const template of templates) validateConsumerSetup(template.setup, false);
    const references = new Set(templates.filter(t => t.setup.plugins?.some(p => p.id === pluginId)).map(t => t.id));
    const consumers: Consumer[] = templates.filter(t => references.has(t.id)).map(template => ({
      kind: 'template', id: template.id, name: template.name, template,
      setup: { version: 2, ...template.setup }, projectId: template.source?.projectId, paths: ['direct'],
    }));
    const evidence: unknown[] = [];
    for (const project of projects.projects) {
      const read = await deps.listAgentsChecked(project.path, { strict: true });
      if (!read.readable) throw unavailable();
      evidence.push({ project, agents: read.agents });
      for (const agent of read.agents) {
        if (agent.disposedAt || agent.managed === undefined) continue;
        validateConsumerSetup(agent.managed, true);
        const selections = managedPluginSelections(agent.managed.plugins);
        const direct = selections.some(p => p.id === pluginId);
        const viaTemplate = !!agent.managed.templateId && references.has(agent.managed.templateId);
        if (!direct && !viaTemplate) continue;
        consumers.push({ kind: 'agent', id: agent.id, name: agent.name, agent, setup: agent.managed,
          projectPath: project.path, projectId: (project as { id?: string }).id,
          paths: [...(direct ? ['direct' as const] : []), ...(viaTemplate ? ['template' as const] : [])] });
      }
    }
    consumers.sort((a, b) => `${a.kind}:${a.projectPath ?? ''}:${a.id}`.localeCompare(`${b.kind}:${b.projectPath ?? ''}:${b.id}`));
    return { consumers, digest: canonicalHash({ projects, templates, evidence }) };
  }

  async function source(id: string): Promise<{ entry: CatalogEntry; bundle: LoadedPluginBundle }> {
    const entry = (await catalog.read()).assets[id];
    const bundle = await host.readBundle(id);
    if (!entry || entry.deletedAt || entry.kind !== 'plugin' || 'missing' in bundle || 'corrupt' in bundle) throw unavailable();
    if (bundle.children.some(c => 'corrupt' in c)) throw unavailable();
    return { entry, bundle };
  }

  async function prepareTarget(id: string, target: Target, current: LoadedPluginBundle): Promise<LoadedPluginBundle | null> {
    if (target.operation === 'remove') return null;
    if (target.snapshot) {
      const snapshot = target.snapshot;
      if (canonicalHash(snapshot.plugin.scope) !== canonicalHash(current.payload.scope)) throw new ManagedError('invalid', 'Shared re-import must preserve plugin scope. Import an independent copy to change scope.');
      const pins = [...snapshot.existingConstituents];
      const children: LoadedPluginChild[] = [];
      const created: NonNullable<Target['children']> = [];
      for (const child of snapshot.children) {
        const sha256 = canonicalHash(child.payload);
        const old = current.payload.constituents.find(p => p.key === child.key && p.kind === child.kind && p.sha256 === sha256);
        const assetId = old?.assetId ?? `plugin-${canonicalHash([id, current.revision, child.key, sha256]).slice(0, 56)}`;
        const pin = { key: child.key, kind: child.kind, assetId, revision: old?.revision ?? 1, sha256 };
        pins.push(pin);
        children.push({ ...child, constituent: pin } as LoadedPluginChild);
        if (!old) created.push({ ...child, assetId });
      }
      for (const pin of snapshot.existingConstituents) {
        const childEntry = (await catalog.read()).assets[pin.assetId];
        if (!childEntry || childEntry.deletedAt || childEntry.kind !== pin.kind) throw unavailable();
        const payload = await catalog.readRevision(pin.assetId, pin.revision);
        if (canonicalHash(payload) !== pin.sha256) throw unavailable();
        children.push({ constituent: pin, kind: pin.kind, name: childEntry.name, payload } as LoadedPluginChild);
      }
      const payload = { ...snapshot.plugin, constituents: snapshot.constituentOrder.map(key => pins.find(p => p.key === key)!) };
      target.children = created;
      target.payload = payload;
      target.unchanged = payload.bundleSha256 === current.payload.bundleSha256
        && canonicalHash(payload.constituents) === canonicalHash(current.payload.constituents)
        && canonicalHash(payload.inventoryFiles) === canonicalHash(current.payload.inventoryFiles)
        && canonicalHash(payload.scope) === canonicalHash(current.payload.scope)
        && canonicalHash(payload.sourceIntent ?? null) === canonicalHash(current.payload.sourceIntent ?? null);
      if (target.unchanged) return current;
      return { ...current, revision: current.revision + 1, payload, children };
    }
    if (target.operation === 'rollback') {
      if (!Number.isSafeInteger(target.revision) || !target.revision || target.revision >= current.revision) throw new ManagedError('invalid', 'Rollback requires an earlier immutable revision.');
      const historical = await host.readBundle(id, target.revision);
      if ('missing' in historical || 'corrupt' in historical || historical.children.some(c => 'corrupt' in c)) throw unavailable();
      target.payload = historical.payload;
      return { ...historical, revision: current.revision + 1 };
    }
    if (!target.payload || !validatePayload('plugin', target.payload).ok) throw new ManagedError('invalid', 'A shared update requires a complete valid immutable plugin payload.');
    // All updates resolve and verify pinned children through the same reader as rollback.
    const children: LoadedPluginChild[] = [];
    for (const pin of target.payload.constituents) {
      const entry = (await catalog.read()).assets[pin.assetId];
      const payload = await catalog.readRevision(pin.assetId, pin.revision);
      if (!entry || entry.deletedAt || entry.kind !== pin.kind || canonicalHash(payload) !== pin.sha256) throw unavailable();
      children.push({ constituent: pin, kind: pin.kind, name: entry.name, payload } as LoadedPluginChild);
    }
    if (canonicalHash(target.payload.scope) !== canonicalHash(current.payload.scope)) throw new ManagedError('invalid', 'Shared updates must preserve plugin scope.');
    return { ...current, revision: current.revision + 1, payload: target.payload, children };
  }

  async function plan(pluginId: string, target: Target) {
    const fence = await deps.pluginConsumerFence?.();
    if (!fence) throw unavailable();
    if (target.readSnapshot) target.snapshot = await target.readSnapshot();
    // Retain the witness from this exact read, independently of the mutable private target.
    const sourceWitness = target.snapshot?.sourceWitness;
    if (target.snapshot && (!sourceWitness || typeof sourceWitness.check !== 'function')) throw unavailable();
    const checkEvidence = () => {
      fence();
      try { sourceWitness?.check(); }
      catch { // telemetry-exempt: private native source evidence becomes a safe stale refusal
        throw stale();
      }
    };
    const { entry, bundle } = await source(pluginId);
    const next = await prepareTarget(pluginId, target, bundle);
    const seen = await inventory(pluginId);
    const consumers: ManagedPluginConsumerImpact[] = [];
    for (const consumer of seen.consumers) {
      const inputs = await host.inputs(consumer.setup, consumer.agent);
      for (const id of [...consumer.setup.blocks, ...consumer.setup.skills, ...consumer.setup.mcps]) {
        if (![...inputs.standaloneBlocks, ...inputs.standaloneSkills, ...inputs.standaloneMcps].some(part => part.id === id)) throw unavailable();
      }
      const provider = consumer.agent
        ? await deps.resolveProvider?.(consumer.projectPath!, consumer.agent.orchestrator) ?? consumer.agent.orchestrator
        : consumer.template?.settings.orchestrator;
      const providers = provider ? [provider] : [...BUILTIN_PROVIDER_IDS];
      const before: ManagedPluginConsumerImpact['before'] = [], after: ManagedPluginConsumerImpact['after'] = [];
      for (const providerId of providers) {
        const selections = managedPluginSelections(consumer.setup.plugins);
        const common = { ...inputs, selections, target: { provider: providerId, runtime: consumer.agent ? resolveManagedRuntimePreference(providerId, consumer.agent.runtimeMode).mode : undefined }, projectId: consumer.projectId,
          estimatedBudget: !consumer.agent,
          ...(consumer.agent && { renderInstructions: (text: string) => host.render(consumer.agent!, consumer.projectPath!, text, providerId) }) };
        const previous = planManagedPluginProjection(common);
        const loadedPlugins = new Map(inputs.loadedPlugins);
        if (next) loadedPlugins.set(pluginId, next);
        else loadedPlugins.delete(pluginId);
        const proposed = planManagedPluginProjection({ ...common, loadedPlugins,
          selections: next ? selections : selections.filter(selection => selection.id !== pluginId) });
        before.push(previous.summary); after.push(proposed.summary);
      }
      consumers.push({ kind: consumer.kind, id: consumer.id, name: consumer.name, projectId: consumer.projectId,
        running: !!consumer.agent && deps.isRunning(consumer.id), paths: consumer.paths,
        consumerDigest: canonicalHash(consumer.agent ?? consumer.template), before, after,
        carryOver: before.map((summary, i) => pluginCarryOverDiff(summary, after[i])) });
    }
    checkEvidence();
    const expectedSourceDigest = canonicalHash(bundle.payload);
    const targetPlanDigest = canonicalHash({ operation: target.operation, source: expectedSourceDigest, revision: entry.headRevision,
      next: next?.payload ?? null, sourceFingerprint: target.snapshot?.fingerprint, inventory: seen.digest, consumers });
    const preview: ManagedPluginImpactPreview = { pluginId, operation: target.operation, expectedSourceDigest, targetPlanDigest, consumers,
      blocked: consumers.some(c => c.after.some(summary => summary.blocked)), unknownImpact: false };
    return { preview, entry, seen, fence: checkEvidence, target };
  }

  async function previewPluginImpact(pluginId: string, target: Target, actor: string): Promise<ManagedPluginImpactPreview> {
    if (!actor) throw new ManagedError('not_permitted', 'A host-authenticated caller identity is required.');
    const now = Date.now();
    for (const [key, value] of tokens) if (value.expires <= now) tokens.delete(key);
    if (tokens.size >= 200) throw new ManagedError('failed', 'Too many pending plugin reviews. Finish a review before previewing again.');
    try {
      const planned = await plan(pluginId, { ...target });
      if (planned.preview.blocked) return planned.preview;
      const confirmationToken = randomUUID(), expiresAt = now + 10 * 60 * 1000;
      tokens.set(confirmationToken, { actor, digest: planned.preview.targetPlanDigest, expires: expiresAt, target: planned.target, pluginId, fence: planned.fence });
      return { ...planned.preview, confirmationToken, expiresAt };
    } catch (error) { // telemetry-exempt: safe fail-closed impact status deliberately omits payloads and host paths
      if (error instanceof ManagedError && ['invalid', 'not_permitted'].includes(error.code)) throw error;
      return { pluginId, operation: target.operation, expectedSourceDigest: '', targetPlanDigest: '', consumers: [], blocked: true, unknownImpact: true };
    }
  }

  async function commitPluginImpact(pluginId: string, confirmationToken: string, targetPlanDigest: string, actor: string,
    beforeCommit?: () => Promise<void | (() => void)>): Promise<ManagedPluginLifecycleReceipt> {
    const token = tokens.get(confirmationToken);
    if (!token || token.actor !== actor || token.pluginId !== pluginId || token.expires <= Date.now() || token.digest !== targetPlanDigest) throw stale();
    tokens.delete(confirmationToken);
    token.fence();
    const planned = await plan(pluginId, token.target);
    if (planned.preview.blocked || planned.preview.targetPlanDigest !== token.digest) throw stale();
    let authorize: (() => void) | undefined;
    const check = async () => {
      const current = await plan(pluginId, token.target);
      if (current.preview.blocked || current.preview.targetPlanDigest !== token.digest || Date.now() >= token.expires) throw stale();
      const guard = await beforeCommit?.();
      authorize = typeof guard === 'function' ? guard : undefined;
      token.fence(); planned.fence(); current.fence(); authorize?.();
    };
    const publicationFence = () => { token.fence(); planned.fence(); if (Date.now() >= token.expires) throw stale(); authorize?.();
      if (token.target.operation === 'remove') { host.retirePluginMcp?.(pluginId); host.retirePluginHooks?.(pluginId); }
      else host.invalidatePluginMcp?.(pluginId);
    };
    let revision = planned.entry.headRevision;
    if (token.target.unchanged) {
      await check(); publicationFence();
    } else if (token.target.operation === 'remove') {
      await catalog.deleteAsset({ assetId: pluginId, expectedRevision: revision }, { check: publicationFence }, check);
    } else if (token.target.snapshot) {
      const payload = token.target.payload!;
      const created = token.target.children!;
      const entry = await catalog.createPluginBundle({ name: planned.entry.name, plugin: payload,
        source: { kind: 'managed-plugin-import', format: payload.provenance.format, sourceKey: payload.provenance.sourceKey,
          ...(payload.provenance.projectId && { projectId: payload.provenance.projectId }) },
        replace: { assetId: pluginId, expectedRevision: revision }, children: created,
        existingConstituents: payload.constituents.filter(pin => !created.some(child => child.key === pin.key)),
        constituentOrder: payload.constituents.map(pin => pin.key) }, check, { check: publicationFence });
      revision = entry.headRevision;
    } else {
      const entry = await catalog.saveRevision({ assetId: pluginId, expectedRevision: revision, payload: token.target.payload }, { check: publicationFence }, check);
      revision = entry.headRevision;
    }
    const receipt: ManagedPluginLifecycleReceipt = { pluginId, operation: token.target.operation, revision, catalog: 'committed', status: 'complete', consumers: [] };
    for (const consumer of planned.seen.consumers) {
      let status: ManagedPluginLifecycleReceipt['consumers'][number]['status'] = token.target.unchanged || !consumer.setup.plugins?.some(selection => selection.id === pluginId && selection.enabled) ? 'saved' : consumer.kind === 'template' ? 'saved'
        : deps.isRunning(consumer.id) ? 'setup_changed' : 'next_start';
      if (token.target.operation === 'remove') {
        try {
          if (consumer.agent) {
            const current = await deps.getAgent(consumer.projectPath!, consumer.id);
            if (!current?.managed || canonicalHash(current) !== canonicalHash(consumer.agent)) throw stale();
            await deps.setManagedSetup(consumer.projectPath!, consumer.id, { ...current.managed,
              plugins: current.managed.plugins?.filter(selection => selection.id !== pluginId) }, {
              prepare: async () => {}, check: live => { if (canonicalHash(live) !== canonicalHash(consumer.agent)) throw stale(); },
            });
          } else if (consumer.template) {
            await state.update(saved => {
              const current = saved.templates[consumer.id];
              // Built-ins cannot contain mutable imported plugin references.
              if (!current || setupDigest(current.setup) !== setupDigest(consumer.template!.setup)) throw stale();
              saved.templates[consumer.id] = { ...current, setup: { ...current.setup, plugins: current.setup.plugins?.filter(selection => selection.id !== pluginId) } };
            });
          }
        } catch { // telemetry-exempt: post-commit cleanup failures are explicit per-consumer partial receipts
          status = 'failed'; receipt.status = 'partial';
        }
      }
      receipt.consumers.push({ kind: consumer.kind, id: consumer.id, status });
    }
    host.changed();
    return receipt;
  }

  async function forkPlugin(pluginId: string, target: ManagedPluginForkTarget, name: string, actor: string): Promise<ManagedPluginLifecycleReceipt> {
    if (!actor || nameIssues(name).length || !safePluginMetadata(name)) throw new ManagedError('invalid', 'Choose a valid independent plugin name.');
    const fence = await deps.pluginConsumerFence?.();
    if (!fence) throw unavailable();
    const { bundle } = await source(pluginId);
    const consumer = target.kind === 'agent' ? await deps.getAgent(target.projectPath, target.agentId)
      : (await host.templates()).find(template => template.id === target.templateId);
    const setup = target.kind === 'agent' ? (consumer as DurableAgentConfig | null)?.managed : (consumer as ManagedTemplate | undefined)?.setup;
    if (!consumer || !setup?.plugins?.some(selection => selection.id === pluginId)) throw new ManagedError('not_found', 'This consumer does not select the shared plugin.');
    const copied = await catalog.createPluginBundle({ name, plugin: bundle.payload, children: [], existingConstituents: bundle.payload.constituents,
      source: { kind: 'managed-plugin-import', format: bundle.payload.provenance.format, sourceKey: bundle.payload.provenance.sourceKey },
      constituentOrder: bundle.payload.constituents.map(pin => pin.key) }, async () => { fence(); }, { check: fence });
    const receipt: ManagedPluginLifecycleReceipt = { pluginId, operation: 'fork', revision: copied.headRevision, catalog: 'committed', status: 'complete', forkId: copied.id, consumers: [] };
    const next = { ...setup, plugins: setup.plugins.map(selection => selection.id === pluginId ? { ...selection, id: copied.id } : selection) };
    try {
      if (target.kind === 'agent') {
        host.retirePluginMcpTarget?.(target.projectPath, target.agentId);
        host.retireHookTarget?.(target.projectPath, target.agentId);
        await deps.setManagedSetup(target.projectPath, target.agentId, next as ManagedAgentSetup, {
          prepare: async () => {}, check: current => { if (canonicalHash(current) !== canonicalHash(consumer)) throw stale(); },
        });
      } else {
        await state.update(saved => {
          const current = saved.templates[target.templateId];
          if (!current || setupDigest(current.setup) !== setupDigest(setup)) throw stale();
          saved.templates[target.templateId] = { ...current, setup: next };
        });
      }
      receipt.consumers.push({ kind: target.kind, id: target.kind === 'agent' ? target.agentId : target.templateId,
        status: target.kind === 'agent' && deps.isRunning(target.agentId) ? 'setup_changed' : 'saved' });
    } catch { // telemetry-exempt: catalog copy is preserved and identified explicitly when assignment fails
      receipt.status = 'partial';
      receipt.consumers.push({ kind: target.kind, id: target.kind === 'agent' ? target.agentId : target.templateId, status: 'failed' });
    }
    host.changed();
    return receipt;
  }
  return { previewPluginImpact, commitPluginImpact, forkPlugin, pluginConsumers: inventory };
}
