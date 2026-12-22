import { assertRemoteManagementAuthority, captureRemoteManagementAuthority, outsideRemoteManagementCall, RemoteManagementAuthorityError } from './remote-management-authority';
import { publishAgentInputReady } from './agent-input-ready';
import { AgentStart } from './agent-start';
import { getProviderRecovery, noteProviderRecovery, retireProviderAttempt } from './provider-recovery';
import { assertManagedProviderPlatform, managedProviderPlatformCapability } from './managed-provider-platform';
import { takeHookSessionId } from './hook-session-ids';
import { assertExecutionPolicy, validateStoredExecutionPolicy, helperExecutionPolicy, type ExecutionPolicy } from '../../shared/execution-policy';
import { formatAutoSwitchNotice, type DurableAgentAutoSelectionResult } from '../../shared/agent-auto-routing';
import { noteDurableAgentAutoSwitch, resolveDurableAgentWakeProvider } from './durable-agent-auto-routing';
import { durableAgentAutoSwitched } from '../telemetry/feature-events';
import { activateLocalCausalInput, withLocalCausalInput } from './dispatcher-federation-local-work';
import { captureFederationInputs, prepareFederationInputs } from './dispatcher-federation-context';
import { redactSpawnArgs } from '../../shared/log-redaction';
import { readCopilotHooksConfig } from '../orchestrators/copilot-hooks-config';
import { AgentResumeError, assertProviderSelection, withAgentActivity } from './agent-transition';
import { managedProviderStartGuard, usesReadOnlyManagedLane } from './managed-provider-transition';
import { MobileControlError } from './mobile-control';
import { getSettings as getChatRuntimeSettings, isChatEnabled, type ResolvedRuntimeMode } from './chat-runtime-settings';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { getProvider, getAllProviders, OrchestratorId, OrchestratorProvider, isHookCapable, isHeadlessCapable, isSessionCapable } from '../orchestrators';
import { waitReady as waitHookServerReady, portEnv as hookPortEnv } from './hook-server';
import * as ptyManager from './pty-manager';
import { isManagedStartRefused } from './managed-agents/start-refused';
import { appLog } from './log-service';
import { recordBreadcrumb } from './breadcrumbs';
import * as headlessManager from './headless-manager';
import { recordTerminalRunUsage } from './terminal-usage';
import * as headlessSettings from './headless-settings';
import * as freeAgentSettings from './free-agent-settings';
import * as orchestratorSettings from './orchestrator-settings';
import * as configPipeline from './config-pipeline';
import { getDurableConfig, initializeDurableProject, addSessionEntry, updateDurableConfig } from './agent-config';
import type { QuickManagedLaunch } from './managed-agents/delivery';
import { isDisposedAgent, isEffortValue } from '../../shared/agent-helpers';
import { cleanupStaleJsonInTomlConfigs, stripLegacyClubhouseBridgeToml } from './toml-config-cleanup';
import { readProjectAgentDefaults, readLaunchWrapper, readDefaultMcps, readMcpConfigs } from './agent-settings-service';
import { applyLaunchWrapper, validateWrapperConfig } from '../orchestrators/shared';
import type { DurableAgentConfig, LaunchWrapperConfig, FreeAgentPermissionMode, QuickTemplateChoice } from '../../shared/types';
import { resolveLaunchPlan } from '../../shared/agent-launch-plan';
import type { AgentRuntime, AgentRuntimeMode, RoutedMessagePart } from '../../shared/chat';
import { claudeMcpToolPrefix } from '../../shared/chat/provider-inventory';
import { agentRegistry, resolveOrchestrator, untrackAgent, readProjectOrchestrator, DEFAULT_ORCHESTRATOR, type LaunchAccess } from './agent-registry';
import { assertGroupWakeRegistrationFence, registerGroupWake } from './group-wake-registration';
import { waitReady as waitMcpBridgeReady, getCurrentAgentConnection } from './clubhouse-mcp/bridge-server';
import { onAgentMcpConnected } from './clubhouse-mcp/connection-events';
import { ANTIGRAVITY_BRIDGE_AUTH_DEADLINE_MS, AntigravityMcpConfigError, awaitAuthenticatedBridge, checkClubhouseCollisions, FENCE_REASONS } from '../orchestrators/antigravity/mcp-config';
import { providerDescriptor } from '../../shared/providers/descriptors';
import { injectClubhouseMcp } from './clubhouse-mcp/injection';
import { isDispatcherAgent, isTrackedDispatcherChat, syncDispatcherGate } from './clubhouse-mcp/dispatcher-gate';
import { setMcpCaller, setMcpCallerQuick } from './clubhouse-mcp/mcp-call-gate';
import { isDispatcherChatPath, isDispatcherCoordinatorPath, isDispatcherPath } from './dispatcher/dispatcher-paths';
import { loadsAllToolsUpFront, preapprovedClubhouseToolsFor } from './dispatcher/dispatcher-internal-tools';
import { dispatcherEnablement } from './dispatcher/dispatcher-settings';
import { bindingManager } from './clubhouse-mcp/binding-manager';
import { ensureMcpBridge } from './mcp-bridge-starter';
import { resolveHelperLaunchSettings, syncOrchestrationGate } from './orchestration-policy';
import { findParent } from './helper-index';
import { isHelperSpawning } from './helper-activity';
import {
  effectiveHelperRequestedAccess,
  isLowerAccess,
  launchAccessFor,
  providerAccessLevel,
  rankHelperLaunch,
  type AgentAccessLevel,
  type AgentLaunchAccess,
  type HelperLaunch,
} from '../../shared/orchestration-policy';
import {
  ACCESS_LEVELS, accessForLegacyToggle, accessFromLegacy, accessLabel, isAccessLevel, legacyLaunchFor, quickToolsForAccess, savedAccess, startableAccess, type AccessLevel,
} from '../../shared/agent-access';

/** The lower of two levels. */
function lowerAccess(a: AccessLevel, b: AccessLevel): AccessLevel {
  return ACCESS_LEVELS.indexOf(a) <= ACCESS_LEVELS.indexOf(b) ? a : b;
}
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { waitForShellEnvironment } from '../util/shell';
import { publishAppEvent } from './app-event-bus';
import { beginQuickAgentRun, finishQuickAgentRun, noteQuickAgentStop, noteQuickAgentRuntime, type QuickAgentRun } from './quick-agent-events';
import type { QuickAgentOwner } from '../../shared/types';
import { IPC } from '../../shared/ipc-channels';
import * as os from 'os';
import { getAgentRuntime, isChatAgent } from './agent-runtime';
import { isShellSession } from './pty-shell-sessions';
import { announceChatStartFailure, cancelChatStart, tryStartChatAgent, type ChatRuntimeNotice, type ChatStartFacts, type ChatStartResult } from './agent-runtime/chat-spawn';
import { clearStaleResume, isSessionNotFound, noteNextStartNotice, takeChatStartFailure, takeNextStartNotices, type StaleResumeReason } from './agent-runtime/stale-session';
import { removedProfileStateDirs } from './provider-profiles-removed';
import { noteKillRequest, recordSleep, sleepInfoForExit, takeKillRequest, terminalStartFailure } from './agent-runtime/sleep-reason';
import { broadcastAgentExit, onAgentExit } from './agent-exit-broadcast';
import { noteAgentStarting, noteAgentAwake, noteAgentWakeFailed } from './agent-display-state';
import { forgetLastSleepReason } from './agent-runtime/last-sleep-reason';
import { sessionCaptureFor, trackSessionCapture, noteSessionCaptureFailure, noteSessionCaptureOutcome } from './session-capture-barrier';
import { assertLaunchesOpen } from './launch-gate';
import { installationDelivery } from './mcp-installations/launch-plan';
import { ATTR } from '../../shared/telemetry/attributes';
import { tel, tagError, withErrorType } from '../telemetry/facade';
import { contextWindowForLaunch } from './context-window';
import { agentKillRequested, clearSpawnKind, noteSpawnKind } from '../telemetry/agent-telemetry';
import { recordChatStart, recordSpawn, spawnAttrs, type SpawnFacts } from '../telemetry/spawn-telemetry';
import {
  recordResumeOutcome, recordSessionCapture, recordStaleSessionCleared,
  type SessionCaptureResult, type SessionCaptureSource, type SessionResumeResult, type SessionStaleReason,
} from '../telemetry/session-telemetry';

/** Expand leading `~` or `~/` to the user's home directory. */
export function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return p;
}

// Re-export registry functions for backward compatibility
export { getAgentProjectPath, getAgentOrchestrator, getAgentNonce, untrackAgent, resolveOrchestrator } from './agent-registry';

export interface SpawnAgentParams extends ExecutionPolicy {
  /** Branded main-only capability, absent from IPC/MCP/Annex DTOs. */
  groupWakeRegistration?: import('./group-wake-registration').GroupWakeRegistrationFence;
  agentId: string;
  projectPath: string;
  cwd: string;
  kind: 'durable' | 'quick';
  name?: string;
  parentAgentId?: string;
  /** Set by spawnAgent for a helper or the Dispatcher: start without the CLI's own sub-agents (#3781). */
  nativeSubagentsOff?: boolean;
  /** Main-process launch provenance, set before a process can emit events. */
  quickOwner?: QuickAgentOwner;
  chain?: string[];
  model?: string;
  /** Filled in from a durable agent's config, once checked for this launch (#2660). */
  contextWindow?: string;
  /** Why the saved choice wasn't used for this launch. */
  contextWindowNotice?: ChatRuntimeNotice;
  /** Read from a durable agent's config here, so every start and wake gets it (#2671). */
  effort?: string;
  mission?: string;
  /** Main-only correlation of the local delegated work carried by this mission. */
  causalTaskId?: string;
  /** Who sent the mission, for chat to show. The mission text itself is what the agent gets. */
  missionRouted?: RoutedMessagePart[];
  systemPrompt?: string;
  allowedTools?: string[];
  orchestrator?: OrchestratorId;
  maxTurns?: number;
  maxBudgetUsd?: number;
  freeAgentMode?: boolean;
  /** Access (#2761): the level to start at. Wins over `freeAgentMode` and `permissionMode`, which are derived from it. */
  access?: AccessLevel;
  /** When true, attempt to resume the previous CLI session instead of starting fresh */
  resume?: boolean;
  /** Guided resume must fail rather than substitute a fresh conversation. */
  strictResume?: boolean;
  /** Opt-in phone v2 never falls through to legacy mutating managed delivery. */
  strictManagedDelivery?: boolean;
  /** Main-only immutable observation for an explicit guided start attempt. */
  onRuntimeCreated?: (identity: string) => void;
  /** Specific session ID to resume (provider-specific format) */
  sessionId?: string;
  /** Permission mode override for resume (preserves pre-restart mode) */
  permissionMode?: FreeAgentPermissionMode;
  /**
   * Started for a person to talk to, e.g. from a phone. A quick agent then
   * follows the provider's Chat / CLI setting like a durable one,
   * instead of the project's headless spawn mode.
   */
  interactive?: boolean;
  /**
   * A quick agent no one is watching (an Action's step, #3033): it runs
   * headless whatever the project's spawn mode, and fails to start rather
   * than open a terminal where it could stop at a prompt.
   */
  headless?: boolean;
  /** Main-owned declaration for independent quick work; a helper's parent always requires Clubhouse tools. */
  requiresClubhouseTools?: boolean;
  /** CLI agent name to load (e.g. --agent k8s-assistant) */
  agentFile?: string;
  /** Source directory for agent file (e.g. --source ~/.copilot/agents/) */
  agentSource?: string;
  /**
   * Clubhouse-managed quick agents (#2893, D25): build a quick agent from this
   * template. Its instructions go in the system prompt and its MCP servers in
   * the launch flags; nothing is written into the folder it runs in.
   */
  managedTemplate?: QuickTemplateChoice;
  /** Main-only, synchronous authorization fence immediately before runtime creation. */
  beforeCreate?: (runtime?: AgentRuntime) => void;
  /** Main-only Restart queue installation before a candidate driver opens. */
  prepareRestartCandidate?: (runtime: AgentRuntime) => Promise<void>;
  /** Main-only scoped remote wake: authority for its first message, after creation. */
  beforeInput?: () => void;
  /** Told where the start ended up and whether it resumed, once the runtime has started (#4619). */
  onOutcome?: (outcome: SpawnOutcome) => void;
  /** Main-only: receives this exact launch attempt's resolved access, independent of SpawnOutcome (#5260). */
  onLaunchAccess?: (launchAccess: LaunchAccess) => void;
  /** Main-only: marks a safe-point Auto failover wake so saved CLI model/effort/context are not bled across providers (#4766). */
  autoFailoverSwitch?: boolean;
  /** Main-only: marks that helper Auto wake re-routing already ran for this launch (e.g. from start_helper or wake_helper). */
  helperRoutingResolved?: boolean;
}

/** Why a start that asked to resume began a new session instead (#4619). */
export type FreshStartReason = 'session_not_found' | 'session_quarantined' | 'session_in_removed_profile';

/** Where a start ended up, for a caller (wake_agent) to report. */
export interface SpawnOutcome {
  /**
   * `not_started`: spawnAgent returned without a running agent: its chat
   * start failed with no terminal fallback (`failure` says why), or the start
   * was cancelled by a stop or a newer start (#4619 review).
   */
  runtime: 'chat' | 'terminal' | 'headless' | 'not_started';
  /** Whether it continued the saved session. */
  resumed: boolean;
  /** Set when a resume was asked for and a new session started instead. */
  freshReason?: FreshStartReason;
  /** Set when the agent's runtime is chat but it opened in the terminal: why. */
  terminalFallback?: string;
  /** With `not_started`: why. */
  notStarted?: 'start_failed' | 'cancelled';
  /** With `start_failed`: the reason the agent shows, in the user's words. */
  failure?: string;
}

export function isHeadlessAgent(agentId: string): boolean {
  return headlessManager.isHeadless(agentId);
}

/**
 * Whether an agent currently has a live session in the main process — a PTY or
 * a headless run. Live sessions outlive the renderer window, so this is the
 * source of truth when a reopened window reconciles status (see
 * `getRunningAgentIds`).
 */
export function isAgentRunning(agentId: string): boolean {
  // A plain shell under the id is someone's terminal, not the agent running: the app never shows it as the agent's.
  return (ptyManager.isRunning(agentId) && !isShellSession(agentId)) || isHeadlessAgent(agentId) || isChatAgent(agentId);
}

/**
 * Whether an agent was told to stop and its PTY has not exited yet. Such an
 * agent still counts as running, but anything written to it is lost.
 */
export function isAgentStopping(agentId: string): boolean {
  return ptyManager.isStopping(agentId);
}

/**
 * Wait for an agent that is stopping to exit, and for the session id its exit
 * captures, so a wake right after resumes the right session. Resolves true
 * once the agent has no live session, false if it is still alive after the
 * kill timeout.
 */
