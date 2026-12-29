import { captureRemoteManagementAuthority } from './remote-management-authority';
import { publishAgentInputReady } from './agent-input-ready';
import { AgentStart } from './agent-start';
import { retireProviderAttempt } from './provider-recovery';
import { assertManagedProviderPlatform, managedProviderPlatformCapability } from './managed-provider-platform';
// Above agent-transition, so that dispatcher-service loads before agent-grants-service:
// project-import-tools.test.ts mocks the first and needs that.
import { AgentLaunch } from './agent-launch';
import { withLocalCausalInput } from './dispatcher-federation-local-work';
import { assertAgentTransitionAccess, assertProviderSelection, withAgentActivity } from './agent-transition';
import { getProvider, getAllProviders, OrchestratorId } from '../orchestrators';
import { getDurableConfig } from './agent-config';
import type { DurableAgentConfig } from '../../shared/types';
import { readProjectOrchestrator, DEFAULT_ORCHESTRATOR } from './agent-registry';
import { assertGroupWakeRegistrationFence } from './group-wake-registration';
import { beginQuickAgentRun, finishQuickAgentRun, type QuickAgentRun } from './quick-agent-events';
import { pickFields } from '../../shared/records';
import { noteAgentStarting, noteAgentWakeFailed } from './agent-display-state';
import { assertLaunchesOpen } from './launch-gate';
import { ATTR } from '../../shared/telemetry/attributes';
import { tel, tagError } from '../telemetry/facade';
import { clearSpawnKind } from '../telemetry/agent-telemetry';
import { recordSpawn, spawnAttrs, type SpawnFacts } from '../telemetry/spawn-telemetry';
import { type SpawnAgentParams } from './agent-spawn-request';
import { inflightSpawns, isAgentRunning, isAgentStarting } from './agent-running';
import { UNVERIFIED_POLICY } from './agent-launch-checks';

export { RESUME_BLOCKED_NOTICE } from './agent-launch';

export { expandHome, resolveCommandPrefix } from './agent-launch-command';

export { spawnAccess, withAutoWakeReroute, withDispatcherStartModel } from './agent-spawn-request';
export type { FreshStartReason, SpawnAgentParams, SpawnOutcome } from './agent-spawn-request';
export { getRunningAgentIds, isAgentRunning, isAgentStarting, isAgentStopping, isHeadlessAgent, whenSpawnsSettled } from './agent-running';
export { killAgent, waitForAgentStopped } from './agent-stop';
export type { KillAgentOptions } from './agent-stop';
export { listSessions } from './agent-sessions';

// Re-export registry functions for backward compatibility
export { getAgentProjectPath, getAgentOrchestrator, getAgentNonce, untrackAgent, resolveOrchestrator } from './agent-registry';

/** One start per agent (#3879): what a second start for it while this one runs shares. */
const startsByAgent = new Map<string, AgentStart>();

/**
 * A start that brings its own work or checks (a mission, a resume, a fence, a
 * callback) needs a start of its own, so it can't share one already running.
 */
function needsOwnStart(params: SpawnAgentParams): boolean {
  return !!(params.mission || params.strictResume || params.beforeCreate || params.prepareRestartCandidate || params.beforeInput
    || params.onRuntimeCreated || params.onOutcome || params.onLaunchAccess || params.groupWakeRegistration);
}

