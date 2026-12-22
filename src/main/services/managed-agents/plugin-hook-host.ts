/** Main-owned target resolution and human review. No renderer supplies an executable or host binding. */
import { randomUUID } from 'node:crypto';
import type { DurableAgentConfig } from '../../../shared/types';
import type { ManagedHookRequest } from '../../../shared/managed-hook-types';
import { managedPluginSelections } from '../../../shared/managed-agents-types';
import { currentSettingsOrigin } from '../settings-audit';
import { resolveManagedRuntimePreference } from './runtime-preference';
import { canonicalHash } from '../asset-catalog/canonical-hash';
import { HOOK_COMPOSITION_GENERATION, HOOK_RUNNER_GENERATION } from '../../orchestrators/managed-hook-contract';
import { assertNoAmbientNativeInputsSync } from './native-preflight';
import type { ExecutionAdmissionBinding, ExecutionFence } from './execution-plan';
import type { CanonicalProjectionPlan, LoadedPluginEntry } from './projection';
import type { ManagedAgentsDeps } from './service';
import { PluginHookGovernance, type PluginHookInput } from './plugin-hook-governance';

export function createPluginHookHost(deps: ManagedAgentsDeps, readBundle: (id: string) => Promise<LoadedPluginEntry>,
  project: (agent: DurableAgentConfig, provider: string, projectId: string, binding: ExecutionAdmissionBinding, projectPath: string) => Promise<CanonicalProjectionPlan>) {
  const boot = randomUUID(), ledger = new PluginHookGovernance();
  const targets = new Map<string, ExecutionAdmissionBinding>();
  const targetKey = (projectPath: string, agentId: string) => canonicalHash([projectPath, agentId]);
  const unavailable = () => new Error('Hook target evidence is unavailable. Read the current host setup again.');
  const human = () => {
    if (!['ui', 'annex_desktop', 'mobile'].includes(currentSettingsOrigin().surface)) throw new Error('Hook approval requires a host-owned human review.');
  };
  function retireHookTarget(projectPath: string, agentId: string): void {
    const binding = targets.get(targetKey(projectPath, agentId)); if (binding) ledger.retireTarget(binding);
  }
  async function resolveHookBinding(projectPath: string, agentId: string) {
    try {
      const fence: ExecutionFence | undefined = await deps.pluginConsumerFence?.();
      if (!fence?.executionGeneration || !deps.listProjectsChecked || !deps.listAgentsChecked) throw unavailable();
      const projects = await deps.listProjectsChecked({ strict: true }), matches = projects.projects.filter(p => p.path === projectPath);
      const registration = matches[0];
      if (!projects.readable || matches.length !== 1 || !registration?.id || projects.projects.filter(p => p.id === registration.id).length !== 1) throw unavailable();
      const read = await deps.listAgentsChecked(projectPath, { strict: true }), agents = read.agents.filter(a => a.id === agentId && !a.disposedAt);
      const agent = agents[0];
      if (!read.readable || agents.length !== 1 || !agent?.managed || !agent.worktreePath
        || typeof agent.createdAt !== 'string' || !agent.createdAt || agent.createdAt.length > 64 || !Number.isFinite(Date.parse(agent.createdAt))
        || ![1, 2].includes(agent.managed.version)) throw unavailable();
      const provider = await deps.resolveProvider?.(projectPath, agent.orchestrator) ?? agent.orchestrator;
      if (!provider) throw unavailable();
      const runtime = resolveManagedRuntimePreference(provider, agent.runtimeMode);
      const cleanAgent = { ...agent }; delete cleanAgent.lastSleep; delete cleanAgent.managed;
      const policy = fence.executionGeneration;
      const callbackGeneration = deps.pluginHookCallbackGeneration?.(agentId) ?? 'unbound-callback-channel';
      const binding: ExecutionAdmissionBinding = {
        host: boot, project: registration.id, incarnation: canonicalHash([agent.id, agent.createdAt, agent.worktreePath]),
        lifecycle: canonicalHash([agent.createdAt, agent.lastSessionId ?? null, agent.providerTransition ?? null]), policy,
        authorization: canonicalHash(cleanAgent), runner: HOOK_RUNNER_GENERATION,
        adapter: canonicalHash([provider, runtime]), composition: HOOK_COMPOSITION_GENERATION,
        callbackChannel: `${boot}:${callbackGeneration}`, nativeIsolation: canonicalHash([provider, runtime, 'isolate-or-refuse-v1']),
        externalBindingsGeneration: 'none-bound', cwd: 'bundle-root', env: 'empty-default', data: 'none', resources: 'bounded-v1',
      };
      const key = targetKey(projectPath, agentId), previous = targets.get(key);
      if (previous && canonicalHash(previous) !== canonicalHash(binding)) ledger.retireTarget(previous);
      targets.set(key, binding);
      const current = () => {
        fence();
        if ((deps.pluginHookCallbackGeneration?.(agentId) ?? 'unbound-callback-channel') !== callbackGeneration) throw unavailable();
        if (canonicalHash(resolveManagedRuntimePreference(provider, agent.runtimeMode)) !== canonicalHash(runtime)) throw unavailable();
        assertNoAmbientNativeInputsSync(agent.worktreePath!, provider);
      };
      // Inspection is inert. Isolation is mandatory for execution, not for explaining a blocked bundle.
      fence();
      return { agent, provider, projectId: registration.id, runtime, binding, current, fence };
    } catch { // telemetry-exempt: host errors never expose native settings, paths or handles
      retireHookTarget(projectPath, agentId); throw unavailable();
    }
  }
  async function inputs(projectPath: string, agentId: string): Promise<PluginHookInput[]> {
    const context = await resolveHookBinding(projectPath, agentId);
    const plan = await project(context.agent, context.provider, context.projectId, context.binding, projectPath);
    const result: PluginHookInput[] = [];
    for (const selection of managedPluginSelections(context.agent.managed!.plugins)) {
      const bundle = await readBundle(selection.id);
      if ('missing' in bundle || 'corrupt' in bundle || bundle.payload.scope.kind === 'project' && bundle.payload.scope.projectId !== context.projectId) throw unavailable();
      for (const child of bundle.children) {
        if ('corrupt' in child) throw unavailable();
        if (child.kind === 'hook') result.push({ pluginId: bundle.id, constituentKey: child.constituent.key,
          digest: plan.executionPlanDigest, finalPlan: plan.hookReviewPlan, sourceTexts: plan.hookReviewSourceTexts, binding: context.binding,
          target: { provider: context.provider, runtime: context.runtime.mode, platform: process.platform },
          hook: child.payload, inventory: bundle.payload.inventoryFiles, enabled: selection.enabled,
          excluded: selection.excludedConstituents.includes(child.constituent.key), current: context.fence, executionCurrent: context.current });
      }
    }
    context.fence(); return result;
  }
  const hookStatuses = async (projectPath: string, agentId: string) => (await inputs(projectPath, agentId)).map(input => ledger.status(input));
  return {
    hookStatuses,
    resolveHookBinding,
    retireHookTarget,
    retirePluginHooks: (pluginId?: string) => ledger.retirePlugin(pluginId),
    async listPluginHooks(projectPath: string, agentId: string) { human(); return hookStatuses(projectPath, agentId); },
    async pluginHookAction(projectPath: string, agentId: string, request: ManagedHookRequest, reviewer: string, authorize: () => void = () => {}) {
      human(); authorize();
      const input = (await inputs(projectPath, agentId)).find(row => row.pluginId === request.pluginId && row.constituentKey === request.constituentKey);
      authorize();
      if (!input) { retireHookTarget(projectPath, agentId); throw unavailable(); }
      if (request.action === 'propose') return { status: ledger.propose(input, reviewer) };
      if (!request.reviewId || !request.expectedDigest) throw new Error('Hook action requires the current review and plan.');
      if (request.action === 'review') return { review: ledger.review(input, reviewer, request.reviewId, request.expectedDigest) };
      if (request.action === 'approve') {
        // Native policy/runtime/isolation witnesses are rechecked at the actual admission boundary.
        const context = await resolveHookBinding(projectPath, agentId); context.current(); authorize();
        return { status: ledger.approve(input, reviewer, request.reviewId, request.expectedDigest) };
      }
      if (request.action === 'deny') return { status: ledger.deny(input, reviewer, request.reviewId, request.expectedDigest) };
      if (request.action === 'cancel') return { status: ledger.cancel(input, reviewer, request.reviewId, request.expectedDigest) };
      return { status: ledger.revoke(input, request.reviewId) };
    },
  };
}