export async function waitForAgentStopped(agentId: string): Promise<boolean> {
  if (ptyManager.isRunning(agentId)) {
    // Registered before the check below can yield, so the exit can't slip past.
    const exited = waitForAgentExit(agentId);
    await settleKill(agentId, exited);
  } else {
    // Exited already; its session capture may still be in flight.
    while (sessionCaptureFor(agentId)) await sessionCaptureFor(agentId);
  }
  return !isAgentRunning(agentId);
}

/**
 * Given a set of candidate agent IDs, return those with a live session. Used by
 * the renderer to reconcile durable-agent status on window reopen so genuinely
 * running agents don't briefly show as 'sleeping' until the next poll tick.
 */
export function getRunningAgentIds(agentIds: string[]): string[] {
  return agentIds.filter(isAgentRunning);
}

/** Spawns in progress; shutdown lets them settle before stopping runtimes (#2053). */
const inflightSpawns = new Map<Promise<void>, string>();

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

/** Includes launch preflights and PTY shells whose CLI launch command is still pending. */
export function isAgentStarting(agentId: string): boolean {
  return [...inflightSpawns.values()].includes(agentId) || ptyManager.hasPendingCommand?.(agentId) === true;
}

/** Resolves once every spawn in progress, including ones started meanwhile, has settled. */
export async function whenSpawnsSettled(): Promise<void> {
  while (inflightSpawns.size) await Promise.allSettled(inflightSpawns.keys());
}

/** Why a helper didn't start: without the bridge it couldn't report to its parent (#2610). */
function helperMcpError(err: unknown): Error {
  const detail = err instanceof Error ? err.message : String(err);
  return tagError(new Error(`This helper needs Clubhouse MCP to report to its orchestrator, and it couldn't be set up: ${detail}`), 'preflight_failed');
}

/**
 * The bridge always runs; this retries one that failed to start at app start.
 * A helper can't start without it (#2610).
 */
async function prepareMcpBridge(config: DurableAgentConfig | null | undefined): Promise<void> {
  ensureMcpBridge();
  if (!config?.parentAgentId) return;
  await waitMcpBridgeReady().catch((err: unknown) => { throw helperMcpError(err); });
}

/**
 * The launch access a helper may start with: `asked` (what the caller passed,
 * or the project's free-agent setting filled in for it), lowered to its
 * orchestrator's ceiling and the access start_helper asked for, ranked for
 * the CLI it really runs. Only ever lowers: a caller asking for less keeps it.
 *
 * Every wake goes through here, not only wake_helper: the sidebar, the
 * sleeping-agent view, the Helpers card, review, the plugin API and resume
 * pass no permission mode, so without this a helper started at Auto would
 * come back at the project's setting (possibly skip-all).
 *
 * The ceiling is the orchestrator's live level, read from the orchestrator's
 * own project, which may not be the helper's (#2513). An orchestrator that
 * isn't running (or can't be found or read) counts as standard, so a helper the user wakes
 * while its orchestrator sleeps starts at standard. That is deliberate. A
 * user can raise a chat helper afterwards from the chat level menu
 * (setUserLaunchAccess); a terminal (PTY) helper has no such path and stays
 * at its cap until it is restarted.
 */
async function capHelperLaunch(
  projectPath: string,
  agentId: string,
  helper: DurableAgentConfig & { parentAgentId: string },
  providerId: string,
  asked: AgentLaunchAccess,
): Promise<AgentLaunchAccess & { ceiling: AgentAccessLevel; ceilingAccess: AccessLevel }> {
  let cap: Pick<HelperLaunch, 'freeAgentMode' | 'permissionMode' | 'level' | 'access'>;
  let ceilingAccess: AccessLevel = 'ask';
  try {
    const parent = await findParent(projectPath, helper);
    if (!parent) throw new Error('Orchestrator not found');
    const resolved = await resolveHelperLaunchSettings(parent.projectPath, helper.parentAgentId, { helperProvider: providerId });
    cap = rankHelperLaunch(resolved, effectiveHelperRequestedAccess(helper), providerId);
    // The five-level ceiling (#3000): the orchestrator's live level, lowered to the helper's effective access ceiling (#5260).
    ceilingAccess = cap.access;
  } catch (err) {
    // telemetry-exempt: fails safe to standard and is logged; the spawn goes on.
    appLog('core:orchestration', 'warn', 'Could not resolve a helper\'s ceiling; starting it at standard', {
      meta: { agentId, orchestratorId: helper.parentAgentId, error: err instanceof Error ? err.message : String(err) },
    });
    cap = { ...launchAccessFor('standard'), level: 'standard', access: 'ask' };
  }
  const askedLevel = providerAccessLevel(providerId, asked);
  if (!isLowerAccess(cap.level, askedLevel)) return { ...asked, ceiling: cap.level, ceilingAccess };
  appLog('core:orchestration', 'info', 'Lowered a helper\'s launch access to its orchestrator\'s ceiling', {
    meta: { agentId, orchestratorId: helper.parentAgentId, asked: askedLevel, level: cap.level },
  });
  return { freeAgentMode: cap.freeAgentMode, permissionMode: cap.permissionMode, ceiling: cap.level, ceilingAccess };
}

/**
 * The Access a start uses (#2761). An explicit level wins. A legacy on/off
 * (the plugin API, an older phone, a restart entry from before #2761) keeps
 * the agent's saved level when it agrees, else maps with the old mode. A
 * durable agent otherwise starts at its saved level, and a quick agent at
 * Ask first, as with Free Agent Mode off.
 */
export function spawnAccess(
  params: Pick<SpawnAgentParams, 'access' | 'freeAgentMode' | 'permissionMode'>,
  config: { access?: unknown; freeAgentMode?: boolean } | null | undefined,
  legacyMode: FreeAgentPermissionMode,
): AccessLevel {
  if (isAccessLevel(params.access)) return params.access;
  const saved = config ? savedAccess(config, legacyMode) : 'ask';
  if (params.freeAgentMode === undefined) return saved;
  // A restart entry's mode is what the agent ran with; it wins over the saved level.
  if (params.freeAgentMode && params.permissionMode !== undefined) return accessFromLegacy(true, params.permissionMode);
  return accessForLegacyToggle(saved, params.freeAgentMode, legacyMode);
}

/** The agent is up: tell windows, and the app event bus (#2950). */
function announceAwake(agentId: string): void {
  noteAgentAwake(agentId);
  // Awake: an earlier sleep's reason no longer says why it isn't running (#5506).
  forgetLastSleepReason(agentId);
  broadcastToAllWindows(IPC.AGENT.AGENT_AWOKE, agentId);
  publishAppEvent({ type: 'agent.awake', agentId });
}

/** Shown when a wake asks to resume a quarantined session (#3240). */
export const RESUME_BLOCKED_NOTICE = "That session kept failing every turn, so it isn't resumed. A new session started instead.";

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
        throw tagError(new Error('Cannot verify the saved execution policy. Open this agent’s Settings and choose Restore saved backup, or repair .clubhouse/agents.json before starting it.'), 'preflight_failed');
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
        await spawnAgentInner(start, facts, quickRun);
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

/**
 * A Dispatcher start with the model prepareDispatcherSessionStart gave it:
 * Behavior's (#3045), or the user's pick (#3191), which names its provider
 * too. A start on another CLI than its record or its caller had drops the
 * session it would resume, which that CLI can't read (#2593); the record
 * already dropped it.
 */
export function withDispatcherStartModel(
  params: SpawnAgentParams,
  applied: { model: string; orchestrator?: OrchestratorId; providerChanged?: boolean } | null,
): SpawnAgentParams {
  if (!applied) return params;
  const next = { ...params, model: applied.model };
  if (!applied.orchestrator) return next;
  const otherCli = applied.providerChanged === true || (params.orchestrator !== undefined && params.orchestrator !== applied.orchestrator);
  return { ...next, orchestrator: applied.orchestrator, ...(otherCli && { resume: false, sessionId: undefined }) };
}

/**
 * Apply an opt-in durable-agent Auto routing selection on a fresh wake (#4766).
 * Only switches when `selection.action === 'switch'`; leaves `params` untouched
 * on `stay`, and clears any previous provider's model/effort when switching.
 */
export function withDurableAutoWakeSelection(
  params: SpawnAgentParams,
  selection: DurableAgentAutoSelectionResult,
): { params: SpawnAgentParams; autoSwitched: boolean } {
  if (selection.action !== 'switch') return { params, autoSwitched: false };
  const model = selection.model && selection.model !== 'default' ? selection.model : undefined;
  const effort = selection.effort || undefined;
  return {
    params: {
      ...params,
      orchestrator: selection.provider,
      model,
      effort,
      resume: false,
      sessionId: undefined,
    },
    autoSwitched: true,
  };
}

/**
 * Apply an Auto helper wake re-routing choice to spawn params.
 * Clears any previous CLI's resume session id when switching CLIs, while
 * preserving the wake's mission so the task is delivered on the new CLI.
 */
export function withHelperAutoWakeReroute(
  params: SpawnAgentParams,
  reroute: { provider: OrchestratorId; model?: string; effort?: string; cliChanged?: boolean },
): SpawnAgentParams {
  const model = reroute.model && reroute.model !== 'default' ? reroute.model : undefined;
  const effort = reroute.effort || undefined;
  return {
    ...params,
    orchestrator: reroute.provider,
    model,
    effort,
    ...(reroute.cliChanged && { resume: false, sessionId: undefined }),
  };
}

/**
 * The Dispatcher starts only while it is on. Every way of starting one comes
 * through here, so a wake from a view, a phone, a tool or an update resume is
 * refused alike.
 */
function assertDispatcherCanStart({ kind, projectPath }: SpawnAgentParams): void {
  if (kind !== 'durable' || !isDispatcherPath(projectPath)) return;
  if (dispatcherEnablement().enabled) return;
  throw tagError(new Error('The Dispatcher is turned off.'), 'preflight_failed');
}

/** The launch plan's Chat / CLI preference for a start on this CLI (#5462). `driver` is left out when there is none. */
function runtimePreference(providerId: string, agentOverride: AgentRuntimeMode | undefined): ResolvedRuntimeMode {
  const chatEnabled = isChatEnabled();
  // With no CLI named yet, the plan would take the app default's saved mode and driver.
  if (!providerId) return { mode: chatEnabled ? agentOverride ?? 'chat' : 'terminal' };
  const { mode, driver } = resolveLaunchPlan({ orchestrator: providerId, runtimeMode: agentOverride }, {
    request: { kind: 'durable', orchestrator: providerId },
    chatEnabled,
    providerRuntime: chatEnabled ? getChatRuntimeSettings() : {}, // Not read with Chat off.
    legacyPermissionMode: 'auto', // Only decides access, which isn't read here.
  }).runtime;
  return driver ? { mode, driver } : { mode };
}

