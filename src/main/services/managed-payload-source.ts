/** Native Builder operations on the fixed host files of a skill or an MCP part. No installation, provider or process actions. */
import * as path from 'node:path';
import { validateStoredExecutionPolicy } from '../../shared/execution-policy';
import type { DurableAgentConfig } from '../../shared/types';
import type { CatalogEntry } from '../../shared/asset-catalog-types';
import { normalizedManagedSetup, type ManagedSetupSelection } from '../../shared/remote-managed-setup';
import type { ManagedPartTarget, ManagedPartAction, ManagedPartResult } from '../../shared/remote-managed-parts';
import { createManagedSetupTarget, setupSelection } from './managed-setup-target';
import { managedAgents } from './managed-agents';
import { builtinPart, type ManagedPartWritePrecondition } from './managed-agents/service';
import { managedStateDir } from './managed-agents/state-store';
import { assetCatalogDir } from './asset-catalog/store';
import { canonicalHash } from './asset-catalog/canonical-hash';
import { actionMismatch, agentsCurrent, agentsFile, checkedHead, checkedLibrary, checkPartName, jsonHash as hash, notApplied, partUse, setupRefusal, type AgentsReceipt, type Fail } from './managed-library-source';
import { MCP_PAYLOADS, SKILL_PAYLOADS, type ManagedPayloadKind, type PayloadDraft, type PayloadSummary } from './managed-payload-kind';
import { readManagedPayloadPrimary } from './managed-payload-primary';
import { readTemplatePrimary } from './managed-template-files';
import type { SettingsCommitPrecondition } from './settings-store';
import * as config from './agent-config';
import { HostOperationError } from './annex-host-operations';
import { isRecord } from '../../shared/records';
const defaults = { target: createManagedSetupTarget(), catalogDir: assetCatalogDir, stateDir: managedStateDir,
  consumers: (id: string) => managedAgents().consumers(id), service: managedAgents,
  cached: (...args: Parameters<typeof config.peekCachedDurableConfigs>) => config.peekCachedDurableConfigs(...args),
  flush: (...args: Parameters<typeof config.flushAgentConfig>) => config.flushAgentConfig(...args),
  retire: (...args: Parameters<typeof config.retireUnpersistedAgentConfig>) => config.retireUnpersistedAgentConfig(...args) };