export async function spawnAgent(params: SpawnAgentParams): Promise<void> {
  const ownStart = needsOwnStart(params);
  const remote = captureRemoteManagementAuthority();
  if (remote) {
    remote();
    const original = params.beforeCreate;
    params = { ...params, beforeCreate: runtime => { original?.(runtime); remote(); } };
  }
  assertGroupWakeRegistrationFence(params.groupWakeRegistration);
  // Quit and update close this before stopping runtimes (#2053).
  assertLaunchesOpen();
  // The launch and its comparison must use the same snapshot across awaits.
  params = {
    ...params,
    ...(Array.isArray(params.allowedTools) && { allowedTools: [...params.allowedTools] }),
    ...(params.managedTemplate && { managedTemplate: structuredClone(params.managedTemplate) }),
  };
  assertAgentTransitionAccess(params.agentId);
  const underway = startsByAgent.get(params.agentId);
  if (underway) {
    if (ownStart || !await underway.matches(params)) throw tagError(new Error('This agent is already starting. Try again once it is running.'), 'preflight_failed');
    return underway.result;
  }
  retireProviderAttempt(params.agentId);
  let quickRun: ReturnType<typeof beginQuickAgentRun> | undefined;
  // Register before calling preflight: even its synchronous callbacks may drain.
  let complete!: () => void; let fail!: (error: unknown) => void;
  const spawn = new Promise<void>((resolve, reject) => { complete = resolve; fail = reject; });
  inflightSpawns.set(spawn, params.agentId);
  let shareOk!: () => void; let shareFail!: (error: unknown) => void;
  const shared = new Promise<void>((resolve, reject) => { shareOk = resolve; shareFail = reject; });
  shared.catch(() => {}); // telemetry-exempt: the leader's own await reports the error
  const start = new AgentStart(params, shared);
  startsByAgent.set(params.agentId, start);
  let failure: { error: unknown } | undefined;
  const launch = async () => {
    if (params.kind === 'durable' && !managedProviderPlatformCapability().supported) {
      let config: DurableAgentConfig | null;
      try { config = await getDurableConfig(params.projectPath, params.agentId, { forLaunch: true }); }
      catch { // telemetry-exempt: preserve the existing fail-closed launch error before activation effects.
        throw tagError(new Error(UNVERIFIED_POLICY), 'preflight_failed');
      }
      if (config?.providerTransition || (params.strictManagedDelivery && config?.managed)) assertManagedProviderPlatform();
    }
    // Shutdown may have closed launches while the platform read was pending.
    assertLaunchesOpen();
    if (!isAgentRunning(params.agentId)) noteAgentStarting(params.agentId, params.kind === 'quick');
    quickRun = params.kind === 'quick' ? beginQuickAgentRun(params) : undefined;
    // Held for the whole start, so it can't overlap a config transition. Hosts without
    // managed provider support read the saved execution policy above, before this.
    return withAgentActivity(params.agentId, () => {
      assertProviderSelection(params.agentId, params.orchestrator);
      return withLocalCausalInput(params.agentId, params.causalTaskId, params.mission, () => spawnAgentTracked(start, quickRun), !params.mission);
    });
  };
  // Invoke synchronously to preserve existing entry timing on supported hosts.
  void launch().then(complete, fail);
  try {
    await spawn;
  } catch (error) {
    failure = { error };
    if (!isAgentRunning(params.agentId)) noteAgentWakeFailed(params.agentId, error);
    if (quickRun) finishQuickAgentRun(quickRun, 'failed');
    throw error;
  } finally {
    inflightSpawns.delete(spawn);
    if (startsByAgent.get(params.agentId) === start) startsByAgent.delete(params.agentId);
    start.finish();
    if (failure) shareFail(failure.error);
    else if (start.notStarted) shareFail(tagError(new Error('The agent did not start.'), 'preflight_failed'));
    else shareOk();
    if (isAgentRunning(params.agentId) && !isAgentStarting(params.agentId)) publishAgentInputReady(params.agentId);
  }
}

async function spawnAgentTracked(start: AgentStart, quickRun?: QuickAgentRun): Promise<void> {
  const params = start.request;
  const facts: SpawnFacts = { model: params.model };
  const startMs = Date.now();
  await tel.flow(
    'clubhouse.agent.spawn',
    { attrs: [ATTR.agentKind(params.kind), ATTR.agentResume(params.resume === true)] },
    async (span) => {
      try {
        await new AgentLaunch(start, facts, quickRun).run();
      } catch (err) {
        try {
          clearSpawnKind(params.agentId);
          recordSpawn(params.kind, facts, startMs, err);
          span.set(...spawnAttrs(facts));
        } catch {
          // telemetry-exempt: never replace the spawn error with a telemetry one
        }
        throw err;
      }
      recordSpawn(params.kind, facts, startMs, undefined);
      span.set(...spawnAttrs(facts));
    },
    { classify: () => (facts.noPid ? { error: 'headless_no_pid' } : 'ok') },
  );
}

export async function checkAvailability(
  projectPath?: string,
  orchestrator?: OrchestratorId
): Promise<{ available: boolean; error?: string }> {
  const id = orchestrator || (projectPath ? await readProjectOrchestrator(projectPath) : undefined) || DEFAULT_ORCHESTRATOR;
  const provider = getProvider(id);
  if (!provider) {
    return { available: false, error: `Unknown orchestrator: ${id}` };
  }
  return provider.checkAvailability();
}

export function getAvailableOrchestrators() {
  return getAllProviders().map((p) => ({
    ...pickFields(p, ['id', 'displayName', 'shortName', 'badge']),
    capabilities: p.getCapabilities(),
    // MCP servers can be handed over at launch, not only through the folder's MCP file.
    mcpLaunchFlags: !!p.buildMcpArgs,
    conventions: pickFields(p.conventions, ['configDir', 'localInstructionsFile', 'legacyInstructionsFile', 'mcpConfigFile',
      'skillsDir', 'skillsRoot', 'agentTemplatesDir', 'localSettingsFile', 'permissionRules']),
  }));
}