async function spawnAgentInner(start: AgentStart, facts: SpawnFacts, quickRun?: QuickAgentRun): Promise<void> {
  const inParams = start.request;
  let recoveryAttempt: string | undefined;
  let params = inParams;
  // Why a requested resume became a new session, for the caller (#4619).
  let freshReason: FreshStartReason | undefined;
  const reportOutcome = (runtime: SpawnOutcome['runtime'], extra: { resumed?: boolean; terminalFallback?: string; notStarted?: SpawnOutcome['notStarted']; failure?: string } = {}) => {
    start.notStarted = runtime === 'not_started';
    const launchAccess: LaunchAccess | undefined = runtime !== 'not_started' && params.freeAgentMode !== undefined
      ? {
          freeAgentMode: params.freeAgentMode,
          ...(params.permissionMode !== undefined && { permissionMode: params.permissionMode }),
          ...(params.access !== undefined && { access: params.access }),
        }
      : undefined;
    try {
      inParams.onOutcome?.({
        runtime,
        resumed: runtime === 'not_started' ? false : extra.resumed ?? !!params.resume,
        ...(freshReason && { freshReason }),
        ...(extra.terminalFallback && { terminalFallback: extra.terminalFallback }),
        ...(extra.notStarted && { notStarted: extra.notStarted }),
        ...(extra.failure && { failure: extra.failure }),
      });
    } catch { /* telemetry-exempt: a report callback never affects the started runtime. */ }
    if (launchAccess) {
      try {
        inParams.onLaunchAccess?.(launchAccess);
      } catch { /* telemetry-exempt: a launch-access callback never affects the started runtime. */ }
    }
  };
  assertDispatcherCanStart(params);
  // Early in startup the shell environment may still be loading. Wait here,
  // ahead of the CLI lookups that would block on their own read (#1638).
  const envLoading = waitForShellEnvironment();
  if (envLoading) await envLoading;
  // An agent still being created has no worktree yet, and a failed one never
  // will (#2226): refuse before anything touches its folder.
  // Read once here; the managed delivery step below uses the same read.
  let firstConfig: DurableAgentConfig | null = null;
  if (params.kind === 'durable') {
    let creation: DurableAgentConfig['creation'];
    try {
      firstConfig = await getDurableConfig(params.projectPath, params.agentId, { forLaunch: true });
      if (firstConfig) validateStoredExecutionPolicy(firstConfig);
      creation = firstConfig?.creation;
    } catch (err) {
      appLog('core:agent', 'error', 'Could not verify the saved execution settings; refusing to start the agent', {
        meta: { agentId: params.agentId, error: err instanceof Error ? err.message : String(err) },
      });
      throw tagError(new Error('Cannot verify the saved execution policy. Open this agent’s Settings and choose Restore saved backup, or repair .clubhouse/agents.json before starting it.'), 'preflight_failed');
    }
    if (creation) {
      throw tagError(new Error(creation.state === 'creating'
        ? 'This agent is still being created. Start it once it is ready.'
        : `This agent could not be created: ${creation.reason ?? 'unknown reason'} Delete it and create it again.`), 'cwd_invalid');
    }
  }
  const installation = installationDelivery.plan(params.agentId, () => ({
    ...runtimePreference(params.orchestrator ?? firstConfig?.orchestrator ?? '', firstConfig?.runtimeMode),
    provider: params.orchestrator ?? firstConfig?.orchestrator, kind: params.kind, projectPath: params.projectPath,
    managed: !!firstConfig?.managed, resume: !!(params.resume || params.sessionId), headless: params.headless,
    switching: !!(params.autoFailoverSwitch || firstConfig?.providerTransition || firstConfig?.providerMove?.bootstrapPending
      || firstConfig?.autoRouting?.enabled || firstConfig?.routing?.mode === 'auto' || params.strictManagedDelivery),
  }));
  if (firstConfig?.providerTransition || (params.strictManagedDelivery && firstConfig?.managed)) assertManagedProviderPlatform();
  // Refuse strict resume before initialization, delivery, or any fallback can
  // discard the native pointer. A marked terminal additionally needs positive
  // evidence that its provider's native store still has that session.
  if (params.kind === 'durable' && params.resume && (params.strictResume || firstConfig?.providerTransition)) {
    const selected = await resolveOrchestrator(params.projectPath, params.orchestrator ?? firstConfig?.orchestrator);
    if (!params.sessionId || params.sessionId !== firstConfig?.lastSessionId
      || firstConfig?.quarantinedSessionIds?.includes(params.sessionId)
      || firstConfig?.sessionHistory?.find((session) => session.sessionId === params.sessionId)?.orchestrator !== selected.id) throw new AgentResumeError('resume_unverified');
    if (firstConfig.providerTransition) {
      const exists = isSessionCapable(selected) && selected.hasSession ? await selected.hasSession(params.sessionId).catch((): undefined => undefined) : undefined;
      if (exists !== true) throw new AgentResumeError('resume_unverified');
    }
  }
  let assertReadOnlyManaged: (() => void) | undefined;
  let strictManagedAtWake = false;
  let strictManagedSelectedProvider: OrchestratorId | undefined;
  if (firstConfig?.providerTransition || (params.strictManagedDelivery && firstConfig?.managed)) {
    if (params.systemPrompt || params.agentFile || params.agentSource || firstConfig?.agentFile || firstConfig?.agentSource) throw new MobileControlError('managed_delivery_unsupported');
    if ((params.model !== undefined && params.model !== firstConfig?.model)
      || (params.effort !== undefined && params.effort !== firstConfig?.effort)) throw new MobileControlError('managed_transition_stale');
    const selected = await resolveOrchestrator(params.projectPath, params.orchestrator ?? firstConfig?.orchestrator);
    if (firstConfig?.providerTransition) {
      const { peekCachedDurableConfig } = await import('./agent-config');
      assertReadOnlyManaged = await managedProviderStartGuard(params.projectPath, firstConfig, selected, params.cwd,
        () => peekCachedDurableConfig(params.projectPath, params.agentId));
      const beforeCreate = params.beforeCreate;
      params = { ...params, strictResume: params.resume === true || params.strictResume, beforeCreate: (runtime) => { assertReadOnlyManaged!(); beforeCreate?.(runtime); } };
      assertReadOnlyManaged();
    } else {
      const isolatedWorktree = !!firstConfig?.worktreePath
        && path.resolve(params.cwd) === path.resolve(firstConfig.worktreePath)
        && path.resolve(firstConfig.worktreePath) !== path.resolve(params.projectPath);
      const readOnlyExpected = !!firstConfig && usesReadOnlyManagedLane(firstConfig, selected);
      if (!isolatedWorktree || readOnlyExpected) throw new MobileControlError('managed_delivery_unsupported');
      strictManagedAtWake = true;
      strictManagedSelectedProvider = selected.id;
      params = { ...params, strictResume: params.resume === true || params.strictResume };
    }
  }
  if (firstConfig) {
    // A verified lifecycle may initialize healthy records; strict/passive reads never do.
    try {
      await initializeDurableProject(params.projectPath);
      const initialized = await getDurableConfig(params.projectPath, params.agentId, { forLaunch: true });
      if (!initialized) throw new Error('The saved agent identity changed during initialization. Reload it before starting.');
      firstConfig = initialized;
    } catch (err) {
      appLog('core:agent', 'error', 'Could not initialize verified agent settings', { meta: { agentId: params.agentId, error: err instanceof Error ? err.message : String(err) } });
      throw tagError(new Error('Cannot verify the saved execution policy. Open this agent’s Settings and choose Restore saved backup, or repair .clubhouse/agents.json before starting it.'), 'preflight_failed');
    }
  }
  if (params.kind === 'durable' && isDispatcherPath(params.projectPath)) {
    // Either of the Dispatcher's agents starts with its memory as it is now (#3036).
    // Loaded here: dispatcher-service imports this module.
    try {
      const { prepareDispatcherSessionStart } = await import('./dispatcher/dispatcher-service');
      // Its Behavior's model (#3045), or the model and provider chosen for it (#3191), win over what the caller last saw.
      const behaviorModel = await prepareDispatcherSessionStart(params.projectPath, params.agentId);
      params = withDispatcherStartModel(params, behaviorModel);
    } catch (err) {
      // telemetry-exempt: logged; it starts with the instructions file it already has
      appLog('core:agent', 'warn', 'Could not refresh the Dispatcher\'s instructions before its start', {
        meta: { agentId: params.agentId, error: err instanceof Error ? err.message : String(err) },
      });
    }
  }
  // Opt-in durable-agent Auto routing (#4766): runs only on fresh durable wakes
  // when explicitly enabled, never for helpers, Dispatcher, resumes, guarded v2
  // transitions, or pending providerMove bootstraps. Never mutates saved config.
  let durableAutoSwitched = params.autoFailoverSwitch === true;
  let freshAutoDecision: Extract<DurableAgentAutoSelectionResult, { action: 'switch' }> | undefined;
  let freshAutoFromProvider: OrchestratorId | null = null;
  const isFreshDurableAutoWake = params.kind === 'durable'
    && !params.autoFailoverSwitch
    && !!firstConfig
    && !isDispatcherPath(params.projectPath)
    && !firstConfig.parentAgentId
    && !firstConfig.providerTransition
    && !params.strictManagedDelivery
    && !firstConfig.providerMove?.bootstrapPending
    && !params.strictResume
    && (!params.resume || !params.sessionId)
    && (params.orchestrator === undefined || params.orchestrator === firstConfig.orchestrator)
    && firstConfig.autoRouting?.enabled === true
    && firstConfig.autoRouting.paused !== true;
  if (isFreshDurableAutoWake && firstConfig) {
    const currentResolved = await resolveOrchestrator(params.projectPath, params.orchestrator ?? firstConfig.orchestrator)
      .then((p) => p.id)
      .catch((): OrchestratorId | null => (params.orchestrator ?? firstConfig.orchestrator ?? null));
    const autoDecision = await resolveDurableAgentWakeProvider({
      agentId: params.agentId,
      projectPath: params.projectPath,
      config: firstConfig,
      currentProvider: currentResolved,
    });
    if (autoDecision.action === 'switch') {
      const applied = withDurableAutoWakeSelection(params, autoDecision);
      params = applied.params;
      durableAutoSwitched = applied.autoSwitched;
      freshAutoDecision = autoDecision;
      freshAutoFromProvider = currentResolved;
      if (currentResolved) {
        noteNextStartNotice(params.agentId, {
          level: 'info',
          code: 'auto_provider_switched',
          message: formatAutoSwitchNotice({
            fromProvider: currentResolved,
            toProvider: autoDecision.provider,
            reason: autoDecision.reason,
            safePoint: 'fresh_wake',
            bootstrapped: false,
          }),
        });
      }
      appLog('core:agent', 'info', 'Durable agent Auto routing selected provider on fresh wake', {
        meta: {
          agentId: params.agentId,
          fromProvider: currentResolved,
          toProvider: autoDecision.provider,
          level: autoDecision.level,
          reason: autoDecision.reason,
          policyVersion: autoDecision.policyVersion,
        },
      });
    }
  }
  // Auto-routed helpers re-evaluate Smart routing on wake when woken directly
  // (e.g. UI wake, wake_agent, Action) rather than through start_helper or wake_helper.
  let helperAutoSwitched = false;
  let helperCliChanged = false;
  let helperWakeDecisionId: string | undefined;
  let helperWakeProvider: OrchestratorId | undefined;
  let helperWakeSettled = false;
  const settleHelperWake = async (result: 'started' | 'spawn_failed' | 'cancelled', error?: unknown): Promise<void> => {
    if (!helperWakeDecisionId || helperWakeSettled) return;
    helperWakeSettled = true;
    try {
      const { settleAutoHelperWake } = await import('./clubhouse-mcp/tools/helper-tools');
      await settleAutoHelperWake({
        decisionId: helperWakeDecisionId,
        helperId: params.agentId,
        provider: helperWakeProvider,
        result,
        ...(error !== undefined && { error }),
      });
    } catch (err) {
      // telemetry-exempt: logged; settling a wake decision never replaces the spawn outcome.
      appLog('core:agent', 'warn', 'Could not settle Auto helper wake decision', {
        meta: { agentId: params.agentId, error: err instanceof Error ? err.message : String(err) },
      });
    }
  };
  const isAutoHelperWake = params.kind === 'durable'
    && !params.helperRoutingResolved
    && !params.autoFailoverSwitch
    && !isAgentRunning(params.agentId)
    && !isHelperSpawning(params.agentId)
    && !!firstConfig
    && !!firstConfig.parentAgentId
    && firstConfig.routing?.mode === 'auto'
    && !isDisposedAgent(firstConfig)
    && !firstConfig.providerTransition
    && !params.strictManagedDelivery
    && !params.strictResume
    && (params.orchestrator === undefined || params.orchestrator === firstConfig.orchestrator);
  if (isAutoHelperWake && firstConfig) {
    try {
      const parent = await findParent(params.projectPath, firstConfig);
      if (!parent) {
        appLog('core:agent', 'warn', 'Auto helper wake re-routing skipped: orchestrator not found; falling back to saved choice', {
          meta: { agentId: params.agentId, orchestratorId: firstConfig.parentAgentId },
        });
      } else {
        const { rerouteAutoHelperOnWake } = await import('./clubhouse-mcp/tools/helper-tools');
        const reroute = await rerouteAutoHelperOnWake({
          helperPath: params.projectPath,
          helper: firstConfig,
          parentProjectPath: parent.projectPath,
          parent: parent.config,
        });
        if (reroute.rerouted && reroute.provider) {
          params = withHelperAutoWakeReroute(params, {
            provider: reroute.provider,
            model: reroute.model,
            effort: reroute.effort,
            cliChanged: reroute.cliChanged,
          });
          helperAutoSwitched = true;
          helperCliChanged = reroute.cliChanged === true;
          helperWakeDecisionId = reroute.decisionId;
          helperWakeProvider = reroute.provider;
          firstConfig = {
            ...firstConfig,
            orchestrator: reroute.provider,
            model: reroute.model,
            effort: reroute.effort,
            ...(reroute.routing && { routing: reroute.routing }),
            ...(reroute.cliChanged && { lastSessionId: undefined, contextWindow: undefined }),
          };
        }
      }
    } catch (err) {
      // telemetry-exempt: logged; never fail a wake solely because re-routing failed.
      appLog('core:agent', 'warn', 'Auto helper wake re-routing failed; falling back to saved choice', {
        meta: { agentId: params.agentId, error: err instanceof Error ? err.message : String(err) },
      });
    }
  }
  let provider: OrchestratorProvider;
  let commandPrefix: string | undefined;
  try {
    provider = await tel.step('clubhouse.provider.resolve', () =>
      withErrorType('orchestrator_unknown', () => resolveOrchestrator(params.projectPath, params.orchestrator)),
    );
    facts.orchestrator = provider.id;
    if (providerDescriptor(provider.id)?.experimental && orchestratorSettings.isAntigravityHeldOff()) {
      throw tagError(new Error('Antigravity CLI is off. Turn it on in Settings > Agents & CLIs to start this agent.'), 'preflight_failed');
    }
    if (assertReadOnlyManaged && provider.id !== firstConfig?.providerTransition?.provider) throw new MobileControlError('managed_transition_stale');
    if (strictManagedAtWake && provider.id !== strictManagedSelectedProvider) throw new MobileControlError('managed_transition_stale');
    if (!params.orchestrator) {
      // An agent with no CLI of its own runs on its project's "Agents run on" (#2975).
      appLog('core:agent', 'info', 'Agent has no CLI of its own, so it starts on the project default', {
        meta: { agentId: params.agentId, providerId: provider.id, projectDefault: (await readProjectOrchestrator(params.projectPath)) ?? null },
      });
    }

    // Copilot discovers repository hooks in every runtime, even with the Clubhouse hook server off.
    if (providerDescriptor(provider.id)?.terminalOnlyHooks) await readCopilotHooksConfig(params.cwd);

    // Read project-level command prefix for shell environment setup
    commandPrefix = await resolveCommandPrefix(params.projectPath);
    if ((assertReadOnlyManaged || strictManagedAtWake) && commandPrefix) throw new MobileControlError('managed_delivery_unsupported');

    // Pre-flight: verify the orchestrator CLI is available before spawning.
    // This catches missing binaries and auth issues early with clear errors,
    // rather than letting the PTY start and exit immediately.
    await tel.step('clubhouse.provider.check_availability', async () => {
      const availability = await provider.checkAvailability();
      if (!availability.available) {
        const msg = availability.error || `${provider.displayName} CLI is not available`;
        appLog('core:agent', 'error', `Pre-flight check failed for ${provider.id}`, {
          meta: { agentId: params.agentId, error: msg },
        });
        throw tagError(new Error(msg), 'preflight_failed');
      }
    });
  } catch (err) {
    await settleHelperWake('spawn_failed', err);
    throw err;
  }

  const nextRegistration = { projectPath: params.projectPath, cwd: params.cwd, orchestrator: provider.id as OrchestratorId, runtime: 'pty' as const };
  const spawnRegistration = registerGroupWake(params.groupWakeRegistration, nextRegistration, () => {
    agentRegistry.register(params.agentId, nextRegistration);
    return agentRegistry.get(params.agentId)!;
  }, record => { if (agentRegistry.get(params.agentId) === record) agentRegistry.untrack(params.agentId); });
  let chatStartRuntime: AgentRuntime | undefined;
  const observeQuickRuntime = (isCurrent: () => boolean) => {
    if (quickRun) noteQuickAgentRuntime(quickRun, spawnRegistration, () => agentRegistry.get(params.agentId) === spawnRegistration && isCurrent());
  };

  try {
    if (installation) {
      const wrapper = await readLaunchWrapper(params.projectPath);
      installation.route(provider.id, runtimePreference(provider.id, firstConfig?.runtimeMode),
        !!(wrapper || commandPrefix || durableAutoSwitched || helperAutoSwitched));
    }
    if (strictManagedAtWake && await readLaunchWrapper(params.projectPath, { strict: true })) {
      throw new MobileControlError('managed_delivery_unsupported');
    }
    // Clean up stale JSON in TOML config files (e.g. Codex .codex/config.toml)
    // This handles files created before TOML-aware guards were added.
    if (provider.conventions.settingsFormat === 'toml' && !assertReadOnlyManaged) {
      try {
        await cleanupStaleJsonInTomlConfigs(params.cwd, provider.conventions);
        await stripLegacyClubhouseBridgeToml(params.cwd, provider.conventions);
        // Every Codex start, whatever the runtime or hook setting: hook entries an
        // older Clubhouse wrote, and a .codex folder that leaves empty (#1728).
        const hooksPath = isHookCapable(provider) && provider.buildHookArgs ? configPipeline.getHooksConfigPath(provider, params.cwd) : null;
        if (hooksPath) await configPipeline.stripClubhouseHooksFromFile(hooksPath);
      } catch (err) {
        appLog('core:agent', 'warn', 'TOML config cleanup failed, continuing spawn', {
          meta: { agentId: params.agentId, error: err instanceof Error ? err.message : String(err) },
        });
      }
    }

    // Clubhouse-managed agents (#2896): write the agent's setup into its folder
    // before every start. An agent that used Clubhouse Mode or a
    // persona switches to managed first, keeping what it has, and this start is
    // its first managed one (D59). A failed switch starts it as it is.
    if (params.kind === 'durable' && firstConfig && !firstConfig.managed) {
      const { migrateAtSpawn } = await import('./managed-agents/auto-migrate');
      const migrated = await migrateAtSpawn(params.projectPath, firstConfig);
      if (migrated) firstConfig = migrated;
    }
    if (params.kind === 'durable') {
      const config = firstConfig;
      if (config?.managed && !assertReadOnlyManaged) {
        try {
          const { deliverForSpawn } = await import('./managed-agents');
          await tel.step('clubhouse.agent.materialize', () =>
            withErrorType('materialize_failed', () => installation
              ? deliverForSpawn(params.projectPath, config, provider, installation)
              : deliverForSpawn(params.projectPath, config, provider)),
          );
        } catch (err) {
          const errorMessage = err instanceof Error ? err.message : String(err);
          // A refusal (#3792) or strict v2 managed delivery stops the start: the old files would be wrong, not just stale.
          const refused = !!installation || strictManagedAtWake || isManagedStartRefused(err);
          appLog('core:agent', 'warn', refused ? 'Managed setup delivery refused, not spawning' : 'Managed setup delivery failed, continuing spawn', {
            meta: { agentId: params.agentId, error: errorMessage },
          });
          broadcastToAllWindows(IPC.AGENT.AGENT_MATERIALIZATION_FAILED, params.agentId, errorMessage);
          if (refused) throw err;
        }
      } else if (config?.managed && assertReadOnlyManaged) {
        // Read-only managed transition lane skips delivery writes, but still enforces read-only native-input admission (#6004).
        const { inspectNativeInputs } = await import('./managed-agents/native-preflight');
        const { ManagedStartRefused } = await import('./managed-agents/start-refused');
        const preflight = await inspectNativeInputs(config.worktreePath || params.cwd, provider.id);
        if (preflight.findings.length > 0) {
          const refusal = new ManagedStartRefused(
            'native_input_unisolated',
            preflight.refusalMessage ?? 'Managed launch refused because unreviewed native executable inputs are present in the worktree.',
          );
          appLog('core:agent', 'warn', 'Managed read-only lane native preflight refused, not spawning', {
            meta: { agentId: params.agentId, provider: provider.id, findings: preflight.findings.length },
          });
          broadcastToAllWindows(IPC.AGENT.AGENT_MATERIALIZATION_FAILED, params.agentId, refusal.message);
          throw refusal;
        }
      }
    }

    // A quick agent built from a template (#2893, D25): its instructions lead
    // the system prompt. A template that can't be read fails the start, since
    // the person chose it.
    let quickManaged: QuickManagedLaunch | null = null;
    if (params.kind === 'quick' && params.managedTemplate) {
      const template = params.managedTemplate;
      const { quickLaunchFor } = await import('./managed-agents');
      quickManaged = await tel.step('clubhouse.agent.materialize', () =>
        withErrorType('materialize_failed', () => quickLaunchFor(params.projectPath, params.cwd, params.agentId, template, provider)),
      );
      const instructions = quickManaged.instructions;
      params = { ...params, systemPrompt: [instructions, params.systemPrompt].filter(Boolean).join('\n\n') };
    }

    const quickTools = params.kind === 'quick' ? provider.getDefaultPermissions('quick') : undefined;
    let allowedTools = params.allowedTools ?? quickTools;

    // Resolve launch wrapper config (if any)
    const wrapperConfig = await readLaunchWrapper(params.projectPath);
    if (installation && wrapperConfig) installation.refuse();
    if ((assertReadOnlyManaged || strictManagedAtWake) && wrapperConfig) throw new MobileControlError('managed_delivery_unsupported');
    let resolvedMcpIds: string[] = [];
    if (wrapperConfig) {
      if (params.kind === 'durable') {
        const config = await getDurableConfig(params.projectPath, params.agentId, { forLaunch: true });
        resolvedMcpIds = config?.mcpIds || await readDefaultMcps(params.projectPath);
      } else {
        resolvedMcpIds = await readDefaultMcps(params.projectPath);
      }
    }

    let resolvedMcpConfigs: Record<string, Record<string, string>> = {};
    if (wrapperConfig) {
      if (params.kind === 'durable') {
        const config = await getDurableConfig(params.projectPath, params.agentId, { forLaunch: true });
        resolvedMcpConfigs = config?.mcpConfigs || await readMcpConfigs(params.projectPath);
      } else {
        resolvedMcpConfigs = await readMcpConfigs(params.projectPath);
      }
    }

    // The old free agent permission mode, frozen since #2761: it turns a legacy
    // on/off into a level, and is what a CLI that reads it with Free Agent Mode
    // off (Copilot) still gets, so those start exactly as before.
    const projectMode = freeAgentSettings.getPermissionMode(params.projectPath);

    // For durable agents, fall back to stored config for flags that callers may
    // not pass (e.g. session resume after app update only carries a subset of
    // fields).  This ensures access, model and the agent file are
    // honoured even when the resume path doesn't explicitly provide them.
    let durableConfig: Awaited<ReturnType<typeof getDurableConfig>> | undefined;
    if (params.kind === 'durable') {
      try {
        durableConfig = await getDurableConfig(params.projectPath, params.agentId, { forLaunch: true });
        if (durableConfig) {
          validateStoredExecutionPolicy(durableConfig);
          if (params.resume || (params.sandbox === undefined && durableConfig.sandbox !== undefined)) params = { ...params, sandbox: durableConfig.sandbox };
          if (params.resume || (params.approvalPolicy === undefined && durableConfig.approvalPolicy !== undefined)) params = { ...params, approvalPolicy: durableConfig.approvalPolicy };
          if (!durableAutoSwitched && !helperAutoSwitched) {
            if (params.model === undefined && durableConfig.model) params = { ...params, model: durableConfig.model };
            if (isEffortValue(durableConfig.effort)) params = { ...params, effort: durableConfig.effort };
          }
          if (params.agentFile === undefined && durableConfig.agentFile) params = { ...params, agentFile: durableConfig.agentFile };
          if (params.agentSource === undefined && durableConfig.agentSource) params = { ...params, agentSource: durableConfig.agentSource };
        }
      } catch (err) {
        appLog('core:agent', 'error', 'Could not verify the saved execution settings; refusing to start the agent', {
          meta: { agentId: params.agentId, error: err instanceof Error ? err.message : String(err) },
        });
        throw tagError(new Error('Cannot verify the saved execution policy. Open this agent’s Settings and choose Restore saved backup, or repair .clubhouse/agents.json before starting it.'), 'preflight_failed');
      }
    }
    assertExecutionPolicy(provider.id, 'chat', params);
    // A failed read cannot prove that the agent has no saved restriction.
    // An agent saved before #2761 that nobody has given a level yet starts exactly
    // as before: below Free Agent Mode with the old mode, which Copilot reads,
    // and at any level the CLI took before. Everything else starts at its level:
    // below Free Agent Mode with the mode at auto, and clamped to the levels the
    // CLI has (below, once the runtime is known).
    const resolved = start.capture({
      config: durableConfig ? { access: durableConfig.access, freeAgentMode: durableConfig.freeAgentMode } : undefined,
      mode: projectMode, quickTools: quickTools ?? [], provider: provider.id, accessFor: spawnAccess,
    });
    const { legacyRecord } = resolved;
    let { access, launch } = resolved;
    // A disposed helper keeps its row but has no worktree to run in (#2224).
    if (isDisposedAgent(durableConfig)) {
      throw tagError(new Error(`${durableConfig?.name ?? 'This agent'} was deleted and can't be started`), 'preflight_failed');
    }
    // A helper never starts above its orchestrator's ceiling, whoever wakes it.
    if (params.kind === 'durable' && durableConfig?.parentAgentId) {
      const capped = await capHelperLaunch(params.projectPath, params.agentId, { ...durableConfig, parentAgentId: durableConfig.parentAgentId }, provider.id, launch);
      if (capped.freeAgentMode !== launch.freeAgentMode || capped.permissionMode !== launch.permissionMode) {
        // Only ever lower: a level below the cap (Plan) stays.
        access = lowerAccess(access, accessFromLegacy(capped.freeAgentMode, capped.permissionMode));
        launch = { freeAgentMode: capped.freeAgentMode, permissionMode: capped.permissionMode };
      }
      // Never above its orchestrator's five-level level, nor what start_helper asked (#3000).
      access = lowerAccess(access, capped.ceilingAccess);
      const parentPolicy = isAgentRunning(durableConfig.parentAgentId) ? agentRegistry.get(durableConfig.parentAgentId)?.launchCap : undefined;
      try {
        params = { ...params, ...helperExecutionPolicy(params, parentPolicy, capped.ceilingAccess) };
        assertExecutionPolicy(provider.id, 'chat', params);
      } catch (error) {
        throw tagError(error instanceof Error ? error : new Error(String(error)), 'preflight_failed');
      }
    }
    params = { ...params, access, freeAgentMode: launch.freeAgentMode, permissionMode: launch.permissionMode };
    const permissionMode = launch.permissionMode;
    // Every spawn retries a bridge that failed at app start; only a helper waits for it.
    await prepareMcpBridge(durableConfig);
    // The final launch access, the ceiling for this agent's helpers (#2228).
    // Every runtime below starts with exactly these values.
    agentRegistry.setLaunchCap(params.agentId, { freeAgentMode: launch.freeAgentMode, permissionMode, access,
      ...(params.sandbox && { sandbox: params.sandbox }), ...(params.approvalPolicy && { approvalPolicy: params.approvalPolicy }),
    });
    // A quick agent's default tools follow its level (#3007): at Plan or Ask first nothing that
    // edits or runs commands is pre-allowed, so the level picked is the level it gets. Copilot
    // runs a terminal quick agent one-shot (-p), where it can't ask: its defaults stay, as
    // they're the only way it gets anything done.
    const defaultQuickTools = params.kind === 'quick' && !params.allowedTools ? allowedTools : undefined;
    const filterQuickTools = (level: AccessLevel) => {
      if (defaultQuickTools && !providerDescriptor(provider.id)?.omitsQuickDefaultAllowedTools) allowedTools = quickToolsForAccess(defaultQuickTools, level);
    };
    filterQuickTools(access);
    // The orchestration tools are listed from this gate (#2228); set it before the MCP connects.
    if (params.kind === 'durable') await syncOrchestrationGate(params.projectPath, params.agentId);
    // Likewise the Dispatcher's tools (#2536), only for the Dispatcher.
    await syncDispatcherGate(params.projectPath, params.agentId);
    // Before the nonce, which the bridge needs, so no tool call can come first.
    // Its config was read above.
    if (params.kind !== 'durable') setMcpCallerQuick(params.agentId, params.projectPath);
    else setMcpCaller(params.agentId, params.projectPath, durableConfig);
    facts.model = params.model;
    if (params.kind === 'durable' && durableConfig?.contextWindow && !durableAutoSwitched && !helperCliChanged) {
      const { value, notice } = await contextWindowForLaunch(params.projectPath, provider.id, params.agentId, params.model, durableConfig.contextWindow);
      params = { ...params, contextWindow: value, contextWindowNotice: notice };
    }

    // The user woke it fresh although it has a session to resume.
    if (params.kind === 'durable' && !params.resume && durableConfig?.lastSessionId) {
      recordResumeOutcome(provider.id, params.agentId, 'fresh_user');
    }
    // A session that kept failing every turn (#3240) is never resumed, whichever wake path asked.
    if (params.kind === 'durable' && params.resume && params.sessionId && durableConfig?.quarantinedSessionIds?.includes(params.sessionId)) {
      if (params.strictResume) throw new AgentResumeError('resume_unverified');
      appLog('core:agent', 'warn', 'Not resuming a quarantined session; starting fresh', { meta: { agentId: params.agentId, sessionId: params.sessionId } });
      // Said in the new session's chat, or by the terminal's start below.
      noteNextStartNotice(params.agentId, { level: 'warn', code: 'resume_blocked', message: RESUME_BLOCKED_NOTICE });
      params = { ...params, resume: false, sessionId: undefined };
      freshReason = 'session_quarantined';
    }
    // A saved id the CLI's own store doesn't have (Codex agents saved made-up
    // ids before #2113, #2132), or another CLI's session (#2593; Claude Code has
    // no store check, so it would be asked and quit): start fresh instead of
    // resuming nothing.
    if (params.kind === 'durable' && params.resume && params.sessionId) {
      const madeBy = durableConfig?.sessionHistory?.find((s) => s.sessionId === params.sessionId)?.orchestrator;
      const differentCli = (!!madeBy && madeBy !== provider.id)
        || (!madeBy && !!durableConfig?.orchestrator && durableConfig.orchestrator !== provider.id);
      const exists = differentCli ? false
        : isSessionCapable(provider) && provider.hasSession ? await provider.hasSession(params.sessionId).catch((): undefined => undefined)
          : undefined;
      // A session a removed provider profile saved under its own config folder
      // (#2749): the CLI can't resume it from here, but it stays in history, and
      // resumes again if Clubhouse is started with that folder's variable set.
      const inRemovedProfile = exists !== true && !differentCli
        && await inRemovedProfileStore(provider, params.sessionId);
      if (params.strictResume && (exists === false || inRemovedProfile || madeBy !== provider.id)) throw new AgentResumeError('resume_unverified');
      if (inRemovedProfile) {
        appLog('core:agent', 'warn', 'Saved session is in a removed provider profile\'s store; starting fresh and keeping it in history', {
          meta: { agentId: params.agentId, sessionId: params.sessionId },
        });
        recordResumeOutcome(provider.id, params.agentId, 'fresh_not_found');
        params = { ...params, resume: false, sessionId: undefined };
        freshReason = 'session_in_removed_profile';
      } else if (exists === false) {
        appLog('core:agent', 'warn', 'Saved session is gone from the CLI store; starting fresh', {
          meta: { agentId: params.agentId, sessionId: params.sessionId },
        });
        await clearResume(params.projectPath, provider.id, params.agentId, params.sessionId, 'store_missing');
        recordResumeOutcome(provider.id, params.agentId, 'fresh_not_found');
        params = { ...params, resume: false, sessionId: undefined };
        freshReason = 'session_not_found';
      }
    }

    const spawnMode = headlessSettings.getSpawnMode(params.projectPath);

    // Chat runtime (experimental): durable agents whose provider is set to
    // Chat and has a registered driver. Falls through to the terminal otherwise.
    let chatStartMs: number | undefined;
    let chatStart: ChatStartResult;
    const chatFacts: ChatStartFacts = { attempts: [] };
    const chatContext = { orchestrator: facts.orchestrator, resume: !!params.resume };
    takeChatStartFailure(params.agentId);
    // A kill that never produced an exit (the agent wasn't running) mustn't label this run's.
    takeKillRequest(params.agentId);
    // The last sleep's reason describes the previous run, not this one: drop it
    // before the run can end and record its own (#2104).
    if (params.kind === 'durable' && durableConfig?.lastSleep && !params.strictResume) {
      try {
        await updateDurableConfig(params.projectPath, params.agentId, { lastSleep: null });
      } catch (err) {
        // telemetry-exempt: a stale reason on the card is cosmetic; the wake goes on.
        appLog('core:agent', 'warn', 'Failed to clear the last sleep reason', {
          meta: { agentId: params.agentId, error: err instanceof Error ? err.message : String(err) },
        });
      }
    }
    // Again here and before each runtime start below: a spawn can pass the
    // entry check, then reach its runtime after shutdown began (#2053), or
    // after the Dispatcher was turned off while it prepared (#3110).
    assertLaunchesOpen();
    assertDispatcherCanStart(params);
    // The Dispatcher acts through the Clubhouse MCP, never by driving the app's windows (#3185).
    const desktopControlOff = isDispatcherPath(params.projectPath) ? provider.desktopControlOffArgs?.() ?? [] : [];
    // Helpers report with message_parent and the Dispatcher delegates through Clubhouse: the CLI's own
    // sub-agents would reach no one in Clubhouse, or run outside its grants (#3781).
    const nativeSubagentsOff = isDispatcherPath(params.projectPath) || !!(params.parentAgentId || durableConfig?.parentAgentId);
    const launchExtraArgs = [...desktopControlOff, ...(nativeSubagentsOff ? provider.nativeSubagentsOffArgs?.() ?? [] : [])];
    // The Dispatcher's own internal tools skip the CLI's check; Clubhouse's grants still apply (#3578, #5929).
    // Each role checks its folder and its agent id both, as the gate checked above: no other agent in either folder gets them.
    const preapprovedClubhouseTools = preapprovedClubhouseToolsFor(
      params.kind,
      isDispatcherChatPath(params.projectPath) && isTrackedDispatcherChat(params.agentId),
      isDispatcherCoordinatorPath(params.projectPath) && isDispatcherAgent(params.agentId),
    );
    if (preapprovedClubhouseTools && providerDescriptor(provider.id)?.supportsPreapprovedClubhouseTools) {
      allowedTools = [...(allowedTools ?? []), ...preapprovedClubhouseTools.map((tool) => `${claudeMcpToolPrefix('clubhouse')}${tool}`)];
    }
    // The Dispatcher sees every tool it holds, up to 120; Copilot's tool search hides ones already loaded (#3615).
    const loadAllTools = loadsAllToolsUpFront(params.kind, isDispatcherPath(params.projectPath));
    const startChat = async (p: SpawnAgentParams): Promise<ChatStartResult> => {
      try {
        const result = await withErrorType('chat_start_failed', () => tryStartChatAgent({
          agentId: p.agentId,
          ...(installation && { installation }),
          projectPath: p.projectPath,
          cwd: p.cwd,
          kind: p.kind,
          model: p.model,
          contextWindow: p.contextWindow,
          contextWindowNotice: p.contextWindowNotice,
          effort: p.effort,
          mission: p.mission,
          missionRouted: p.missionRouted,
          systemPrompt: p.systemPrompt,
          freeAgentMode: p.freeAgentMode,
          permissionMode,
          access: p.access,
          ...(p.sandbox && { sandbox: p.sandbox }),
          ...(p.approvalPolicy && { approvalPolicy: p.approvalPolicy }),
          resume: p.resume,
          strictResume: p.strictResume,
          ...(strictManagedAtWake && { strictManagedMcp: true }),
          sessionId: p.sessionId,
          interactive: p.interactive,
          ...(launchExtraArgs.length > 0 && { extraArgs: launchExtraArgs }),
          ...(preapprovedClubhouseTools && { preapprovedClubhouseTools }),
          ...(loadAllTools && { loadAllTools }),
          beforeCreate: p.beforeCreate,
          prepareRestartCandidate: p.prepareRestartCandidate,
          observeCandidate: runtime => { chatStartRuntime = runtime; },
          ...(p.beforeInput && { beforeInput: p.beforeInput }),
          ...(quickRun && { observeStarted: (runtime: NonNullable<ReturnType<typeof getAgentRuntime>>) => observeQuickRuntime(() => getAgentRuntime(p.agentId) === runtime) }),
        }, provider, commandPrefix, durableConfig, () => { chatStartMs = Date.now(); }, chatFacts));
        recordChatStart(chatStartMs, result, chatFacts, result === 'failed' ? { ...chatContext, noTerminalFallback: true } : chatContext);
        return result;
      } catch (err) {
        recordChatStart(chatStartMs, 'failed', chatFacts, chatContext);
        throw err;
      }
    };
    chatStart = await startChat(params);
    if (installation && chatStart === 'terminal') installation.refuse();

    // Chat couldn't resume because the session is gone: don't let anything
    // retry the same dead id (#2086). The chat runtime still works, so start a
    // fresh chat session before falling back to a fresh terminal. Without this,
    // waking a chat agent whose session expired (from the app or a phone)
    // silently lands it in the terminal.
    if (chatStart !== 'chat' && chatStart !== 'cancelled') {
      const chatFailure = takeChatStartFailure(params.agentId);
      if (params.strictResume && params.resume && runtimePreference(provider.id, durableConfig?.runtimeMode).mode === 'chat') throw new AgentResumeError('resume_failed');
      if (params.kind === 'durable' && params.resume && params.sessionId && isSessionNotFound(chatFailure)) {
        await clearResume(params.projectPath, provider.id, params.agentId, params.sessionId, 'chat_not_found');
        params = { ...params, resume: false, sessionId: undefined };
        freshReason = 'session_not_found';
        assertLaunchesOpen();
        assertDispatcherCanStart(params);
        chatStart = await startChat(params);
        recordResumeOutcome(provider.id, params.agentId, 'fresh_not_found', chatStart === 'chat' ? 'chat' : 'pty');
      }
    }
    // Killed, or replaced by a newer start for this agent: that one owns the
    // agent now, so this spawn opens nothing (in particular no terminal).
    if (chatStart === 'cancelled') {
      await settleHelperWake('cancelled');
      reportOutcome('not_started', { notStarted: 'cancelled' });
      return;
    }
    if (chatStart === 'failed') {
      // No terminal (#3785): the agent shows why chat didn't start, its
      // composer keeps what was typed, and the person picks Retry or the terminal.
      await settleHelperWake('spawn_failed', new Error(chatFacts.failure ?? "Chat didn't start."));
      untrackAgent(params.agentId);
      broadcastAgentExit(params.agentId, 1);
      announceChatStartFailure(params.agentId, chatFacts, params);
      reportOutcome('not_started', { notStarted: 'start_failed', failure: chatFacts.failure ?? "Chat didn't start." });
      if (strictManagedAtWake) throw new MobileControlError('chat_start_failed');
      return;
    }
    if (chatStart === 'chat') {
      await settleHelperWake('started');
      if (durableAutoSwitched && !params.autoFailoverSwitch) noteDurableAgentAutoSwitch(params.agentId);
      if (freshAutoDecision) {
        durableAgentAutoSwitched({
          fromProvider: freshAutoFromProvider,
          toProvider: freshAutoDecision.provider,
          reason: freshAutoDecision.reason,
          safePoint: 'fresh_wake',
          level: freshAutoDecision.level,
          outcome: 'switched',
          policyVersion: freshAutoDecision.policyVersion,
        });
      }
      facts.runtime = 'chat';
      announceAwake(params.agentId);
      // A driver that opened a new session although a resume was asked for didn't resume.
      reportOutcome('chat', { resumed: !!params.resume && chatFacts.resumeHonored !== false });
      return;
    }
    if (strictManagedAtWake && runtimePreference(provider.id, durableConfig?.runtimeMode).mode === 'chat') {
      throw new MobileControlError('managed_delivery_unsupported');
    }
    // Its runtime is chat, but chat didn't take it: say why with the terminal start (#4619).
    const terminalFallback = params.kind === 'durable' && runtimePreference(provider.id, durableConfig?.runtimeMode).mode === 'chat'
      ? chatFacts.terminalReason ?? chatFacts.reason ?? 'chat did not start'
      : undefined;

    recoveryAttempt = getProviderRecovery(params.agentId)?.attemptId;

    // Try headless path for quick agents when enabled
    const unattended = params.kind === 'quick' && !!params.headless && !params.interactive;
    if ((spawnMode === 'headless' || unattended) && params.kind === 'quick' && !params.interactive && isHeadlessCapable(provider)) {
      const headlessResult = await provider.buildHeadlessCommand({
        cwd: params.cwd,
        model: params.model,
        mission: params.mission,
        systemPrompt: params.systemPrompt,
        allowedTools,
        agentId: params.agentId,
        noSessionPersistence: provider.getCapabilities().headlessSessionPersistence !== 'native-only',
        ...(provider.getCapabilities().headlessClubhouseTools === false && {
          requiresClubhouseTools: params.requiresClubhouseTools !== false || !!params.parentAgentId || !!durableConfig?.parentAgentId,
        }),
        freeAgentMode: params.freeAgentMode,
        // A headless run can't ask, so it runs on its own: below Full access at
        // Auto, where a check decides, never skipping every prompt (#2761).
        permissionMode: legacyLaunchFor(params.access ?? 'auto').permissionMode,
        access: params.access,
        ...(params.sandbox && { sandbox: params.sandbox }),
        ...(params.approvalPolicy && { approvalPolicy: params.approvalPolicy }),
        ...(nativeSubagentsOff && { noNativeSubagents: true }),
      });

      if (headlessResult) {
        agentRegistry.setRuntime(params.agentId, 'headless');
        facts.runtime = 'headless';
        // Apply launch wrapper transform if configured and validation passes.
        // Plugin-enabled lookup is treated as always-true: plugins live renderer-side,
        // main has no real-time view. Binary-on-PATH check still catches the common case.
        let { binary: headlessBin, args: headlessArgs } = headlessResult;
        // Providers with confirmed headless MCP get the bridge as a terminal
        // quick agent does: in the folder's MCP config (snapshot
        // first, restored on exit), which Claude reads, and in the launch flags
        // for CLIs that take MCP servers only that way (Codex, Copilot).
        const mcpPort = provider.getCapabilities().headlessClubhouseTools === false ? 0 : await waitMcpBridgeReady().catch(() => 0);
        if (providerDescriptor(provider.id)?.managedMcpMergeModel === 'shared_user_file') await refuseAntigravityMcpCollisions(params.projectPath, undefined, null);
        // Not for a TOML CLI (Codex): the launch flags below are its only path (#1728).
        if (mcpPort > 0 && provider.conventions.settingsFormat !== 'toml') {
          const mcpConfigPath = path.join(params.cwd, provider.conventions.mcpConfigFile || '.mcp.json');
          await configPipeline.snapshotFile(params.agentId, mcpConfigPath);
          await tel.step('clubhouse.mcp.inject', () => injectClubhouseMcp(params.cwd, params.agentId, mcpPort, provider.conventions)).catch((err) => {
            // Antigravity refused its config (#3793): launching would run an unintended MCP setup.
            if (err instanceof AntigravityMcpConfigError) throw err;
            appLog('core:mcp', 'warn', 'MCP bridge injection skipped', {
              meta: { agentId: params.agentId, error: err instanceof Error ? err.message : String(err) },
            });
          });
        }
        // A quick agent's template servers (D25) and the bridge, as the terminal path
        // passes them. Only CLIs with launch flags have template servers here
        // (quickLaunchFor empties them otherwise), and their headless commands take
        // options after the prompt.
        if (provider.buildMcpArgs) {
          const { buildClubhouseMcpDef } = await import('./clubhouse-mcp/injection');
          const servers = {
            ...quickManaged?.servers,
            // The bridge is last so a template server of the same name can't shadow it.
            ...(mcpPort > 0 ? { clubhouse: buildClubhouseMcpDef(mcpPort, params.agentId) } : {}),
          };
          if (Object.keys(servers).length > 0) {
            headlessArgs = [...headlessArgs, ...provider.buildMcpArgs(servers, (message) => {
              broadcastToAllWindows(IPC.AGENT.AGENT_MATERIALIZATION_FAILED, params.agentId, message);
            })];
          }
        }
        let wrapperApplied = false;
        if (wrapperConfig) {
          const v = validateWrapperConfig(wrapperConfig, provider.id, { isPluginEnabled: () => true });
          if (v.ok === false) {
            appLog('core:agent', 'warn', `Skipping wrapper: ${v.reason}`, { meta: { agentId: params.agentId } });
          } else {
            const wrapped = applyLaunchWrapper(wrapperConfig, provider.id, headlessBin, headlessArgs, resolvedMcpIds, resolvedMcpConfigs);
            headlessBin = wrapped.binary;
            headlessArgs = wrapped.args;
            wrapperApplied = true;
          }
        }
        facts.wrapperApplied = wrapperApplied;
        // Its own nonce and identity, as a terminal quick agent gets: headless
        // Claude reads the worktree's MCP config (the parent's, for a quick
        // agent), and the bridge there takes both from this env (#2222).
        const nonce = randomUUID();
        agentRegistry.setNonce(params.agentId, nonce);
        const spawnEnv: Record<string, string> = {
          ...headlessResult.env,
          ...(wrapperApplied ? wrapperConfig?.env : undefined),
          CLUBHOUSE_AGENT_ID: params.agentId,
          CLUBHOUSE_HOOK_NONCE: nonce,
          ...hookPortEnv(),
          ...(mcpPort > 0 ? { CLUBHOUSE_MCP_PORT: String(mcpPort) } : {}),
        };
        // No bridge here: never point the agent at a port from its base env (#2620).
        if (mcpPort <= 0) delete spawnEnv.CLUBHOUSE_MCP_PORT;
        noteSpawnKind(params.agentId, params.kind);
        assertLaunchesOpen();
        await tel.step('clubhouse.headless.spawn', () => outsideRemoteManagementCall(() => headlessManager.spawnHeadless(
          params.agentId,
          params.cwd,
          headlessBin,
          headlessArgs,
          spawnEnv,
          headlessResult.outputKind || 'stream-json',
          (exitAgentId) => outsideRemoteManagementCall(() => {
            configPipeline.restoreForAgent(exitAgentId);
            if (params.kind !== 'durable') bindingManager.unbindAgent(exitAgentId);
            untrackAgent(exitAgentId);
            takeKillRequest(exitAgentId);
          }),
          commandPrefix,
          headlessResult.createEventNormalizer,
          // The caller's fence, after the spawn's own awaits and just before the process starts (#3613).
          params.beforeCreate,
          quickRun ? observeQuickRuntime : undefined,
          { provider: provider.id, ...(params.model && { model: params.model }), ...(params.effort && { effort: params.effort }),
            ...(headlessResult.processGroup && { processGroup: true }),
            ...(headlessResult.requireSuccessfulResult && { requireSuccessfulResult: true }) },
        )));
        facts.noPid = !headlessManager.hasPid(params.agentId);
        announceAwake(params.agentId);
        reportOutcome('headless');
        return;
      }
    }

    if (unattended) {
      throw new Error(`${provider.displayName} can’t run without a window, so this quick agent can’t start unattended.`);
    }

    // Fall back to PTY mode
    facts.runtime = 'pty';
    // A terminal agent starts at the nearest level its CLI has a start flag for (#2761).
    if (!legacyRecord && params.access) {
      const startable = startableAccess(params.access, provider.id, 'terminal');
      // A helper never starts above its ceiling (#3000): a CLI with no start mode at or under it
      // (Plan, on Codex or Copilot in a terminal) can't run it, rather than run it at Ask first.
      if (durableConfig?.parentAgentId && ACCESS_LEVELS.indexOf(startable) > ACCESS_LEVELS.indexOf(params.access)) {
        throw tagError(new Error(`${provider.displayName} can't start at ${accessLabel(params.access)} in a terminal, and this helper can't go higher. Start it in chat, or on a CLI with that level.`), 'preflight_failed');
      }
      if (startable !== params.access) {
        const lowered = legacyLaunchFor(startable, 'auto');
        appLog('core:agent', 'info', 'Started a terminal agent at the nearest level its CLI has', {
          meta: { agentId: params.agentId, provider: provider.id, saved: params.access, level: startable },
        });
        params = { ...params, access: startable, freeAgentMode: lowered.freeAgentMode, permissionMode: lowered.permissionMode };
        // The tools follow the level it really starts at.
        filterQuickTools(startable);
        agentRegistry.reportLaunchAccess(params.agentId, { ...lowered, access: startable });
      }
    }
    await spawnPtyAgent(nativeSubagentsOff ? { ...params, nativeSubagentsOff } : params, provider, allowedTools, commandPrefix, wrapperConfig, resolvedMcpIds, resolvedMcpConfigs, facts, quickManaged,
      quickRun ? (identity) => observeQuickRuntime(() => !!identity && ptyManager.processIdentity(params.agentId) === identity) : undefined, recoveryAttempt);
    if (durableAutoSwitched && !params.autoFailoverSwitch) noteDurableAgentAutoSwitch(params.agentId);
    if (freshAutoDecision) {
      durableAgentAutoSwitched({
        fromProvider: freshAutoFromProvider,
        toProvider: freshAutoDecision.provider,
        reason: freshAutoDecision.reason,
        safePoint: 'fresh_wake',
        level: freshAutoDecision.level,
        outcome: 'switched',
        policyVersion: freshAutoDecision.policyVersion,
      });
    }
    await settleHelperWake('started');
    announceAwake(params.agentId);
    reportOutcome('terminal', { ...(terminalFallback && { terminalFallback }) });
  } catch (err) {
    if ((err as { code?: unknown })?.code === 'chat_input_outcome_unknown') {
      await settleHelperWake('cancelled', err);
      if (chatStartRuntime && getAgentRuntime(params.agentId) === chatStartRuntime && !chatStartRuntime.isRunning()) untrackAgent(params.agentId);
      throw err;
    }
    await settleHelperWake('spawn_failed', err);
    if (recoveryAttempt && agentRegistry.get(params.agentId) === spawnRegistration) noteProviderRecovery(params.agentId, recoveryAttempt, ptyManager.isRunning(params.agentId) ? 'terminal_ready' : 'terminal_failed');
    if (!params.beforeCreate || (agentRegistry.get(params.agentId) === spawnRegistration
      && !isAgentRunning(params.agentId) && getAgentRuntime(params.agentId)?.kind !== 'chat')) untrackAgent(params.agentId);
    throw err;
  }
}

