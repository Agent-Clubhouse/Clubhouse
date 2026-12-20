/** Native MCP Builder operations on fixed host files. No installation, provider or process actions. */
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { validateStoredExecutionPolicy } from '../../shared/execution-policy';
import { CLUBHOUSE_MCP_PART_ID } from '../../shared/managed-agents-types';
import type { DurableAgentConfig } from '../../shared/types';
import { ASSET_CATALOG_VERSION, type CatalogEntry } from '../../shared/asset-catalog-types';
import { normalizedManagedSetup } from '../../shared/remote-managed-setup';
import type { ManagedPartTarget, ManagedPartAction, ManagedPartResult } from '../../shared/remote-managed-parts';
import { MANAGED_MCPS_PREFIX as PREFIX, type ManagedMcp, type ManagedMcpDraft } from '../../shared/remote-managed-mcps';
import { createManagedSetupTarget, setupSelection } from './managed-setup-target';
import { managedAgents } from './managed-agents';
import { builtinPart, payloadToContent, ManagedError, type ManagedPartWritePrecondition } from './managed-agents/service';
import { builtinTemplates } from './managed-agents/builtins';
import { managedStateDir } from './managed-agents/state-store';
import { assetCatalogDir } from './asset-catalog/store';
import { nameIssues } from './asset-catalog/validation';
import { canonicalHash } from './asset-catalog/canonical-hash';
import { encodeManagedMcpDraft, parseManagedMcpDraft } from './managed-mcp-payload';
import { readManagedMcpPrimary } from './managed-mcp-primary';
import { readTemplatePrimary } from './managed-template-files';
import type { SettingsCommitPrecondition } from './settings-store';
import * as config from './agent-config';
import { HostOperationError } from './annex-host-operations';
const fail = (reason: string): never => { throw new HostOperationError(`${PREFIX}_${reason}`); };
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const defaults = { target: createManagedSetupTarget(), catalogDir: assetCatalogDir, stateDir: managedStateDir,
  consumers: (id: string) => managedAgents().consumers(id), service: managedAgents,
  cached: (...args: Parameters<typeof config.peekCachedDurableConfigs>) => config.peekCachedDurableConfigs(...args),
  flush: (...args: Parameters<typeof config.flushAgentConfig>) => config.flushAgentConfig(...args),
  retire: (...args: Parameters<typeof config.retireUnpersistedAgentConfig>) => config.retireUnpersistedAgentConfig(...args) };