export type ManagedPayloadSourceDeps = typeof defaults;
function targetFence(fail: Fail, current: () => void) {
  return () => { try { current(); } catch (error) { /* telemetry-exempt: setupRefusal maps a managed-setup refusal to a bounded fail code and rethrows anything else */ return setupRefusal(fail, error); } };
}
/** Separate closure: a delayed private response retains witnesses, never the complete payload. */
function publicationWitness(fail: Fail, target: () => void, catalog: () => void, metadata: () => void, revision: (() => void) | undefined, primary: () => void,
  cached: ManagedPayloadSourceDeps['cached'], root: string, expected: string, sameEntry?: () => boolean) {
  return () => {
    target(); catalog(); metadata(); revision?.(); primary();
    const latest = cached(root);
    if (latest.state === 'too_large' || sameEntry && !sameEntry() || latest.state === 'loaded' && hash(latest.agents) !== expected || sameEntry && latest.state !== 'loaded') return fail('stale');
  };
}
export function createManagedPayloadSource<Draft extends PayloadDraft>(kind: ManagedPayloadKind<Draft, PayloadSummary>, overrides: Partial<ManagedPayloadSourceDeps> = {}) {
  type Part = Draft & { id: string; revision: number; builtin: boolean; forkedFrom?: string };
  const fail: Fail = reason => { throw new HostOperationError(`${kind.prefix}_${reason}`); };
  /** The setup with the parts of this kind changed. */
  const withParts = (setup: ManagedSetupSelection, change: (ids: string[]) => string[]): ManagedSetupSelection => ({ ...setup, [kind.setup]: change(setup[kind.setup]) });
  const deps = { ...defaults, ...overrides };
  return async (target: ManagedPartTarget, current: () => void) => {
    current();
    const selected = await deps.target({ projectId: target.projectId, agentId: target.agentId }, current).catch(error => setupRefusal(fail, error));
    try {
      const selectedTargetCurrent = targetFence(fail, selected.targetPublicationCurrent), projectCurrent = targetFence(fail, selected.projectCurrent);
      const catalogFile = path.join(deps.catalogDir(), 'catalog.json'), stateFile = path.join(deps.stateDir(), 'state.json');
      let catalog = readTemplatePrimary(catalogFile), metadata = readTemplatePrimary(stateFile, true);
      const library = checkedLibrary(fail, catalog.value, metadata.value);
      let part: Part | null = null, content: ReturnType<typeof readManagedPayloadPrimary<{ assetId: string; revision: number; payload: unknown }>> | undefined;
      if (target.partId) {
        const head = checkedHead(fail, library.assets, target.partId, kind.kind);
        content = readManagedPayloadPrimary(kind, path.join(deps.catalogDir(), 'revisions', target.partId, `${head.revision}.json`), head.builtin);
        if (content.value.assetId !== target.partId || content.value.revision !== head.revision || canonicalHash(content.value.payload) !== head.contentHash) return fail('unavailable');
        const meta = library.parts[target.partId] ?? {}; if (!isRecord(meta)) return fail('unavailable');
        const origin = typeof meta.forkedFrom === 'string' ? library.assets[meta.forkedFrom] : undefined;
        part = { id: target.partId, name: head.name, revision: head.revision, builtin: head.builtin,
          description: head.builtin ? builtinPart(target.partId)?.description ?? '' : (meta.description ?? '') as string, content: kind.visible(content.value.payload),
          ...(typeof meta.forkedFrom === 'string' && isRecord(origin) && !origin.deletedAt && origin.kind === kind.kind && { forkedFrom: meta.forkedFrom }) } as unknown as Part;
        // Validate metadata and literal payload before publishing any chunk.
        kind.parseDraft(kind.encodeDraft({ name: part.name, description: part.description, content: part.content } as Draft), { builtin: head.builtin, preserve: true });
      }
      const { consumers, templates } = await partUse(target.partId, kind.setup, library.templates, deps.consumers);
      const primary = readTemplatePrimary(agentsFile(selected.projectPath));
      if (!Array.isArray(primary.value)) return fail('unavailable');
      const cache = deps.cached(selected.projectPath); if (cache.state === 'too_large') return fail('unavailable');
      const agents: AgentsReceipt = { file: primary, expected: structuredClone(cache.state === 'loaded' ? cache.agents : primary.value) as DurableAgentConfig[],
        sameEntry: cache.state === 'loaded' ? cache.sameEntry : undefined, accepted: false };
      let healthy = true;
      // Selecting a part rewrites agents.json. Do not let a warm snapshot hide
      // corrupt saved policy axes or silently repair them through that unrelated write.
      const selectionPolicies = () => {
        const rows = Array.isArray(agents.file.value) ? agents.file.value.filter(a => isRecord(a) && a.id === target.agentId && a.createdAt === selected.agent.createdAt) : [];
        const resulting = agents.expected.find(a => a.id === target.agentId && a.createdAt === selected.agent.createdAt);
        if (rows.length !== 1 || !isRecord(rows[0]) || !resulting) return fail('unavailable');
        try { validateStoredExecutionPolicy(rows[0]); validateStoredExecutionPolicy(resulting); }
        catch { /* telemetry-exempt: refuse unreadable policy evidence without echoing saved content. */ return fail('unavailable'); }
      };
      const targetCurrent = () => {
        if (!agents.accepted) selectedTargetCurrent();
        agentsCurrent(fail, agents, selected.projectPath, deps.cached);
      };
      const publicationCurrent = publicationWitness(fail, selectedTargetCurrent, catalog.current, metadata.current, content?.current, agents.file.current, deps.cached, selected.projectPath, hash(agents.expected), agents.sameEntry);
      const effectCurrent = () => { if (!healthy) return fail('stale'); targetCurrent(); catalog.current(); metadata.current(); content?.current(); };
      publicationCurrent(); current();
      const revision = hash([selected.revision, catalog.signature, metadata.signature, content?.signature, agents.file.signature, agents.expected]);
      return { revision, part, consumers, templates, selected: !!target.partId && selected.setup[kind.setup].includes(target.partId), publicationCurrent, close: selected.close,
        validate(action: ManagedPartAction, draft?: Draft): Draft {
          if (action !== 'update') selectionPolicies();
          if (action === 'fork' && part && kind.mayFork?.(part.id) === false || actionMismatch(action, part)) return fail('invalid');
          if (action === 'create' || action === 'update') {
            if (!draft) return fail('invalid');
            if (action === 'create' || draft.name !== part?.name) checkPartName(fail, library.assets, kind.kind, draft.name, target.partId);
            return draft;
          }
          return { name: part!.name, description: part!.description, content: part!.content } as Draft;
        },
        async apply(action: ManagedPartAction, draft: Draft | undefined, fence: () => void) {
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
                const previous = catalog.value; if (!isRecord(previous) || !isRecord(previous.assets)) return fail('stale');
                catalog.namespaceCurrent(); const next = readTemplatePrimary(catalogFile);
                if (hash(next.value) !== hash({ ...previous, assets: { ...previous.assets, [entry.id]: entry } })) return fail('stale'); catalog = next;
                if (action === 'create') expectedSetup = normalizedManagedSetup(withParts(selected.setup, ids => [...ids, entry.id]));
                if (action === 'fork') expectedSetup = withParts(selected.setup, ids => ids.map(id => id === target.partId ? entry.id : id));
              } catch { /* telemetry-exempt: committed native stages are acknowledged without adopting unrelated changes. */ healthy = false; }
            } },
            metadata: { prepare: async () => check(), check, atomicCommitted: receiveState },
            setup: { persistence, prepare: async () => check(), check: agent => { check(); const before = agents.expected.find(a => a.id === target.agentId); if (!before || hash(agent) !== hash(before)) return fail('stale'); setupChecked = true; },
              accepted: snapshot => {
                if (!setupChecked || snapshot.id !== target.agentId || snapshot.createdAt !== selected.agent.createdAt || !snapshot.managed || hash(setupSelection(snapshot.managed)) !== hash(expectedSetup)) { healthy = false; return; }
                agents.accepted = true; agents.expected = agents.expected.map(a => a.id === target.agentId ? structuredClone(snapshot) : a);
              } },
          };
          if (action === 'back_to_shared') expectedSetup = withParts(selected.setup, ids => ids.map(id => id === target.partId ? part!.forkedFrom! : id));
          try {
            check();
            if (action === 'create') {
              const created = await svc.createPart({ name: draft!.name, description: draft!.description, content: kind.toContent(draft!.content) }, undefined, guard);
              partId = created.id; check(); await svc.saveSetup(selected.projectPath, target.agentId, expectedSetup, { precondition: guard.setup });
            } else if (action === 'update') await svc.updatePart({ id: part!.id, expectedRevision: part!.revision, expectedName: part!.name, expectedDescription: part!.description, name: draft!.name, description: draft!.description, content: kind.toContent(draft!.content) }, guard);
            else if (action === 'fork') await svc.forkPart({ id: part!.id, agent: { projectPath: selected.projectPath, agentId: target.agentId } }, guard);
            else await svc.backToShared({ projectPath: selected.projectPath, agentId: target.agentId, id: part!.id }, guard);
            check();
            if (action !== 'update') { if (!agents.accepted) return fail('selection_unconfirmed'); await deps.flush(selected.projectPath); check(); }
            return { applied: true as const, result: { ...result(true), selection: action === 'update' ? 'not_requested' as const : 'observed' as const } };
          } catch (error) { /* telemetry-exempt: notApplied rethrows host errors and maps the rest to bounded codes; a partial write is returned as _partial_or_unknown */
            deps.retire(persistence);
            if (!touched && !accepted && !setupChecked) {
              return notApplied(fail, error);
            }
            return { applied: accepted || agents.accepted ? true as const : null, result: result(false), error: `${kind.prefix}_partial_or_unknown` };
          }
        } };
    } catch (error) { await selected.close(); throw error; }
  };
}
export const createManagedSkillSource = (overrides?: Partial<ManagedPayloadSourceDeps>) => createManagedPayloadSource(SKILL_PAYLOADS, overrides);
export const createManagedMcpSource = (overrides?: Partial<ManagedPayloadSourceDeps>) => createManagedPayloadSource(MCP_PAYLOADS, overrides);