/**
 * A managed agent starting in the terminal: its MCP servers whose variables
 * aren't set in the environment the CLI gets (the shell's plus Clubhouse's)
 * won't start. Say which by name in the terminal's setup notice, and keep them
 * for Details (D95). Never fails the start.
 */
async function noteTerminalMcpProblems(projectPath: string, agentId: string, config: DurableAgentConfig, spawnEnv: Record<string, string>, commandPrefix?: string): Promise<void> {
  try {
    // A command prefix (such as `source .env`) runs before the CLI and can set them: nothing to say then.
    if (commandPrefix) { (await import('./managed-agents')).recordMcpStartProblems(agentId, []); return; }
    const { resolveProjectMcpServers } = await import('./agent-mcp-servers');
    const { missingEnvNotice, missingMcpEnv } = await import('../../shared/mcp-start-problems');
    const { getShellEnvironment } = await import('../util/shell');
    const problems = missingMcpEnv(await resolveProjectMcpServers(projectPath, config), { ...getShellEnvironment(), ...spawnEnv });
    (await import('./managed-agents')).recordMcpStartProblems(agentId, problems);
    for (const problem of problems) broadcastToAllWindows(IPC.AGENT.AGENT_MATERIALIZATION_FAILED, agentId, missingEnvNotice(problem));
  } catch (err) {
    // telemetry-exempt: a hint only; the CLI reports the server's own failure
    appLog('core:agent', 'warn', 'Could not check managed MCP server variables', { meta: { agentId, error: err instanceof Error ? err.message : String(err) } });
  }
}