export type ManagedMcpSourceDeps = typeof defaults;
function targetFence(current: () => void) {
  return () => { try { current(); } catch (error) { if (error instanceof HostOperationError && error.code.startsWith('managed_setup_')) return fail(error.code.slice('managed_setup_'.length)); throw error; } };
}
/** Separate closure: a delayed private response retains witnesses, never the complete MCP payload. */
function publicationWitness(target: () => void, catalog: () => void, metadata: () => void, revision: (() => void) | undefined, primary: () => void,
  cached: ManagedMcpSourceDeps['cached'], root: string, expected: string, sameEntry?: () => boolean) {
  return () => {
    target(); catalog(); metadata(); revision?.(); primary();
    const latest = cached(root);
    if (latest.state === 'too_large' || sameEntry && !sameEntry() || latest.state === 'loaded' && hash(latest.agents) !== expected || sameEntry && latest.state !== 'loaded') return fail('stale');
  };
}
export function createManagedMcpSource(overrides: Partial<ManagedMcpSourceDeps> = {}) {
  const deps = { ...defaults, ...overrides };
  return async (target: ManagedPartTarget, current: () => void) => {
    current();
    const selected = await deps.target({ projectId: target.projectId, agentId: target.agentId }, current).catch(error => {
      if (error instanceof HostOperationError && error.code.startsWith('managed_setup_')) return fail(error.code.slice('managed_setup_'.length)); throw error;
    });
    try {
      const selectedTargetCurrent = targetFence(selected.targetPublicationCurrent), projectCurrent = targetFence(selected.projectCurrent);
      const catalogFile = path.join(deps.catalogDir(), 'catalog.json'), stateFile = path.join(deps.stateDir(), 'state.json');
      let catalog = readTemplatePrimary(catalogFile), metadata = readTemplatePrimary(stateFile, true);
      const index = catalog.value, state = metadata.value;
      if (!record(index) || (index.version !== 2 && index.version !== ASSET_CATALOG_VERSION) || !record(index.assets)
        || state !== null && (!record(state) || state.version !== 1 || state.parts !== undefined && !record(state.parts) || state.templates !== undefined && !record(state.templates))) return fail('unavailable');
      const parts = record(state) && record(state.parts) ? state.parts : {};
      let part: ManagedMcp | null = null, content: ReturnType<typeof readManagedMcpPrimary> | undefined;
      if (target.partId) {
        const entry = index.assets[target.partId];
        if (!record(entry) || entry.id !== target.partId || entry.kind !== 'mcp' || entry.deletedAt || !Number.isSafeInteger(entry.headRevision) || Number(entry.headRevision) < 1 || !record(entry.source) || !Array.isArray(entry.revisions)) return fail('target_unavailable');
        const heads = entry.revisions.filter(r => record(r) && r.revision === entry.headRevision);
        if (heads.length !== 1 || !record(heads[0])) return fail('unavailable');
        const builtin = entry.source.kind === 'builtin';
        content = readManagedMcpPrimary(path.join(deps.catalogDir(), 'revisions', target.partId, `${entry.headRevision}.json`), builtin);
        if (content.value.assetId !== target.partId || content.value.revision !== entry.headRevision || canonicalHash(content.value.payload) !== heads[0].contentHash) return fail('unavailable');
        const meta = parts[target.partId] ?? {}; if (!record(meta)) return fail('unavailable');
        const origin = typeof meta.forkedFrom === 'string' ? index.assets[meta.forkedFrom] : undefined;
        part = { id: target.partId, name: entry.name as string, revision: Number(entry.headRevision), builtin,
          description: builtin ? builtinPart(target.partId)?.description ?? '' : (meta.description ?? '') as string, content: (() => { const { kind: _kind, ...visible } = payloadToContent('mcp', content!.value.payload).content as import('../../shared/managed-agents-types').ManagedMcpContent; return visible; })(),
          ...(typeof meta.forkedFrom === 'string' && record(origin) && !origin.deletedAt && origin.kind === 'mcp' && { forkedFrom: meta.forkedFrom }) };
        // Validate metadata and literal payload before publishing any chunk.
        parseManagedMcpDraft(encodeManagedMcpDraft({ name: part.name, description: part.description, content: part.content }), { builtin, preserve: true });
      }
      const consumers = target.partId ? (await deps.consumers(target.partId)).map(c => ({ name: c.agentName, project: c.projectName, running: c.running })) : [];
      const templates = target.partId ? [...builtinTemplates(), ...Object.values(record(state) && record(state.templates) ? state.templates : {})].filter(t => record(t) && record(t.setup) && Array.isArray(t.setup.mcps) && t.setup.mcps.includes(target.partId)).map(t => (t as { name: string }).name) : [];
      const primaryFile = path.join(selected.projectPath, '.clubhouse', 'agents.json');
      let primary = readTemplatePrimary(primaryFile);
      if (!Array.isArray(primary.value)) return fail('unavailable');
      const cache = deps.cached(selected.projectPath); if (cache.state === 'too_large') return fail('unavailable');
      let expected = structuredClone(cache.state === 'loaded' ? cache.agents : primary.value) as DurableAgentConfig[];
      let sameEntry = cache.state === 'loaded' ? cache.sameEntry : undefined, setupAccepted = false, healthy = true;
      // Selecting a part rewrites agents.json. Do not let a warm snapshot hide
      // corrupt saved policy axes or silently repair them through that unrelated write.
      const selectionPolicies = () => {
        const rows = Array.isArray(primary.value) ? primary.value.filter(a => record(a) && a.id === target.agentId && a.createdAt === selected.agent.createdAt) : [];
        const resulting = expected.find(a => a.id === target.agentId && a.createdAt === selected.agent.createdAt);
        if (rows.length !== 1 || !record(rows[0]) || !resulting) return fail('unavailable');
        try { validateStoredExecutionPolicy(rows[0]); validateStoredExecutionPolicy(resulting); }
        catch { /* telemetry-exempt: refuse unreadable policy evidence without echoing saved content. */ return fail('unavailable'); }
      };
      const targetCurrent = () => {
        if (!setupAccepted) selectedTargetCurrent();
        primary.namespaceCurrent();
        try { primary.current(); } catch (error) {
          if (!setupAccepted) throw error;
          const observed = readTemplatePrimary(primaryFile); if (hash(observed.value) !== hash(expected)) throw error; primary = observed;
        }
        const latest = deps.cached(selected.projectPath);
        if (latest.state === 'too_large' || sameEntry && !sameEntry()) return fail('stale');
        if (latest.state === 'loaded') { if (hash(latest.agents) !== hash(expected)) return fail('stale'); sameEntry ??= latest.sameEntry; }
        else if (sameEntry) return fail('stale');
      };
      const publicationCurrent = publicationWitness(selectedTargetCurrent, catalog.current, metadata.current, content?.current, primary.current, deps.cached, selected.projectPath, hash(expected), sameEntry);
      const effectCurrent = () => { if (!healthy) return fail('stale'); targetCurrent(); catalog.current(); metadata.current(); content?.current(); };
      publicationCurrent(); current();
      const revision = hash([selected.revision, catalog.signature, metadata.signature, content?.signature, primary.signature, expected]);
      return { revision, part, consumers, templates, selected: !!target.partId && selected.setup.mcps.includes(target.partId), publicationCurrent, close: selected.close,
        validate(action: ManagedPartAction, draft?: ManagedMcpDraft) {
          if (action !== 'update') selectionPolicies();
          if (action === 'fork' && part?.id === CLUBHOUSE_MCP_PART_ID || action === 'create' && part || action !== 'create' && !part || action === 'update' && part?.builtin || action === 'back_to_shared' && !part?.forkedFrom) return fail('invalid');
          if (action === 'create' || action === 'update') {
            if (!draft) return fail('invalid');
            if (action === 'create' || draft.name !== part?.name) {
              if (nameIssues(draft.name).length) return fail('invalid');
              if (Object.values(index.assets as Record<string, unknown>).some(e => record(e) && e.kind === 'mcp' && !e.deletedAt && e.id !== target.partId && !(record(e.source) && e.source.kind === 'builtin' && builtinPart(e.id as string)?.retired) && typeof e.name === 'string' && e.name.toLowerCase() === draft.name.toLowerCase())) return fail('name_taken');
            }
            return draft;
          }
          return { name: part!.name, description: part!.description, content: part!.content };
        },
        async apply(action: ManagedPartAction, draft: ManagedMcpDraft | undefined, fence: () => void) {
          if (action !== 'update') selectionPolicies();
          const svc = deps.service();
          let touched = false, accepted = false, metadataSaved = false, setupChecked = false, partId = target.partId;
          let expectedSetup = selected.setup;
          const check = () => { fence(); projectCurrent(); effectCurrent(); if (action !== 'update') selectionPolicies(); };
          const result = (complete: boolean): ManagedPartResult => ({ ...(partId && { partId }), complete,
            catalog: accepted ? 'committed' : touched ? 'unknown' : 'not_changed', metadata: metadataSaved ? 'saved' : action === 'back_to_shared' ? 'not_changed' : 'unknown',
            selection: action === 'update' ? 'not_requested' : 'unknown' });
          const persistence: SettingsCommitPrecondition = { prepare: async () => check(), check };
          const receiveState = (body: string) => {
            metadataSaved = true;
            try { metadata.namespaceCurrent(); const next = readTemplatePrimary(stateFile); if (hash(next.value) !== hash(JSON.parse(body))) return fail('stale'); metadata = next; }
            catch { /* telemetry-exempt: an accepted native write is retained; a competing primary cannot be adopted. */ healthy = false; }
          };
          const guard: ManagedPartWritePrecondition = {
            catalog: { check, effect: () => { touched = true; }, committed(entry: Readonly<CatalogEntry>) {
              accepted = true; partId = entry.id;
              try {
                const previous = catalog.value; if (!record(previous) || !record(previous.assets)) return fail('stale');
                catalog.namespaceCurrent(); const next = readTemplatePrimary(catalogFile);
                if (hash(next.value) !== hash({ ...previous, assets: { ...previous.assets, [entry.id]: entry } })) return fail('stale'); catalog = next;
                if (action === 'create') expectedSetup = normalizedManagedSetup({ ...selected.setup, mcps: [...selected.setup.mcps, entry.id] });
                if (action === 'fork') expectedSetup = { ...selected.setup, mcps: selected.setup.mcps.map(id => id === target.partId ? entry.id : id) };
              } catch { /* telemetry-exempt: committed native stages are acknowledged without adopting unrelated changes. */ healthy = false; }
            } },
            metadata: { prepare: async () => check(), check, atomicCommitted: receiveState },
            setup: { persistence, prepare: async () => check(), check: agent => { check(); const before = expected.find(a => a.id === target.agentId); if (!before || hash(agent) !== hash(before)) return fail('stale'); setupChecked = true; },
              accepted: snapshot => {
                if (!setupChecked || snapshot.id !== target.agentId || snapshot.createdAt !== selected.agent.createdAt || !snapshot.managed || hash(setupSelection(snapshot.managed)) !== hash(expectedSetup)) { healthy = false; return; }
                setupAccepted = true; expected = expected.map(a => a.id === target.agentId ? structuredClone(snapshot) : a);
              } },
          };
          if (action === 'back_to_shared') expectedSetup = { ...selected.setup, mcps: selected.setup.mcps.map(id => id === target.partId ? part!.forkedFrom! : id) };
          try {
            check();
            if (action === 'create') {
              const created = await svc.createPart({ name: draft!.name, description: draft!.description, content: { kind: 'mcp', ...draft!.content } }, undefined, guard);
              partId = created.id; check(); await svc.saveSetup(selected.projectPath, target.agentId, expectedSetup, { precondition: guard.setup });
            } else if (action === 'update') await svc.updatePart({ id: part!.id, expectedRevision: part!.revision, expectedName: part!.name, expectedDescription: part!.description, name: draft!.name, description: draft!.description, content: { kind: 'mcp', ...draft!.content } }, guard);
            else if (action === 'fork') await svc.forkPart({ id: part!.id, agent: { projectPath: selected.projectPath, agentId: target.agentId } }, guard);
            else await svc.backToShared({ projectPath: selected.projectPath, agentId: target.agentId, id: part!.id }, guard);
            check();
            if (action !== 'update') { if (!setupAccepted) return fail('selection_unconfirmed'); await deps.flush(selected.projectPath); check(); }
            return { applied: true as const, result: { ...result(true), selection: action === 'update' ? 'not_requested' as const : 'observed' as const } };
          } catch (error) {
            deps.retire(persistence);
            if (!touched && !accepted && !setupChecked) {
              if (error instanceof HostOperationError) throw error;
              if (error instanceof ManagedError) return fail(error.code === 'stale' ? 'stale' : 'invalid'); return fail('not_applied');
            }
            return { applied: accepted || setupAccepted ? true as const : null, result: result(false), error: `${PREFIX}_partial_or_unknown` };
          }
        } };
    } catch (error) { await selected.close(); throw error; }
  };
}
