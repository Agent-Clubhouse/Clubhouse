/** What a start of an agent is asked for, and what it reports back. */
import { accessForLegacyToggle, accessFromLegacy, type AccessLevel, isAccessLevel, savedAccess } from '../../shared/agent-access';
import type { AgentRuntime, RoutedMessagePart } from '../../shared/chat';
import type { ExecutionPolicy } from '../../shared/execution-policy';
import type { FreeAgentPermissionMode, QuickAgentOwner, QuickTemplateChoice } from '../../shared/types';
import { OrchestratorId } from '../orchestrators';
import type { LaunchAccess } from './agent-registry';
import type { ChatRuntimeNotice } from './agent-runtime/chat-spawn';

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
  /**
   * Main-only: the caller already put the pending provider move's summary and queued work in `mission`, and
   * settles it after the start. Every other durable wake has AgentLaunch add and settle them.
   */
  providerMoveBootstrapHandled?: boolean;
  /** Main-only: marks that helper Auto wake re-routing already ran for this launch (e.g. from start_helper or wake_helper). */
  helperRoutingResolved?: boolean;
  /**
   * Main-only: an agent, an Action or a group started this run, not a person.
   * On a helper, the CLI's own safety checks are then denied at once instead
   * of waiting for someone. Unset is a person's start, whose prompts wait.
   */
  unattended?: boolean;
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
 * Apply an Auto choice made at a wake (#4766) to spawn params. The previous
 * model and effort never carry over. Clears any previous CLI's resume session
 * id when switching CLIs, while preserving the wake's mission so the task is
 * delivered on the new CLI.
 */
export function withAutoWakeReroute(
  params: SpawnAgentParams,
  reroute: { provider: OrchestratorId; model?: string | null; effort?: string | null; cliChanged?: boolean },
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