/**
 * Antigravity runs whichever server already holds a name, so a `clubhouse`
 * server in the project's list or the person's global config refuses the
 * start before anything is written (#3793).
 */
async function refuseAntigravityMcpCollisions(
  projectPath: string,
  durableConfig: DurableAgentConfig | null | undefined,
  quickManaged: QuickManagedLaunch | null,
): Promise<void> {
  const { resolveProjectMcpServers } = await import('./agent-mcp-servers');
  const projectServers = quickManaged ? quickManaged.servers : await resolveProjectMcpServers(projectPath, durableConfig ?? undefined);
  const check = await checkClubhouseCollisions({ projectServers });
  if (check.ok === false) throw new AntigravityMcpConfigError(check.code, check.reason);
}

/**
 * An Antigravity terminal counts as having the Clubhouse MCP only once the
 * bridge authenticated with this launch's nonce (#3793). If it doesn't in
 * time, the run is stopped with the reason; a newer run (new nonce) is left alone.
 */
async function enforceAntigravityBridgeIdentity(agentId: string, nonce: string, launchedAt: number): Promise<void> {
  const result = await awaitAuthenticatedBridge({ agentId, expectedNonce: nonce, launchedAt, deadlineMs: ANTIGRAVITY_BRIDGE_AUTH_DEADLINE_MS }, {
    getAgentNonce: (id) => agentRegistry.get(id)?.nonce,
    getCurrentAgentConnection,
    onAgentMcpConnected,
    onAuthChange: (listener) => agentRegistry.onAuthChange(listener),
  });
  if (result.ok === true || result.reason === 'nonce_changed' || agentRegistry.get(agentId)?.nonce !== nonce) return;
  appLog('core:mcp', 'warn', 'Antigravity bridge did not authenticate; stopping the run', { meta: { agentId, reason: result.reason } });
  broadcastToAllWindows(IPC.AGENT.AGENT_MATERIALIZATION_FAILED, agentId, FENCE_REASONS[result.reason]);
  ptyManager.kill(agentId);
}

