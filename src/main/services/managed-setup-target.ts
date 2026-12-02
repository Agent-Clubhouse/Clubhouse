/** Registered native managed setup writer. No controller paths, launch or policy mutations. */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { DurableAgentConfig } from '../../shared/types';
import { isDisposedAgent } from '../../shared/agent-helpers';
import { isListed } from '../../shared/managed-agents-types';
import { MANAGED_SETUP_PREFIX as PREFIX, type ManagedSetupTarget, type ManagedSetupSelection } from '../../shared/remote-managed-setup';
import * as config from './agent-config';
import * as projects from './project-store';
import { captureReadOnlyAgentTargetWitness } from './read-only-agent-target-witness';
import { assetCatalogDir } from './asset-catalog/store';
import { readSetupLibraryForDisplay } from './asset-catalog/display-metadata';
import { builtinParts } from './managed-agents/builtins';
import { managedAgents } from './managed-agents';
import { withClubhouseSetup } from './managed-agents/service';
import { HostOperationError } from './annex-host-operations';
const fail = (reason: string): never => { throw new HostOperationError(`${PREFIX}_${reason}`); };
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const eligible = (agent: Readonly<DurableAgentConfig>) => !!agent.managed && !!agent.worktreePath && !isDisposedAgent(agent);
export const setupSelection = (value: ManagedSetupSelection): ManagedSetupSelection => ({ blocks: [...value.blocks], skills: [...value.skills], mcps: [...value.mcps], ...(value.templateId && { templateId: value.templateId }) });
const defaults = {
  projects: () => projects.peekProjectsChecked({ strict: true }),
  generation: () => projects.projectRegistryMutationState(),
  primary: (root: string) => config.peekDurableConfigsChecked(root, { strict: true }),
  cached: (root: string, id: string) => config.peekCachedDurableConfig(root, id),
  witness: (...args: Parameters<typeof captureReadOnlyAgentTargetWitness>) => captureReadOnlyAgentTargetWitness(...args),
  registration: (...args: Parameters<typeof config.readDurableRegistrationLease>) => config.readDurableRegistrationLease(...args),
  namespace: async (root: string) => (await Promise.all([root, path.join(root, '.clubhouse')].map(p => fs.stat(p, { bigint: true })))).map(s => `${s.dev}:${s.ino}:${s.birthtimeNs}`).join('/'),
  library: () => readSetupLibraryForDisplay(assetCatalogDir()),
  check: (value: ManagedSetupSelection) => managedAgents().checkSetup(value),
  save: (root: string, id: string, value: ManagedSetupSelection, precondition: config.ManagedSetupCommitPrecondition) => managedAgents().saveSetup(root, id, value, { precondition }),
  subscribe: (...args: Parameters<typeof config.onAgentConfigChanged>) => config.onAgentConfigChanged(...args),
  flush: (...args: Parameters<typeof config.flushAgentConfig>) => config.flushAgentConfig(...args),
};
export type ManagedSetupTargetDeps = typeof defaults;
export function createManagedSetupTarget(overrides: Partial<ManagedSetupTargetDeps> = {}) {
  const deps = { ...defaults, ...overrides };
  return async (target: ManagedSetupTarget, current: () => void) => {
    current(); const generation = deps.generation();
    if (generation.pending) return fail('target_unavailable');
    const registry = await deps.projects(); current();
    const matches = registry.projects.filter(p => p.id === target.projectId);
    if (!registry.readable || matches.length !== 1) return fail('target_unavailable');
    const project = matches[0], primary = await deps.primary(project.path); current();
    const selected = primary.agents.filter(a => a.id === target.agentId);
    if (!primary.readable || selected.length !== 1 || !eligible(selected[0]) || !selected[0].createdAt) return fail('target_unavailable');
    const originalPrimary = structuredClone(selected[0]);
    const cached = deps.cached(project.path, target.agentId);
    if (cached && (!eligible(cached) || cached.createdAt !== originalPrimary.createdAt)) return fail('stale');
    const original = structuredClone(cached ?? originalPrimary), witness = deps.witness({ project, agent: originalPrimary });
    const registration = await deps.registration(project.path, original.id, original.createdAt);
    if (!registration) return fail('target_unavailable');
    try {
      const library = await deps.library(), namespace = await deps.namespace(project.path); current();
      const publicationCurrent = () => {
        const now = deps.generation();
        if (now.pending || now.generation !== generation.generation || !witness.current() || !library.receipt.current()) return fail('stale');
        const latest = deps.cached(project.path, original.id);
        if (latest && hash(latest) !== hash(original)) return fail('stale');
      };
      publicationCurrent();
      const setup = setupSelection(withClubhouseSetup(original.managed!));
      const retired = new Set(builtinParts().filter(p => !isListed(p)).map(p => p.id));
      const parts = library.parts.filter(p => !retired.has(p.id)).sort((a, b) => Number(b.builtin) - Number(a.builtin) || a.name.localeCompare(b.name));
      const revision = hash([target, project.path, namespace, generation.generation, original, originalPrimary, library.parts]);
      const projectCurrent = () => {
        const now = deps.generation();
        if (now.pending || now.generation !== generation.generation || !registration.isCurrent()) return fail('stale');
      };
      const beforeAcceptance = () => { projectCurrent(); publicationCurrent(); };
      // Main-only target carrier for guarded library edits; library receipts advance after their own commits.
      const targetPublicationCurrent = () => {
        const now = deps.generation(), latest = deps.cached(project.path, original.id);
        if (now.pending || now.generation !== generation.generation || !witness.current() || latest && hash(latest) !== hash(original)) return fail('stale');
      };
      const targetCommitCurrent = () => { projectCurrent(); targetPublicationCurrent(); };
      return { revision, setup, parts, publicationCurrent, targetPublicationCurrent, targetCommitCurrent, projectCurrent, projectPath: project.path, agent: structuredClone(original), close: () => registration.close(),
        async validate(next: ManagedSetupSelection) {
          // This slice edits the parts; selecting/changing a template has its own operation.
          if (next.templateId !== setup.templateId) return fail('invalid');
          const clean = setupSelection(await deps.check(next));
          beforeAcceptance(); return clean;
        },
        async apply(next: ManagedSetupSelection, fence: () => void) {
          let checked = false, applied = false;
          const unsubscribe = deps.subscribe(changed => {
            if (!checked || applied || changed !== project.path) return;
            const latest = deps.cached(project.path, original.id);
            if (latest && latest.createdAt === original.createdAt && eligible(latest) && hash(setupSelection(latest.managed!)) === hash(next)) applied = true;
          });
          try {
            try {
              fence(); beforeAcceptance();
              await deps.save(project.path, original.id, next, {
                prepare: async () => { fence(); beforeAcceptance(); await deps.check(next); fence(); beforeAcceptance(); },
                check: agent => { fence(); beforeAcceptance(); if (hash(agent) !== hash(original)) return fail('stale'); checked = true; },
              });
            } catch (error) {
              if (!applied) {
                if (!checked && error instanceof HostOperationError) throw error;
                return { applied: checked ? null : false, error: `${PREFIX}_${checked ? 'outcome_unknown' : 'not_applied'}` };
              }
            }
          } finally { unsubscribe(); }
          if (!applied) return { applied: null, error: `${PREFIX}_outcome_unknown` };
          try {
            // Drain only an accepted native change; GET outcome never flushes or retries it.
            projectCurrent(); await deps.flush(project.path); projectCurrent();
            const observed = await deps.primary(project.path);
            const latest = observed.agents.filter(a => a.id === original.id && a.createdAt === original.createdAt);
            if (!registration.isCurrent() || !observed.readable || latest.length !== 1 || !eligible(latest[0])) throw new Error('unavailable');
            return { applied: true, result: { saved: true as const, persistence: hash(setupSelection(latest[0].managed!)) === hash(next) ? 'observed' as const : 'conflict' as const } };
          } catch {
            // telemetry-exempt: accepted cache remains active; only bounded persistence uncertainty leaves the host.
            return { applied: true, result: { saved: true as const, persistence: 'unknown' as const }, error: `${PREFIX}_persistence_unknown` };
          }
        },
      };
    } catch (error) { await registration.close(); throw error; }
  };
}
