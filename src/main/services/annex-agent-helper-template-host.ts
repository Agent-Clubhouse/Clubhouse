import { createHash } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { DurableAgentConfig } from '../../shared/types';
import { isDisposedAgent } from '../../shared/agent-helpers';
import { isListed } from '../../shared/managed-agents-types';
import { AGENT_HELPER_TEMPLATE_LIMITS as LIMIT, type AgentHelperTemplateTarget } from '../../shared/remote-agent-helper-template';
import * as config from './agent-config';
import * as projects from './project-store';
import { captureReadOnlyAgentTargetWitness } from './read-only-agent-target-witness';
import { createManagedStateStore } from './managed-agents/state-store';
import { builtinTemplates } from './managed-agents/builtins';
import { managedAgents } from './managed-agents';
import { applyManagedSettings } from './managed-agents/agents';
import { AnnexAgentHelperTemplates, type AgentHelperTemplateHost } from './annex-agent-helper-template';
import { HostOperationError } from './annex-host-operations';
import type { DisplayReceipt } from './display-settings';

const fail = (code: string): never => { throw new HostOperationError(code); };
const helperValue = (agent: Readonly<DurableAgentConfig>) => agent.helperTemplateId || null;
const eligible = (agent: Readonly<DurableAgentConfig>) => !!agent.managed && !agent.parentAgentId && !isDisposedAgent(agent);
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
// Resolve native dependencies only when used; importing an unrelated Annex route must not read them.
// Typed forwarding preserves every argument/result and still refuses if a used dependency is unavailable.
const defaults = {
  projects: () => projects.peekProjectsChecked({ strict: true }),
  generation: (...args: Parameters<typeof projects.projectRegistryMutationState>): ReturnType<typeof projects.projectRegistryMutationState> => projects.projectRegistryMutationState(...args),
  primary: (p: string) => config.peekDurableConfigsChecked(p, { strict: true }),
  cached: (...args: Parameters<typeof config.peekCachedDurableConfig>): ReturnType<typeof config.peekCachedDurableConfig> => config.peekCachedDurableConfig(...args),
  namespace: async (root: string) => {
    const members = await Promise.all([root, path.join(root, '.clubhouse')].map(p => fs.stat(p, { bigint: true })));
    if (members.some(s => !s.isDirectory())) return fail('agent_helper_template_target_unavailable');
    return members.map(s => [String(s.dev), String(s.ino), String(s.birthtimeNs)]).join(':');
  },
  witness: (...args: Parameters<typeof captureReadOnlyAgentTargetWitness>): ReturnType<typeof captureReadOnlyAgentTargetWitness> => captureReadOnlyAgentTargetWitness(...args),
  registration: (...args: Parameters<typeof config.readDurableRegistrationLease>): ReturnType<typeof config.readDurableRegistrationLease> => config.readDurableRegistrationLease(...args),
  templates: async () => {
    const state = await createManagedStateStore().readForDisplay!();
    const rows = [...builtinTemplates().filter(isListed), ...Object.values(state.templates)];
    if (rows.length > LIMIT.templates || rows.some(t => !t || typeof t.id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(t.id)
      || typeof t.name !== 'string' || !t.name || t.name.length > 200) || new Set(rows.map(t => t.id)).size !== rows.length) fail('agent_helper_template_catalog_unavailable');
    return rows.map(t => ({ id: t.id, name: t.name }));
  },
  defaultTemplate: () => managedAgents().defaultHelperTemplateId(),
  template: (id: string, receipts: DisplayReceipt[]) => managedAgents().getTemplateForDisplay(id, { receipts }),
  subscribe: (...args: Parameters<typeof config.onAgentConfigChanged>): ReturnType<typeof config.onAgentConfigChanged> => config.onAgentConfigChanged(...args),
  apply: (p: string, id: string, value: string | null, guard: config.ManagedSetupCommitPrecondition) => applyManagedSettings(p, id, { helperTemplateId: value }, undefined, guard),
  flush: (...args: Parameters<typeof config.flushAgentConfig>): ReturnType<typeof config.flushAgentConfig> => config.flushAgentConfig(...args),
};
/** Main-owned fixture seam only. No renderer-supplied path or arbitrary settings reach this adapter. */
export type AgentHelperTemplateHostDeps = typeof defaults;
export function createAgentHelperTemplateHost(overrides: Partial<AgentHelperTemplateHostDeps> = {}): AgentHelperTemplateHost {
  const deps: AgentHelperTemplateHostDeps = { ...defaults, ...overrides };
  return { async prepare(target: AgentHelperTemplateTarget, current: () => void) {
    current(); const generation = deps.generation();
    if (generation.pending) return fail('agent_helper_template_target_changed');
    const registry = await deps.projects(); current();
    const matches = registry.projects.filter(p => p.id === target.projectId);
    if (!registry.readable || matches.length !== 1 || target.projectId === 'dispatcher') return fail('agent_helper_template_target_unavailable');
    const project = matches[0], inventory = await deps.primary(project.path); current();
    const selected = inventory.agents.filter(a => a.id === target.agentId);
    if (!inventory.readable || selected.length !== 1 || !eligible(selected[0]) || !selected[0].createdAt) return fail('agent_helper_template_target_unavailable');
    const primaryOriginal = structuredClone(selected[0]);
    const cached = deps.cached(project.path, primaryOriginal.id);
    if (cached && (!eligible(cached) || cached.createdAt !== primaryOriginal.createdAt)) return fail('agent_helper_template_stale');
    // Local settings act on acknowledged native cache state even if a prior flush failed.
    // Keep that active value separate from the strictly observed primary; do not turn persistence uncertainty into a remote-only edit gate.
    const original = structuredClone(cached ?? primaryOriginal);
    const witness = deps.witness({ project, agent: primaryOriginal });
    const registration = await deps.registration(project.path, original.id, original.createdAt);
    if (!registration) return fail('agent_helper_template_target_changed');
    let active = true;
    const projectCurrent = () => {
      const now = deps.generation();
      if (!active || now.pending || now.generation !== generation.generation || !registration.isCurrent()) fail('agent_helper_template_target_changed');
    };
    const beforeAcceptance = () => {
      projectCurrent(); if (!witness.current()) fail('agent_helper_template_target_changed');
      const latest = deps.cached(project.path, original.id);
      if (latest && (!eligible(latest) || latest.createdAt !== original.createdAt || helperValue(latest) !== helperValue(original)
        || hash(latest.managed) !== hash(original.managed))) fail('agent_helper_template_stale');
    };
    const close = async () => { if (active) { active = false; await registration.close(); } };
    try {
      const templates = await deps.templates(), defaultId = await deps.defaultTemplate(), namespace = await deps.namespace(project.path); current(); beforeAcceptance();
      const appDefault = templates.find(t => t.id === defaultId);
      if (!appDefault) return fail('agent_helper_template_catalog_unavailable');
      const view = { version: 1 as const, target: structuredClone(target), revision: hash([target, project.path, namespace, generation.generation, original, primaryOriginal]),
        value: helperValue(original), primaryValue: helperValue(primaryOriginal), appDefault, templates };
      if (Buffer.byteLength(JSON.stringify(view)) > LIMIT.responseBytes) return fail('agent_helper_template_catalog_unavailable');
      return { view, close, async apply(value, fence) {
        // Only the native synchronous precondition can authorize cache acceptance. No provider-guided receipt is used.
        let checked = false, applied = false;
        const templateReceipts: DisplayReceipt[] = [];
        const unsubscribe = deps.subscribe(changed => {
          if (!checked || applied || changed !== project.path) return;
          const now = deps.cached(project.path, original.id);
          if (now && now.createdAt === original.createdAt && eligible(now) && helperValue(now) === value) applied = true;
        });
        try {
          try {
            fence(); beforeAcceptance();
            await deps.apply(project.path, original.id, value, {
              prepare: async () => {
                fence(); beforeAcceptance();
                if (value !== null) await deps.template(value, templateReceipts);
                fence(); beforeAcceptance();
              },
              check: agent => {
                fence(); beforeAcceptance();
                if (!eligible(agent) || agent.createdAt !== original.createdAt || hash(agent.managed) !== hash(original.managed)
                  || helperValue(agent) !== view.value || templateReceipts.some(r => !r.current())) fail('agent_helper_template_stale');
                checked = true;
              },
            });
          } catch (error) {
            if (!applied) {
              if (!checked && error instanceof HostOperationError) throw error;
              return { applied: checked ? null : false, persistence: 'unknown', error: checked ? 'agent_helper_template_outcome_unknown' : 'agent_helper_template_not_applied' };
            }
            // Audit/notification failure after the acceptance event cannot turn an applied value into a refusal.
          }
        } finally { unsubscribe(); }
        if (!applied) return { applied: null, persistence: 'unknown', error: 'agent_helper_template_acceptance_unconfirmed' };
        try {
          // This drains an already accepted native change. It does not reapply the intent or extend its authority.
          projectCurrent();
          await deps.flush(project.path);
          const primary = await deps.primary(project.path), registered = await deps.projects();
          projectCurrent();
          if (!primary.readable || !registered.readable || !registered.projects.some(p => p.id === target.projectId && p.path === project.path)) throw new Error('observation_unavailable');
          const now = primary.agents.filter(a => a.id === original.id && a.createdAt === original.createdAt);
          if (now.length !== 1 || !eligible(now[0])) throw new Error('observation_unavailable');
          return { applied: true, persistence: helperValue(now[0]) === value ? 'observed' : 'conflict' };
        } catch {
          // telemetry-exempt: reported to the controller as a typed persistence_unknown result.
          // Accepted cache state may still be active/dirty. Status never flushes, retries or restores it.
          return { applied: true, persistence: 'unknown', error: 'agent_helper_template_persistence_unknown' };
        }
      } };
    } catch (error) { await close(); throw error; }
  } };
}
export const annexAgentHelperTemplates = new AnnexAgentHelperTemplates(createAgentHelperTemplateHost());