async function spawnPtyAgent(
  params: SpawnAgentParams,
  provider: OrchestratorProvider,
  allowedTools: string[] | undefined,
  commandPrefix?: string,
  wrapperConfig?: LaunchWrapperConfig,
  mcpIds?: string[],
  mcpConfigs?: Record<string, Record<string, string>>,
  facts: SpawnFacts = {},
  quickManaged: QuickManagedLaunch | null = null,
  observeCreated?: (identity: string) => void,
  recoveryAttempt?: string,
): Promise<void> {
  const recoveryRegistration = agentRegistry.get(params.agentId);
  const reportRecovery = (state: import('../../shared/provider-recovery').ProviderRecovery['state']) => {
    if (recoveryAttempt && agentRegistry.get(params.agentId) === recoveryRegistration) noteProviderRecovery(params.agentId, recoveryAttempt, state);
  };
  const nonce = randomUUID();
  agentRegistry.setNonce(params.agentId, nonce);

  // Snapshot hooks config before writing so we can restore on exit
  const hookConfigPath = configPipeline.getHooksConfigPath(provider, params.cwd);
  // Hooks that go in as launch flags (Codex) leave no file to restore, and a
  // snapshot would put back the old entries writeHooksConfig strips.
  if (hookConfigPath && !(isHookCapable(provider) && provider.buildHookArgs)) {
    await configPipeline.snapshotFile(params.agentId, hookConfigPath);
  }

  // Snapshot MCP config before injection so we can restore on exit.
  // The Clubhouse MCP always runs, so every agent gets the bridge.
  const mcpJsonPath = path.join(params.cwd, provider.conventions.mcpConfigFile || '.mcp.json');
  // Reused below to resolve the project's MCP servers with agent-scoped
  // wildcards applied — fetch it once.
  let durableConfig: Awaited<ReturnType<typeof getDurableConfig>> | undefined;
  if (params.kind === 'durable') {
    try {
      durableConfig = await getDurableConfig(params.projectPath, params.agentId, { forLaunch: true });
    } catch (err) {
      appLog('core:agent', 'error', 'Could not verify saved execution settings during terminal preparation', {
        meta: { agentId: params.agentId, error: err instanceof Error ? err.message : String(err) },
      });
      throw tagError(new Error('Cannot verify the saved execution policy. Open this agent’s Settings and choose Restore saved backup, or repair .clubhouse/agents.json before starting it.'), 'preflight_failed');
    }
  }
  // A TOML CLI (Codex) takes the bridge only as launch flags (buildMcpArgs),
  // as in chat. Writing it into .codex/config.toml too only made a folder
  // Codex asks the user to trust (#1728).
  const injectMcpFile = provider.conventions.settingsFormat !== 'toml';
  if (providerDescriptor(provider.id)?.managedMcpMergeModel === 'shared_user_file') {
    await refuseAntigravityMcpCollisions(params.projectPath, durableConfig, quickManaged).catch(async (err) => {
      // Release the hooks snapshot taken above without a cleanup write: nothing was written yet.
      if (hookConfigPath) await configPipeline.preserveUnchangedSnapshot(hookConfigPath);
      await configPipeline.restoreForAgent(params.agentId);
      throw err;
    });
  }
  if (injectMcpFile) {
    await configPipeline.snapshotFile(params.agentId, mcpJsonPath);
  }

  // Resolve the free-agent permission mode (auto vs skip-all) from settings,
  // but honour an explicit override (e.g. from session resume)
  const permissionMode = params.permissionMode ?? freeAgentSettings.getPermissionMode(params.projectPath);

  // Run hook server setup, MCP bridge setup, and command building in parallel.
  let mcpPort = 0;
  // Whether this run was given the Clubhouse MCP: a CLI that was, and never
  // connected before exiting with an error, never started (#4619).
  let bridgeOffered = false;
  let hookArgs: string[] = [];
  const [, , spawnCmd] = await tel.step('clubhouse.agent.prepare_pty', () => Promise.all([
    waitHookServerReady().then((port) => tel.step('clubhouse.hooks.configure', async () => {
      // Inject Clubhouse hooks only when the provider supports them AND the
      // user has opted this orchestrator into the hook server (app-level).
      // Default: on for Claude Code, off for every other orchestrator.
      facts.hooksEnabled = false;
      // An unmanaged agent with Clubhouse features off (#2893) is a plain CLI: no Clubhouse hooks.
      if (durableConfig?.clubhouseFeatures !== false && isHookCapable(provider) && orchestratorSettings.isHookServerEnabled(provider.id)) {
        facts.hooksEnabled = true;
        const hookUrl = `http://127.0.0.1:${port}/hook`;
        await provider.writeHooksConfig(params.cwd, hookUrl);
        hookArgs = provider.buildHookArgs?.(hookUrl) ?? [];
      }
    })),
    waitMcpBridgeReady().then((port) => tel.step('clubhouse.mcp.inject', async () => {
      mcpPort = port;
      if (injectMcpFile) await injectClubhouseMcp(params.cwd, params.agentId, port, provider.conventions);
      bridgeOffered = port > 0;
    })).catch((err) => {
      // Antigravity refused its config (#3793): launching would run an unintended MCP setup.
      if (err instanceof AntigravityMcpConfigError) throw err;
      // A helper without the bridge couldn't report to its parent, so it doesn't start (#2610).
      if (durableConfig?.parentAgentId) throw helperMcpError(err);
      appLog('core:mcp', 'warn', 'MCP bridge injection skipped', {
        meta: { agentId: params.agentId, error: err instanceof Error ? err.message : String(err) },
      });
    }),
    tel.step('clubhouse.provider.build_command', () => provider.buildSpawnCommand({
      cwd: params.cwd,
      model: params.model,
      contextWindow: params.contextWindow,
      effort: params.effort,
      mission: params.mission,
      systemPrompt: params.systemPrompt,
      allowedTools,
      agentId: params.agentId,
      freeAgentMode: params.freeAgentMode,
      permissionMode,
      access: params.access,
      ...(params.sandbox && { sandbox: params.sandbox }),
      ...(params.approvalPolicy && { approvalPolicy: params.approvalPolicy }),
      resume: params.resume,
      sessionId: params.sessionId,
      agentFile: params.agentFile,
      agentSource: params.agentSource ? expandHome(params.agentSource) : undefined,
      // A quick agent someone follows (a phone start, an action below Auto) runs as a session it can ask in, not one-shot.
      interactive: params.kind === 'durable' || !!params.interactive,
      ...(isDispatcherPath(params.projectPath) && { noDesktopControl: true }),
      ...(params.nativeSubagentsOff && { noNativeSubagents: true }),
    })),
  ]));

  // Inject MCP args for providers that need CLI-based MCP config (e.g. Copilot CLI)
  let { binary, args } = spawnCmd;
  const { env } = spawnCmd;
  // Every agent gets the bridge (the Clubhouse MCP always runs) and its MCP
  // servers: the project's, a managed agent's setup (#2896), or a quick agent's
  // template servers in place of the project's (D25).
  const bridgeOn = mcpPort > 0;
  const strictManagedMcp = !!(durableConfig?.providerTransition || (params.strictManagedDelivery && durableConfig?.managed));
  if (strictManagedMcp && !bridgeOn) throw new MobileControlError('managed_mcp_unavailable');
  if (provider.buildMcpArgs) {
    const { buildClubhouseMcpDef } = await import('./clubhouse-mcp/injection');
    const { resolveProjectMcpServers } = await import('./agent-mcp-servers');

    // Codex and Copilot read MCP only from their own user-level config, so the
    // project MCP file materialised into the worktree never reaches them.
    // Launch flags are the only path — hand over the project's servers here
    // alongside the Clubhouse bridge.
    const projectServers = quickManaged
      ? quickManaged.servers
      : await resolveProjectMcpServers(params.projectPath, durableConfig ?? undefined, (message) => {
        broadcastToAllWindows(IPC.AGENT.AGENT_MATERIALIZATION_FAILED, params.agentId, message);
      });
    const servers = {
      ...projectServers,
      // The bridge is last so a project server of the same name can't shadow it.
      ...(bridgeOn ? { clubhouse: buildClubhouseMcpDef(mcpPort, params.agentId) } : {}),
    };
    if (Object.keys(servers).length > 0) {
      args = [...args, ...provider.buildMcpArgs(servers, (message) => {
        if (strictManagedMcp) throw new MobileControlError('managed_mcp_unavailable');
        broadcastToAllWindows(IPC.AGENT.AGENT_MATERIALIZATION_FAILED, params.agentId, message);
      })];
    }
  }
  if (hookArgs.length > 0) args = [...args, ...hookArgs];
  // trailingArgs (e.g. Codex's bare mission prompt) must come after any
  // dynamically-injected flags above, not before — see SpawnCommandResult.
  if (spawnCmd.trailingArgs && spawnCmd.trailingArgs.length > 0) {
    args = [...args, ...spawnCmd.trailingArgs];
  }

  // Apply launch wrapper transform if configured and validation passes.
  // Plugin-enabled lookup is treated as always-true: plugins live renderer-side,
  // main has no real-time view. Binary-on-PATH check still catches the common case.
  let wrapperApplied = false;
  if (wrapperConfig) {
    const v = validateWrapperConfig(wrapperConfig, provider.id, { isPluginEnabled: () => true });
    if (v.ok === false) {
      appLog('core:agent', 'warn', `Skipping wrapper: ${v.reason}`, { meta: { agentId: params.agentId } });
    } else {
      const wrapped = applyLaunchWrapper(wrapperConfig, provider.id, binary, args, mcpIds || [], mcpConfigs);
      binary = wrapped.binary;
      args = wrapped.args;
      wrapperApplied = true;
    }
  }
  facts.wrapperApplied = wrapperApplied;

  appLog('core:agent', 'info', `Spawning ${params.kind} agent`, {
    meta: {
      agentId: params.agentId,
      orchestrator: provider.id,
      binary,
      args: redactSpawnArgs(args),
      cwd: params.cwd,
      model: params.model,
      hookConfigPath: hookConfigPath || 'none',
      allowedTools: allowedTools?.join(',') || 'none',
      hasCommandPrefix: !!commandPrefix,
    },
  });

  // A terminal has no chat to carry the notice; the desktop shows it as other runtime notices.
  if (params.contextWindowNotice) broadcastToAllWindows(IPC.CHAT.RUNTIME_NOTICE, params.agentId, params.contextWindowNotice);
  // Notices a chat start would have written into its session, such as a blocked resume (#3240).
  for (const notice of takeNextStartNotices(params.agentId)) broadcastToAllWindows(IPC.CHAT.RUNTIME_NOTICE, params.agentId, notice);

  const spawnEnv: Record<string, string> = {
    ...env,
    ...(wrapperApplied ? wrapperConfig?.env : undefined),
    CLUBHOUSE_AGENT_ID: params.agentId,
    // The only place the nonce goes: hooks and the MCP bridge read it from
    // this env, never from the worktree's config files (#2222).
    CLUBHOUSE_HOOK_NONCE: nonce,
    ...hookPortEnv(),
    ...(mcpPort > 0 ? { CLUBHOUSE_MCP_PORT: String(mcpPort) } : {}),
  };
  // No bridge here: never point the agent at a port from its base env (#2620).
  if (mcpPort <= 0) delete spawnEnv.CLUBHOUSE_MCP_PORT;

  // A managed agent's MCP server whose variables aren't set won't start: say which, by name (D95).
  if (params.kind === 'durable' && durableConfig?.managed) await noteTerminalMcpProblems(params.projectPath, params.agentId, durableConfig, spawnEnv, commandPrefix);

  noteSpawnKind(params.agentId, params.kind);
  const spawnedAt = Date.now();
  let createdIdentity: string | undefined;
  // This run's CLI reached Clubhouse (its MCP handshake with this run's nonce).
  let connected = false;
  const stopWatchingConnect = params.kind === 'durable' && bridgeOffered
    ? onAgentMcpConnected((id) => { if (id === params.agentId && agentRegistry.get(id)?.nonce === nonce) connected = true; })
    : undefined;
  const spawnArgs: Parameters<typeof ptyManager.spawn> = [params.agentId, params.cwd, binary, args, spawnEnv, (exitAgentId, exitCode, buffer, killed, replaced) => outsideRemoteManagementCall(() => {
    stopWatchingConnect?.();
    reportRecovery('terminal_closed');
    // Replaced by a second start (#4354): the registration, bindings, config
    // files, kill request and sleep state under this id are that start's now.
    // Only this run's session id is still this run's to save.
    if (!replaced) {
      configPipeline.restoreForAgent(exitAgentId);
      if (params.kind !== 'durable') bindingManager.unbindAgent(exitAgentId);
      untrackAgent(exitAgentId);
    }
    // A terminal agent's run ended: a non-zero exit nobody asked for is an error (#2098).
    recordBreadcrumb(exitCode !== 0 && killed !== true ? 'error' : 'event', exitCode !== 0 && killed !== true ? 'pty.exit_error' : 'pty.exit', exitCode);

    const kill = replaced ? undefined : takeKillRequest(exitAgentId);
    if (params.kind === 'durable') {
      // A kill nobody asked for through killAgent is Clubhouse's own (quitting): no reason to show.
      // A CLI that quit before it ever started is a failed start, not a sleep (#4619).
      const startFailure = kill ? undefined : terminalStartFailure({ provider: provider.id, exitCode, killed: killed === true, connected, bridgeOffered, buffer });
      if (startFailure) {
        appLog('core:agent', 'warn', 'The CLI exited before it started', { meta: { agentId: exitAgentId, exitCode, startFailure, runMs: Date.now() - spawnedAt } });
      }
      if (!replaced && (kill || !killed)) trackSessionCapture(exitAgentId, recordSleep(params.projectPath, exitAgentId, sleepInfoForExit(kill, exitCode, undefined, startFailure)));
      const capture = captureSessionOnExit(params, provider, exitAgentId, {
        exitCode, buffer, killed: killed === true, runMs: Date.now() - spawnedAt, assignedId: spawnCmd.sessionId,
      });
      if (capture) trackSessionCapture(exitAgentId, capture);
    }
  }), commandPrefix];
  if (params.beforeCreate || params.beforeInput || params.onRuntimeCreated) spawnArgs.push({
    beforeCreate: () => { assertRemoteManagementAuthority(); assertLaunchesOpen(); params.beforeCreate?.(); if (params.mission) params.beforeInput?.(); },
    onCreated: (identity: string) => { createdIdentity = identity; params.onRuntimeCreated?.(identity); },
  });
  if (observeCreated) {
    // Keep the managed lifecycle option absent for a plain quick run: an
    // observation must not opt it into managed exit/creation behavior.
    if (spawnArgs.length === 7) spawnArgs.push(undefined);
    spawnArgs.push(observeCreated);
  }
  let federation: ReturnType<typeof prepareFederationInputs> = [];
  let rollbackAssignment: (() => Promise<void>) | undefined;
  try {
    assertLaunchesOpen();
    assertDispatcherCanStart(params);
    const inputs = captureFederationInputs();
    rollbackAssignment = await activateLocalCausalInput(params.agentId, inputs);
    federation = prepareFederationInputs(params.agentId, inputs);
    await tel.step('clubhouse.pty.spawn', () => withErrorType('pty_spawn_failed', () => outsideRemoteManagementCall(() => ptyManager.spawn(...spawnArgs))));
    reportRecovery(ptyManager.isRunning(params.agentId) ? 'terminal_ready' : 'terminal_closed');
    if (providerDescriptor(provider.id)?.managedMcpMergeModel === 'shared_user_file') {
      void outsideRemoteManagementCall(() => enforceAntigravityBridgeIdentity(params.agentId, nonce, spawnedAt)).catch((err: unknown) => {
        // The check itself failed: fail closed, as if the bridge never authenticated,
        // unless a newer run (new nonce) has replaced this one.
        appLog('core:mcp', 'error', 'Antigravity bridge identity check failed; stopping the run', {
          meta: { agentId: params.agentId, error: err instanceof Error ? err.message : String(err) },
        });
        if (agentRegistry.get(params.agentId)?.nonce !== nonce) return;
        broadcastToAllWindows(IPC.AGENT.AGENT_MATERIALIZATION_FAILED, params.agentId, 'Clubhouse could not check this agent\'s Clubhouse MCP connection, so it was stopped.');
        ptyManager.kill(params.agentId);
      });
    }
    for (const context of federation) context?.accepted('prompt');
  } catch (err) {
    reportRecovery('terminal_failed');
    for (const context of federation) context?.refused();
    // No process, so no exit will stop the watch.
    if (!createdIdentity && !ptyManager.isRunning(params.agentId)) stopWatchingConnect?.();
    if (!createdIdentity) await rollbackAssignment?.();
    // Refused before a process existed (the Dispatcher turned off, #3110): no exit will restore the files injected above.
    if (!createdIdentity && !isAgentRunning(params.agentId)) void configPipeline.restoreForAgent(params.agentId);
    throw err;
  }
}

/** A resume that exits non-zero this soon on its own, without printing a session id, never got going. */
const RESUME_EARLY_EXIT_MS = 10_000;
/** How much of the exit buffer to search for the CLI's "no such session" error. */
const RESUME_ERROR_TAIL = 2_000;

/**
 * Record the CLI session a durable agent's terminal run ended on, so the next
 * wake can resume it. Only an id the CLI actually reported is saved (#2086):
 * the one it printed, the one its own store recorded for this run (Codex
 * prints none, #2132), or the one it was resumed with when it exited cleanly.
 * A resume that failed (the CLI said the session is gone, or it quit right
 * away on its own) clears the resume id instead, so the next wake starts fresh.
 * Resolves once the config write, if any, is done.
 */
function captureSessionOnExit(
  params: SpawnAgentParams,
  provider: OrchestratorProvider,
  agentId: string,
  exit: { exitCode: number; buffer?: string; killed: boolean; runMs: number; assignedId?: string },
): Promise<void> {
  // Async: the id may come from the CLI's own session files (it never rejects; failures are logged).
  return captureSession(params, provider, agentId, exit);
}

async function captureSession(
  params: SpawnAgentParams,
  provider: OrchestratorProvider,
  agentId: string,
  { exitCode, buffer, killed, runMs, assignedId }: { exitCode: number; buffer?: string; killed: boolean; runMs: number; assignedId?: string },
): Promise<void> {
  noteSessionCaptureOutcome(agentId, null);
  const resumedId = params.resume ? params.sessionId : undefined;
  // Only a resume that quit on its own with an error can have failed to resume.
  const failedResume = !!resumedId && exitCode !== 0 && !killed;
  // Telemetry (#2305): the run's capture outcome, and its resume outcome if it resumed.
  let resumeResult: SessionResumeResult = 'resumed';
  let rejected: SessionCaptureResult | undefined;
  let source: SessionCaptureSource = 'none';
  const record = (result: SessionCaptureResult) =>
    recordSessionCapture({ orchestrator: provider.id, agentId, runtime: 'pty', result, source, exitCode });
  // The run's own session and bounds, for its usage line (terminal-usage.ts).
  let usageSessionId: string | undefined;
  const exitedAt = Date.now();
  try {
    // The tail only: a long session's own conversation may mention such errors.
    if (failedResume && isSessionNotFound(buffer?.slice(-RESUME_ERROR_TAIL))) {
      appLog('core:agent', 'warn', 'Resume failed: the CLI has no such session', {
        meta: { agentId, sessionId: resumedId, exitCode },
      });
      resumeResult = 'failed_not_found';
      record('resume_failed_no_session');
      return await clearResume(params.projectPath, provider.id, agentId, resumedId, 'exit_not_found');
    }
    // Never save an id the CLI's own store doesn't have (#2156): a scraped UUID
    // can come from the conversation text, and a clean exit doesn't prove the
    // resumed id existed. undefined (can't tell) keeps the id.
    // `assigned`: the run's own id, which the CLI may simply not have created yet; not a bad id.
    const exists = async (id: string | null, assigned = false): Promise<string | null> => {
      if (!id || !isSessionCapable(provider) || !provider.hasSession) return id;
      const has = await provider.hasSession(id).catch((): undefined => undefined);
      if (has === false) {
        appLog('core:agent', 'warn', 'Ignoring a session id the CLI store does not have', { meta: { agentId, sessionId: id } });
        if (!assigned) rejected = 'ignored_not_in_store';
        return null;
      }
      return id;
    };
    // A scraped UUID must also be this agent's session, where the CLI can say
    // so: the conversation can mention a real session from another cwd.
    const scraped = async (id: string | null): Promise<string | null> => {
      if (!id || !isSessionCapable(provider) || !provider.hasSessionForCwd) return exists(id);
      const ours = await provider.hasSessionForCwd(id, params.cwd).catch((): undefined => undefined);
      if (ours === false) {
        appLog('core:agent', 'warn', 'Ignoring a scraped session id that is not this agent\'s', { meta: { agentId, sessionId: id } });
        rejected = 'ignored_foreign';
        return null;
      }
      return id;
    };
    // The id Clubhouse gave a fresh session (Copilot's --session-id) is the
    // run's own; it's checked too, as the CLI may have quit before creating it.
    let sessionId: string | null = assignedId ? await exists(assignedId, true) : null;
    if (sessionId) source = 'assigned';
    // An id the CLI's own hooks reported during this run (Antigravity, #3795).
    const hooked = takeHookSessionId(agentId, provider.id, Date.now() - runMs);
    if (!sessionId && hooked) {
      sessionId = await exists(hooked);
      if (sessionId) source = 'provider_reported';
    }
    if (!sessionId && buffer && isSessionCapable(provider)) {
      sessionId = await scraped(provider.extractSessionId(buffer));
      if (sessionId) source = 'output_scrape';
    }
    // A resume that failed wrote no session of its own, so there's nothing to look up.
    if (!sessionId && !failedResume && isSessionCapable(provider) && provider.findRunSession) {
      const endedAt = Date.now();
      sessionId = await provider.findRunSession({ cwd: params.cwd, startedAt: endedAt - runMs, endedAt, resumedId });
      if (sessionId) source = 'run_store';
    }
    if (!sessionId && resumedId && exitCode === 0) {
      sessionId = await exists(resumedId);
      if (sessionId) source = 'resumed_id';
    }
    if (!sessionId) {
      if (failedResume && runMs < RESUME_EARLY_EXIT_MS) {
        appLog('core:agent', 'warn', 'Resume failed: the CLI exited right away', {
          meta: { agentId, sessionId: resumedId, exitCode, runMs },
        });
        resumeResult = 'failed_early_exit';
        record('resume_failed_early_exit');
        return await clearResume(params.projectPath, provider.id, agentId, resumedId, 'exit_early');
      }
      appLog('core:agent', 'info', 'No session ID on exit; keeping the previous one', {
        meta: { agentId, exitCode, resumedSessionId: resumedId ?? null },
      });
      // A rejected id is still the previous one kept, but it's the signal of a made-up id (#2086).
      record(rejected ?? 'kept_previous');
      return undefined;
    }
    const capturedId = sessionId;
    usageSessionId = capturedId;
    const now = new Date().toISOString();
    return await addSessionEntry(params.projectPath, agentId, {
      sessionId: capturedId,
      startedAt: now,
      lastActiveAt: now,
      orchestrator: provider.id,
    }).then(() => {
      appLog('core:agent', 'info', 'Captured session ID on exit', {
        meta: { agentId, sessionId: capturedId, exitCode },
      });
      noteSessionCaptureOutcome(agentId, capturedId);
      record('captured');
    }).catch((entryErr) => {
      appLog('core:agent', 'warn', 'Failed to persist session entry', {
        meta: { agentId, sessionId: capturedId, error: entryErr instanceof Error ? entryErr.message : String(entryErr) },
      });
      noteSessionCaptureFailure(agentId);
      record('persist_failed');
    });
  } catch (err) {
    // telemetry-exempt: best-effort bookkeeping on exit; logged and recorded as capture_failed.
    appLog('core:agent', 'warn', 'Failed to capture session ID', {
      meta: { agentId, error: err instanceof Error ? err.message : String(err) },
    });
    noteSessionCaptureFailure(agentId);
    record('capture_failed');
    return undefined;
  } finally {
    if (resumedId) recordResumeOutcome(provider.id, agentId, resumeResult, 'pty');
    // Not awaited: reading the CLI's session file never holds up the exit.
    void recordTerminalRunUsage({ agentId, provider, cwd: params.cwd, nativeSessionId: usageSessionId, captureSource: source, startedAt: exitedAt - runMs, endedAt: exitedAt, exitCode });
  }
}

/**
 * Clear a dead resume id (#2113). `reason` is where it was found dead; only a
 * resume that quit right away is `exited_early` to the user.
 */
/**
 * Whether `sessionId` may be in a removed provider profile's store (#2749): the
 * CLAUDE_CONFIG_DIR, CODEX_HOME or COPILOT_HOME a saved profile gave this
 * provider, read-only. "Can't tell" counts as yes, so nothing is erased on a guess.
 */
async function inRemovedProfileStore(provider: OrchestratorProvider, sessionId: string): Promise<boolean> {
  if (!isSessionCapable(provider) || !provider.hasSessionInStore) return false;
  for (const dir of await removedProfileStateDirs(provider.id)) {
    if (await provider.hasSessionInStore(sessionId, dir).catch((): undefined => undefined) !== false) return true;
  }
  return false;
}

async function clearResume(projectPath: string, orchestrator: string, agentId: string, sessionId: string, reason: SessionStaleReason): Promise<void> {
  const userReason: StaleResumeReason = reason === 'exit_early' ? 'exited_early' : 'not_found';
  try {
    if (await clearStaleResume(projectPath, agentId, sessionId, userReason)) recordStaleSessionCleared(orchestrator, agentId, reason);
  } catch (err) {
    // telemetry-exempt: best-effort bookkeeping on exit; logged, and the next wake still works.
    appLog('core:agent', 'warn', 'Failed to clear stale resume id', {
      meta: { agentId, sessionId, error: err instanceof Error ? err.message : String(err) },
    });
  }
}

/** Past gracefulKill's SIGKILL step (9s), so a timeout means the exit was lost. */
const KILL_WAIT_TIMEOUT_MS = 12_000;

export interface KillAgentOptions {
  /** Restart-only: retain the current runtime unless its provider confirms process exit. */
  confirmRestartExit?: boolean;
  /**
   * Resolve only once the PTY has exited and its session id is persisted.
   * For restarts that resume (runtime switch): without it the respawn reads
   * a stale lastSessionId, and replacing the live PTY drops its exit capture.
   */
  waitForExit?: boolean;
  /** Surface stop failures to callers that must not acknowledge or delete yet. */
  throwOnFailure?: boolean;
  /** Main-process override for a known plain shell, which uses exit, not /exit. */
  exitCommand?: string;
  /** For an agent_tool kill: the name of the agent that asked, shown as the sleep reason. */
  by?: string;
  /** The exit sent to a terminal quick agent after its turn finished: the run ended, nobody stopped it (#4447). */
  quickAutoExit?: boolean;
  /** Main-only, synchronous authorization fence before any stop and after asynchronous preparation. */
  beforeStop?: () => void;
}

export async function killAgent(
  agentId: string,
  projectPath: string,
  orchestrator?: OrchestratorId,
  trigger: 'user' | 'agent_tool' = 'user',
  opts: KillAgentOptions = {},
): Promise<void> {
  assertRemoteManagementAuthority();
  opts.beforeStop?.();
  appLog('core:agent', 'info', 'Killing agent', { meta: { agentId, trigger, waitForExit: opts.waitForExit === true } });
  agentKillRequested(agentId, trigger);
  noteKillRequest(agentId, { trigger, ...(opts.by ? { by: opts.by } : {}) });
  // Headless finalization knows whether the process had already exited when
  // stop was requested. Do not turn a completed run with held pipes into a cancellation.
  // Nor is the exit sent after a finished turn a person's stop (#4447).
  if (!opts.quickAutoExit && agentRegistry.get(agentId)?.runtime !== 'headless' && !headlessManager.isHeadless(agentId)) noteQuickAgentStop(agentId);
  try {
    // A chat start in progress is cancelled (and its runtime stopped) here.
    if (await cancelChatStart(agentId, { throwOnFailure: opts.throwOnFailure, confirmRestartExit: opts.confirmRestartExit })) {
      // Cancellation has already broadcast the exit. A restart still needs its writes.
      if (opts.waitForExit) await sessionCaptureFor(agentId);
      return;
    }
    assertRemoteManagementAuthority();
    opts.beforeStop?.();
    const tracked = agentRegistry.get(agentId);

    if (tracked?.runtime === 'chat' || isChatAgent(agentId)) {
      const runtime = getAgentRuntime(agentId);
      assertRemoteManagementAuthority();
      opts.beforeStop?.();
      // Subscribe to this runtime before stop: an already-ending chat can
      // resolve stop before its onEnded cleanup registers sleep/history writes.
      const exit = opts.waitForExit && runtime ? originalChatExit(runtime) : undefined;
      try {
        if (opts.confirmRestartExit) {
          const result = await runtime?.stopForRestart?.();
          if (!result?.exitConfirmed) throw new Error('The agent process has not exited. Its queued messages are still held. Try Restart again.');
        } else if (opts.throwOnFailure) await runtime?.stop({ throwOnFailure: true });
        else await runtime?.stop();
        if (exit) {
          const didExit = await settleKill(agentId, exit.exited);
          if (!didExit && opts.throwOnFailure) throw new Error('Timed out waiting for agent exit');
        }
      } finally { exit?.cancel(); }
      return;
    }
    if (opts.confirmRestartExit) throw new Error('This provider cannot confirm process exit for Restart. Its queued messages are still held.');
    if (tracked?.runtime === 'headless' || (!tracked && headlessManager.isHeadless(agentId))) {
      assertRemoteManagementAuthority();
      opts.beforeStop?.();
      const exited = opts.waitForExit && headlessManager.isHeadless(agentId) ? waitForAgentExit(agentId) : undefined;
      if (!exited) untrackAgent(agentId);
      headlessManager.kill(agentId);
      if (exited) {
        const didExit = await exited;
        if (didExit) untrackAgent(agentId);
        else if (opts.throwOnFailure) throw new Error('Timed out waiting for agent exit');
      }
      return;
    }
    const exitCmd = opts.exitCommand ?? (await resolveOrchestrator(projectPath, tracked?.orchestrator || orchestrator)).getExitCommand();
    assertRemoteManagementAuthority();
    opts.beforeStop?.();
    const exited = opts.waitForExit && ptyManager.isRunning(agentId) ? waitForAgentExit(agentId) : undefined;
    ptyManager.gracefulKill(agentId, exitCmd);
    if (exited) {
      const didExit = await settleKill(agentId, exited);
      if (!didExit && opts.throwOnFailure) throw new Error('Timed out waiting for agent exit');
    }
  } catch (err) {
    appLog('core:agent', 'warn', 'killAgent failed (process may already be dead)', {
      meta: { agentId, error: err instanceof Error ? err.message : String(err) },
    });
    if (opts.confirmRestartExit || opts.throwOnFailure || opts.beforeStop || err instanceof RemoteManagementAuthorityError) throw err;
  }
}

/** Original-instance chat notification; global broadcasts do not identify a runtime. */
function originalChatExit(runtime: AgentRuntime): { exited: Promise<boolean>; cancel(): void } {
  let resolve!: (exited: boolean) => void;
  const exited = new Promise<boolean>(done => { resolve = done; });
  let settled = false, off = () => {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  const finish = (didExit: boolean) => {
    if (settled) return; settled = true;
    if (timer) clearTimeout(timer); off(); resolve(didExit);
  };
  off = runtime.onExit(() => finish(true));
  if (settled) off(); else timer = setTimeout(() => finish(false), KILL_WAIT_TIMEOUT_MS);
  return { exited, cancel: () => finish(false) };
}

function waitForAgentExit(agentId: string): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => { off(); resolve(false); }, KILL_WAIT_TIMEOUT_MS);
    const off = onAgentExit((id) => {
      if (id !== agentId) return;
      clearTimeout(timer);
      off();
      resolve(true);
    });
  });
}

/** Await the PTY exit, then the session id it captured. */
async function settleKill(agentId: string, exited: Promise<boolean>): Promise<boolean> {
  const startedAt = Date.now();
  const didExit = await exited;
  // The exit callback runs in the same tick as the exit broadcast, so the
  // capture is registered by now.
  // A restart that resumes must wait for it, or it reads the previous lastSessionId.
  const capture = sessionCaptureFor(agentId);
  if (capture) await capture;
  appLog('core:agent', didExit ? 'info' : 'warn', didExit ? 'Agent exited after kill' : 'Timed out waiting for agent exit after kill', {
    meta: { agentId, waitedMs: Date.now() - startedAt, sessionCaptured: capture !== undefined },
  });
  return didExit;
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

/** Shared by actual launch and an explicit handshake check. */
export async function resolveCommandPrefix(projectPath: string): Promise<string | undefined> {
  return (await readProjectAgentDefaults(projectPath))?.commandPrefix || undefined;
}

/**
 * List available sessions for a durable agent.
 * Merges provider-discovered sessions with Clubhouse-tracked history.
 */
export async function listSessions(
  projectPath: string,
  agentId: string,
  orchestratorId?: OrchestratorId,
): Promise<Array<{ sessionId: string; startedAt: string; lastActiveAt: string; friendlyName?: string; blocked?: boolean }>> {
  const { getDurableConfig, getSessionHistory } = await import('./agent-config');
  const config = await getDurableConfig(projectPath, agentId);
  if (!config) return [];

  const provider = await resolveOrchestrator(projectPath, orchestratorId || config.orchestrator);
  const cwd = config.worktreePath || projectPath;

  // Get Clubhouse-tracked session history (includes friendly names)
  const clubhouseHistory = await getSessionHistory(projectPath, agentId);
  const nameMap = new Map(
    clubhouseHistory
      .filter((s: { friendlyName?: string }) => s.friendlyName)
      .map((s: { sessionId: string; friendlyName?: string }) => [s.sessionId, s.friendlyName!])
  );

  // Try to get provider-discovered sessions
  let providerSessions: Array<{ sessionId: string; startedAt: string; lastActiveAt: string }> = [];
  if (isSessionCapable(provider)) {
    try {
      providerSessions = await provider.listSessions(cwd);
    } catch (err) {
      appLog('core:agent', 'warn', 'Failed to list provider sessions', {
        meta: { agentId, error: err instanceof Error ? err.message : String(err) },
      });
    }
  }

  // Merge: provider sessions take priority for timestamps, Clubhouse adds names
  const merged = new Map<string, { sessionId: string; startedAt: string; lastActiveAt: string; friendlyName?: string }>();

  // Add provider sessions first
  for (const s of providerSessions) {
    merged.set(s.sessionId, { ...s, friendlyName: nameMap.get(s.sessionId) });
  }

  // Add Clubhouse-only sessions (not found by provider), except ones the
  // CLI's store says don't exist: those were saved by earlier builds that
  // recorded made-up or wrong ids (#2086, #2156). They're pruned from history.
  const missing: string[] = [];
  for (const s of clubhouseHistory) {
    if (merged.has(s.sessionId)) continue;
    // Another CLI's session: not this one's to offer, and not missing either (#2593).
    if (s.orchestrator && s.orchestrator !== provider.id) continue;
    if (isSessionCapable(provider) && provider.hasSession) {
      const has = await provider.hasSession(s.sessionId).catch((): undefined => undefined);
      if (has === false) {
        // Saved under a removed provider profile's own store (#2749): not offered, since it can't
        // resume from here, but never pruned.
        if (!(await inRemovedProfileStore(provider, s.sessionId))) missing.push(s.sessionId);
        continue;
      }
    }
    merged.set(s.sessionId, s);
  }
  // Listing a sleeping agent's sessions is passive. Missing provider sessions
  // are hidden above, without rewriting (or recovering) durable storage.

  // Sort by most recently active. A quarantined session (#3240) is listed, marked: choosing it starts fresh.
  const quarantined = new Set(config.quarantinedSessionIds ?? []);
  const result = Array.from(merged.values(), (s) => (quarantined.has(s.sessionId) ? { ...s, blocked: true } : s));
  result.sort((a, b) => new Date(b.lastActiveAt).getTime() - new Date(a.lastActiveAt).getTime());
  return result;
}

export function getAvailableOrchestrators() {
  return getAllProviders().map((p) => ({
    id: p.id,
    displayName: p.displayName,
    shortName: p.shortName,
    badge: p.badge,
    capabilities: p.getCapabilities(),
    // MCP servers can be handed over at launch, not only through the folder's MCP file.
    mcpLaunchFlags: !!p.buildMcpArgs,
    conventions: {
      configDir: p.conventions.configDir,
      localInstructionsFile: p.conventions.localInstructionsFile,
      legacyInstructionsFile: p.conventions.legacyInstructionsFile,
      mcpConfigFile: p.conventions.mcpConfigFile,
      skillsDir: p.conventions.skillsDir,
      ...(p.conventions.skillsRoot && { skillsRoot: p.conventions.skillsRoot }),
      agentTemplatesDir: p.conventions.agentTemplatesDir,
      localSettingsFile: p.conventions.localSettingsFile,
      permissionRules: p.conventions.permissionRules,
    },
  }));
}
