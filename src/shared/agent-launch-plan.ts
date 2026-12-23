/**
 * What an agent's next start uses, and where each value comes from (#5462).
 *
 * A pure copy of the rules `spawnAgent` and `tryStartChatAgent` apply today
 * (main/services/agent-system.ts and agent-runtime/chat-spawn.ts). The caller
 * reads the record, the settings and the machine facts; nothing here reads,
 * writes, migrates or probes. Launch, display, phone and validation paths all
 * read their answer from it.
 */

import {
  ACCESS_LEVELS, accessForLegacyToggle, accessFromLegacy, accessLevelsFor, isAccessLevel, legacyLaunchFor,
  savedAccess, startableAccess, type AccessLevel,
} from './agent-access';
import { isEffortValue } from './agent-helpers';
import type { AgentRuntimeMode, ChatDriverId, ChatRuntimeSettings } from './chat';
import { savedChatDriver } from './chat/capabilities';
import { chatFailsExplicitly } from './chat/start-failure';
import {
  executionPolicyReason, helperExecutionPolicy, supportsIndependentCodexPolicy, validateStoredExecutionPolicy,
  type AgentApprovalPolicy, type AgentSandbox, type ExecutionPolicy,
} from './execution-policy';
import {
  effectiveHelperRequestedAccess, isLowerAccess, launchAccessFor, providerAccessLevel, rankHelperLaunch,
  type HelperAccessResolution, type HelperLaunch,
} from './orchestration-policy';
import { providerDescriptor } from './providers/descriptors';
import type {
  DurableAgentConfig, FreeAgentPermissionMode, LaunchWrapperConfig, OrchestratorId, SpawnMode,
} from './types';

/** The app default CLI, as main's agent registry has it. */
const APP_DEFAULT_ORCHESTRATOR: OrchestratorId = 'claude-code';

/** The saved agent fields a start reads. A quick agent has no record. */
export type LaunchRecord = Partial<Pick<DurableAgentConfig,
  | 'orchestrator' | 'model' | 'effort' | 'contextWindow' | 'runtimeMode' | 'access' | 'freeAgentMode'
  | 'sandbox' | 'approvalPolicy' | 'mcpIds' | 'mcpConfigs' | 'agentFile' | 'agentSource'
  | 'parentAgentId' | 'requestedAccess' | 'managed' | 'providerTransition' | 'id' | 'worktreePath'>>;

/** What this start was asked for. A passive reader passes only `kind`. */
export interface LaunchRequest extends ExecutionPolicy {
  kind: 'durable' | 'quick';
  /** A quick agent someone talks to; it follows the Chat / CLI setting. */
  interactive?: boolean;
  /** A quick agent no one watches; it never opens a terminal. */
  headless?: boolean;
  resume?: boolean;
  /** A guided resume, which never substitutes a fresh session. */
  strictResume?: boolean;
  strictManagedDelivery?: boolean;
  orchestrator?: OrchestratorId;
  model?: string;
  effort?: string;
  access?: AccessLevel;
  freeAgentMode?: boolean;
  permissionMode?: FreeAgentPermissionMode;
  agentFile?: string;
  agentSource?: string;
  /** Replaced by a durable agent's saved choice, when it has one. */
  contextWindow?: string;
  systemPrompt?: string;
  mission?: string;
}

export interface LaunchSettings {
  request: LaunchRequest;
  /**
   * `preview` (the default) shows what the next start of a saved agent uses,
   * when its caller passes the saved CLI as every caller does today. `spawn`
   * reads `request` as the literal `spawnAgent` params, which never take the
   * CLI from the record.
   */
  mode?: 'preview' | 'spawn';
  /** The project's shell command prefix. */
  commandPrefix?: string;
  /** The project's "Agents run on". */
  projectOrchestrator?: OrchestratorId;
  /** The `chat` experimental flag. */
  chatEnabled: boolean;
  /** The per-provider Chat / CLI choice. */
  providerRuntime: ChatRuntimeSettings;
  /** The frozen pre-#2761 permission mode, app or project. */
  legacyPermissionMode: FreeAgentPermissionMode;
  /** The project's quick agent spawn mode. */
  quickSpawnMode?: SpawnMode;
  launchWrapper?: LaunchWrapperConfig;
  defaultMcps?: string[];
  projectMcpConfigs?: Record<string, Record<string, string>>;
}

export type ManagedAdmissionRefusal =
  | 'managed_transition_stale'
  | 'managed_delivery_unsupported'
  | 'managed_workspace_unsupported'
  | 'native_input_unisolated'
  | 'managed_platform_unsupported'
  | 'managed_parts_missing'
  | 'managed_instructions_unprepared'
  | 'managed_instructions_unreadable'
  | 'managed_transition_unsupported'
  | 'managed_workspace_shared'
  | 'managed_workspace_unverified'
  | 'plugin_projection_blocked'
  | 'model_not_offered'
  | 'effort_not_offered'
  | 'resume_unverified'
  | 'stale_state'
  | 'model_catalog_unavailable'
  | 'model_catalog_fallback'
  | 'model_catalog_stale'
  | 'model_alias_unverified';

export type ChatStartFailure =
  | 'paused' | 'handshake_failed' | 'login_required' | 'version_below_min' | 'version_known_bad'
  | 'start_failed' | 'failed_after_session_start';

/**
 * Evidence the caller already holds about this machine and this agent. An
 * omitted availability fact means available. Facts about a CLI describe the
 * one `resolveLaunchOrchestrator` returns for the same input.
 */
export interface LaunchFacts {
  /** The saved record couldn't be read or verified. The start is refused. */
  configUnreadable?: boolean;
  /**
   * A helper's orchestrator policy resolved against its live ceiling. Absent
   * for a helper means it couldn't be resolved, which caps at standard.
   */
  helperPolicy?: HelperAccessResolution;
  /** The running orchestrator's sandbox and approval boundaries. */
  parentExecutionPolicy?: ExecutionPolicy;
  /**
   * The verdict of the managed lane's checks for this start: the isolated
   * worktree, the transition binding and native inputs, on the CLI they were
   * run for. A managed lane without it is refused.
   */
  managedAdmission?: { admitted: true; provider: OrchestratorId } | { admitted: false; refusal: ManagedAdmissionRefusal };
  /**
   * For a marked or guided resume: the session is the saved one, not
   * quarantined, made by this CLI and, when marked, still in its store. Only
   * `true` lets such a resume start.
   */
  resumeVerified?: boolean;
  cliAvailable?: boolean;
  /** The folder has leftover Clubhouse terminal hooks that stop Copilot chat. */
  copilotTerminalHooks?: boolean;
  /** `chatDriverCandidates` for the preferred driver, in the order tried. */
  chatCandidates?: readonly ChatDriverId[];
  /** What probing and starting the candidates did. Absent: not tried yet. */
  chatOutcome?: { started: true; driver: ChatDriverId } | { started: false; reason: ChatStartFailure };
  /**
   * The CLI version chat reports, for the sandbox and approval gate. Absent:
   * not probed. `null`: probed, with no version that could be read.
   */
  chatCliVersion?: string | null;
  /**
   * How chat's binary lookup went. `no_lookup`: the CLI has no `getBinaryPath`.
   * `lookup_failed`: it threw. Absent: found.
   */
  cliBinary?: 'found' | 'no_lookup' | 'lookup_failed';
  headlessCapable?: boolean;
  /**
   * Whether the CLI builds a headless command for this start. Absent: a
   * preview assumes so; a spawn needs a mission, as every CLI does.
   */
  headlessCommandEligible?: boolean;
  /** Whether a mapped launch wrapper passes the rest of its validation. */
  wrapperValid?: boolean;
  /**
   * The catalog's verdict on the saved context choice. `refused` also clears
   * the saved choice; `unavailable` (not checkable now) keeps it.
   */
  contextWindowCheck?: 'refused' | 'unavailable';
  /** The request's or record's `agentSource` with `~` expanded. */
  expandedAgentSource?: string;
  /** Auto routing picked the CLI for this wake; `request` carries its choice. */
  reroute?: { kind: 'durable_auto' } | { kind: 'helper_auto'; cliChanged: boolean };
}

export type ValueSource = 'override' | 'record' | 'default';

export interface Sourced<T, S extends string = ValueSource> {
  value: T;
  source: S;
}

export interface LaunchParameter extends Sourced<string | undefined> {
  /** Whether the process that starts is given the value at all. */
  applied: boolean;
}

export type RuntimeFallbackReason = 'kind' | 'chat_disabled' | 'no_driver' | 'binary_missing' | ChatStartFailure;

export type LaunchRefusal =
  | 'config_unreadable'
  | 'cli_unavailable'
  | 'saved_execution_policy_invalid'
  | 'execution_policy_invalid'
  | 'execution_policy'
  | ManagedAdmissionRefusal
  | 'managed_admission_unverified'
  | 'managed_requires_terminal'
  | 'managed_no_terminal_fallback'
  | 'chat_hooks_conflict'
  | 'chat_start_failed'
  | 'headless_unavailable'
  | 'access_above_terminal_ceiling'
  | 'access_unavailable';

export interface LaunchPlan {
  /** Why nothing would start. The other fields then say what was asked. */
  refusal?: LaunchRefusal;
  orchestrator: Sourced<OrchestratorId, 'override' | 'record' | 'project' | 'default'>;
  model: Sourced<string | undefined>;
  effort: LaunchParameter;
  contextWindow: LaunchParameter & { dropped?: 'refused' | 'unavailable' };
  runtime: {
    /** The Chat / CLI preference, whether or not chat can run. */
    mode: AgentRuntimeMode;
    /** The preferred driver. */
    driver?: ChatDriverId;
    /** The driver chat runs on, or tries first. */
    selectedDriver?: ChatDriverId;
    willUseChat: boolean;
    /** `unprobed`: chat will be tried, and can still fall back or fail. */
    chatStart?: 'confirmed' | 'unprobed';
    process: 'chat' | 'pty' | 'headless' | 'none';
    fallbackReason?: RuntimeFallbackReason;
    source: 'record' | 'provider_setting' | 'default' | 'chat_disabled';
  };
  access: {
    /** The level asked for or saved, before any cap. */
    requested: AccessLevel;
    /** The level the started process runs at. */
    effective: AccessLevel;
    legacyRecord: boolean;
    /** The legacy pair handed to the runtime. */
    freeAgentMode: boolean;
    permissionMode: FreeAgentPermissionMode;
    cappedByHelper: boolean;
    clampedByRuntime: boolean;
    configUnreadable: boolean;
    source: ValueSource | 'helper_ceiling' | 'runtime_clamp' | 'fallback';
  };
  executionPolicy: {
    sandbox: Sourced<AgentSandbox | undefined, ValueSource | 'parent'>;
    approvalPolicy: Sourced<AgentApprovalPolicy | undefined, ValueSource | 'parent'>;
  };
  mcp: {
    /** The launch wrapper is applied to the process. */
    enabled: boolean;
    mcpIds: Sourced<string[], 'record' | 'project' | 'none'>;
    mcpConfigs: Sourced<Record<string, Record<string, string>>, 'record' | 'project' | 'none'>;
    source: 'wrapper' | 'none';
  };
  agentFile: LaunchParameter;
  /** `value` is as saved or asked; `forwarded` is what the process is given. */
  agentSource: LaunchParameter & { needsHomeExpansion: boolean; forwarded?: string };
}

/** The Chat / CLI preference for a CLI: Chat off, then the agent's override, then the saved setting, then Chat. */
export function resolveRuntimeModePure(
  provider: string,
  agentOverride: AgentRuntimeMode | undefined,
  settings: Pick<LaunchSettings, 'chatEnabled' | 'providerRuntime'>,
): { mode: AgentRuntimeMode; driver?: ChatDriverId } {
  if (!settings.chatEnabled) return { mode: 'terminal' };
  const setting = settings.providerRuntime[provider];
  // Copilot has one chat driver; a saved one from an older build is never read.
  const driver: ChatDriverId | undefined = providerDescriptor(provider)?.fixedChatDriver ?? savedChatDriver(setting?.driver);
  return {
    mode: agentOverride ?? setting?.mode ?? 'chat',
    ...(driver ? { driver } : {}),
  };
}

/** Request, then (in a preview) the saved agent, then the project, then the app default. */
export function resolveLaunchOrchestrator(
  record: LaunchRecord | null | undefined,
  settings: Pick<LaunchSettings, 'request' | 'projectOrchestrator' | 'mode'>,
): LaunchPlan['orchestrator'] {
  if (settings.request.orchestrator) return { value: settings.request.orchestrator, source: 'override' };
  if (settings.mode !== 'spawn' && record?.orchestrator) return { value: record.orchestrator, source: 'record' };
  if (settings.projectOrchestrator) return { value: settings.projectOrchestrator, source: 'project' };
  return { value: APP_DEFAULT_ORCHESTRATOR, source: 'default' };
}

function lowerAccess(a: AccessLevel, b: AccessLevel): AccessLevel {
  return ACCESS_LEVELS.indexOf(a) <= ACCESS_LEVELS.indexOf(b) ? a : b;
}

/** The rule `spawnAccess` applies. */
function askedAccess(request: LaunchRequest, record: LaunchRecord | undefined, mode: FreeAgentPermissionMode): { level: AccessLevel; source: ValueSource } {
  if (isAccessLevel(request.access)) return { level: request.access, source: 'override' };
  const saved = record ? savedAccess(record, mode) : 'ask';
  const savedSource: ValueSource = record && (record.access !== undefined || record.freeAgentMode !== undefined) ? 'record' : 'default';
  if (request.freeAgentMode === undefined) return { level: saved, source: savedSource };
  const level = request.freeAgentMode && request.permissionMode !== undefined
    ? accessFromLegacy(true, request.permissionMode)
    : accessForLegacyToggle(saved, request.freeAgentMode, mode);
  return { level, source: level === saved ? savedSource : 'override' };
}

function requestedValue(override: string | undefined, saved: string | undefined): Sourced<string | undefined> {
  if (override !== undefined) return { value: override, source: 'override' };
  if (saved) return { value: saved, source: 'record' };
  return { value: undefined, source: 'default' };
}

function invalidPolicy(policy: { sandbox?: unknown; approvalPolicy?: unknown }): boolean {
  try {
    validateStoredExecutionPolicy(policy);
    return false;
  } catch (error: unknown) { // telemetry-exempt: the plan reports the refusal; the start raises the message.
    void error;
    return true;
  }
}

function policyAxis<T>(override: T | undefined, saved: T | undefined, resume: boolean): Sourced<T | undefined, ValueSource | 'parent'> {
  // A resume takes the saved boundary, even when that is none.
  if (resume || (override === undefined && saved !== undefined)) return { value: saved, source: saved === undefined ? 'default' : 'record' };
  return { value: override, source: override === undefined ? 'default' : 'override' };
}

export function resolveLaunchPlan(
  record: LaunchRecord | null | undefined,
  settings: LaunchSettings,
  facts: LaunchFacts = {},
): LaunchPlan {
  const { request } = settings;
  // Only a durable start reads a record.
  const saved = request.kind === 'durable' && !facts.configUnreadable ? record ?? undefined : undefined;
  const helper = !!saved?.parentAgentId;
  let refusal: LaunchRefusal | undefined;
  const refuse = (reason: LaunchRefusal): void => { refusal ??= reason; };
  if (facts.configUnreadable) refuse('config_unreadable');
  // The saved boundary is checked before anything overrides it.
  if (saved && invalidPolicy(saved)) refuse('saved_execution_policy_invalid');

  const orchestrator = resolveLaunchOrchestrator(saved, settings);
  const provider = orchestrator.value;

  // Managed lanes: what the request may not change, then the caller's checks.
  const marker = saved?.providerTransition;
  const transition = !!marker;
  const strictDelivery = !transition && !!request.strictManagedDelivery && !!saved?.managed;
  // A marked or guided resume is verified before the managed lane's checks, after the platform's.
  const admission = facts.managedAdmission;
  if (saved && (transition || strictDelivery) && admission?.admitted === false
    && admission.refusal === 'managed_platform_unsupported') refuse(admission.refusal);
  if (request.kind === 'durable' && request.resume && (request.strictResume || transition)
    && facts.resumeVerified !== true) refuse('resume_unverified');
  if (saved && (transition || strictDelivery)) {
    if (request.systemPrompt || request.agentFile || request.agentSource || saved.agentFile || saved.agentSource) {
      refuse('managed_delivery_unsupported');
    }
    if ((request.model !== undefined && request.model !== saved.model)
      || (request.effort !== undefined && request.effort !== saved.effort)) refuse('managed_transition_stale');
    if (marker && (marker.version !== 2 || marker.delivery !== 'read_only_managed' || marker.agentId !== saved.id
      || marker.provider !== provider || saved.orchestrator !== provider || !saved.managed)) refuse('managed_transition_stale');
    if (!saved.worktreePath) refuse('managed_workspace_unsupported');
    // The read-only lane has no way to pass a context choice.
    if (marker && saved.contextWindow) refuse('managed_delivery_unsupported');
    if (!admission) refuse('managed_admission_unverified');
    else if (admission.admitted === false) refuse(admission.refusal);
    else if (admission.provider !== provider) refuse('managed_transition_stale');
    if (settings.commandPrefix || settings.launchWrapper) refuse('managed_delivery_unsupported');
  }
  if (facts.cliAvailable === false) refuse('cli_unavailable');

  // Model, effort and context choice belong to one CLI, so a reroute leaves the saved ones behind.
  const rerouted = facts.reroute !== undefined;
  const model = requestedValue(request.model, rerouted ? undefined : saved?.model);
  // A saved effort wins over the caller's.
  const effort: Sourced<string | undefined> = !rerouted && isEffortValue(saved?.effort)
    ? { value: saved.effort, source: 'record' }
    : { value: request.effort, source: request.effort === undefined ? 'default' : 'override' };
  // A saved context choice replaces the request's, even when the catalog drops it.
  const savedContext = facts.reroute?.kind === 'durable_auto' || (facts.reroute?.kind === 'helper_auto' && facts.reroute.cliChanged)
    ? undefined : saved?.contextWindow;
  const droppedContext = savedContext ? facts.contextWindowCheck : undefined;
  const contextWindow: Sourced<string | undefined> = savedContext
    ? { value: droppedContext ? undefined : savedContext, source: droppedContext ? 'default' : 'record' }
    : { value: request.contextWindow, source: request.contextWindow === undefined ? 'default' : 'override' };

  // Access: what was asked, then the helper ceiling, then the runtime.
  const legacyMode = request.permissionMode ?? settings.legacyPermissionMode;
  const asked = askedAccess(request, saved, legacyMode);
  const legacyRecord = !isAccessLevel(request.access) && !!saved && !isAccessLevel(saved.access);
  let access = facts.configUnreadable ? 'ask' : asked.level;
  let launch = facts.configUnreadable
    ? launchAccessFor('standard')
    : legacyLaunchFor(access, legacyRecord ? legacyMode : 'auto');
  let accessSource: LaunchPlan['access']['source'] = facts.configUnreadable ? 'fallback' : asked.source;
  let cappedByHelper = false;

  let sandbox = policyAxis(request.sandbox, saved?.sandbox, !!saved && !!request.resume);
  let approvalPolicy = policyAxis(request.approvalPolicy, saved?.approvalPolicy, !!saved && !!request.resume);
  const policy = (): ExecutionPolicy => ({
    ...(sandbox.value && { sandbox: sandbox.value }),
    ...(approvalPolicy.value && { approvalPolicy: approvalPolicy.value }),
  });
  if (invalidPolicy({ sandbox: sandbox.value, approvalPolicy: approvalPolicy.value })) refuse('execution_policy_invalid');
  if (executionPolicyReason(provider, 'chat', policy()) && (sandbox.value || approvalPolicy.value)) refuse('execution_policy');

  if (saved && helper) {
    const cap: Pick<HelperLaunch, 'freeAgentMode' | 'permissionMode' | 'level' | 'access'> = facts.helperPolicy
      ? rankHelperLaunch(facts.helperPolicy, effectiveHelperRequestedAccess(saved), provider)
      : { ...launchAccessFor('standard'), level: 'standard', access: 'ask' };
    const before = access;
    if (isLowerAccess(cap.level, providerAccessLevel(provider, launch))) {
      if (cap.freeAgentMode !== launch.freeAgentMode || cap.permissionMode !== launch.permissionMode) {
        access = lowerAccess(access, accessFromLegacy(cap.freeAgentMode, cap.permissionMode));
        cappedByHelper = true;
      }
      launch = { freeAgentMode: cap.freeAgentMode, permissionMode: cap.permissionMode };
    }
    access = lowerAccess(access, cap.access);
    if (access !== before) cappedByHelper = true;
    if (cappedByHelper) accessSource = 'helper_ceiling';
    try {
      const bounded = helperExecutionPolicy(policy(), facts.parentExecutionPolicy, cap.access);
      if (bounded.sandbox && !sandbox.value) sandbox = { value: bounded.sandbox, source: 'parent' };
      if (bounded.approvalPolicy && !approvalPolicy.value) approvalPolicy = { value: bounded.approvalPolicy, source: 'parent' };
      if (executionPolicyReason(provider, 'chat', policy()) && (sandbox.value || approvalPolicy.value)) refuse('execution_policy');
    } catch (error: unknown) { // telemetry-exempt: the plan reports the refusal; the start raises the message.
      void error;
      refuse('execution_policy');
    }
  }

  // Runtime.
  const preference = resolveRuntimeModePure(provider, saved?.runtimeMode, settings);
  const runtimeSource: LaunchPlan['runtime']['source'] = !settings.chatEnabled ? 'chat_disabled'
    : saved?.runtimeMode ? 'record'
      : settings.providerRuntime[provider]?.mode ? 'provider_setting' : 'default';
  const chatEligible = request.kind === 'durable' || !!request.interactive;
  let fallbackReason: RuntimeFallbackReason | undefined;
  let willUseChat = false;
  const fallBack = (reason: RuntimeFallbackReason): void => {
    fallbackReason = reason;
    if (chatFailsExplicitly(provider)) refuse('chat_start_failed');
  };
  if (!chatEligible) fallbackReason = 'kind';
  else if (!settings.chatEnabled) fallbackReason = 'chat_disabled';
  else if (preference.mode === 'chat') {
    if (providerDescriptor(provider)?.terminalOnlyHooks && facts.copilotTerminalHooks) refuse('chat_hooks_conflict');
    // With no driver there is no chat to fail, so every CLI opens the terminal.
    if (facts.chatCandidates?.length === 0) fallbackReason = 'no_driver';
    // A CLI with no lookup always opens the terminal; a failed lookup is a chat failure.
    else if (facts.cliBinary === 'no_lookup') fallbackReason = 'binary_missing';
    else if (facts.cliBinary === 'lookup_failed') fallBack('binary_missing');
    else if ((sandbox.value || approvalPolicy.value) && facts.chatCliVersion !== undefined
      && !supportsIndependentCodexPolicy(facts.chatCliVersion ?? undefined)) fallBack('start_failed');
    else if (facts.chatOutcome?.started === false) fallBack(facts.chatOutcome.reason);
    else willUseChat = true;
  }
  const selectedDriver = !willUseChat ? undefined
    : facts.chatOutcome?.started ? facts.chatOutcome.driver : facts.chatCandidates?.[0];

  // Managed lanes with their own runtime rules.
  if (transition && preference.mode !== 'terminal') refuse('managed_requires_terminal');
  if (strictDelivery && chatEligible && preference.mode === 'chat' && !willUseChat) refuse('managed_no_terminal_fallback');

  const unattended = request.kind === 'quick' && !!request.headless && !request.interactive;
  const wantsHeadless = !willUseChat && request.kind === 'quick' && !request.interactive
    && (settings.quickSpawnMode === 'headless' || unattended);
  const eligible = facts.headlessCommandEligible ?? (settings.mode !== 'spawn' || !!request.mission);
  const headless = wantsHeadless && facts.headlessCapable !== false && eligible;
  if (unattended && !headless) refuse('headless_unavailable');
  const runner: 'chat' | 'pty' | 'headless' = willUseChat ? 'chat' : headless ? 'headless' : 'pty';

  const requested = facts.configUnreadable ? 'ask' : asked.level;
  let effective: AccessLevel = access;
  let clampedByRuntime = false;
  if (runner === 'chat') {
    // The driver gets the level as is; one it doesn't have asks first, or fails to start.
    if (!accessLevelsFor(provider, 'chat').includes(access)) {
      effective = 'ask';
      clampedByRuntime = true;
      if (chatFailsExplicitly(provider)) refuse('chat_start_failed');
    }
  } else if (runner === 'headless') {
    // Antigravity runs headless only on an existing Full access grant.
    if (providerDescriptor(provider)?.headlessRequiresFullAccess && access !== 'full_access') refuse('access_unavailable');
    // A headless run can't ask: below Full access it runs at Auto's permission mode.
    launch = { freeAgentMode: launch.freeAgentMode, permissionMode: legacyLaunchFor(access).permissionMode };
  } else if (!legacyRecord) {
    const startable = startableAccess(access, provider, 'terminal');
    if (helper && ACCESS_LEVELS.indexOf(startable) > ACCESS_LEVELS.indexOf(access)) {
      refuse('access_above_terminal_ceiling');
    } else if (startable !== access) {
      effective = startable;
      clampedByRuntime = true;
      launch = legacyLaunchFor(startable, 'auto');
    }
  } else if (providerDescriptor(provider)?.refusesUnsupportedTerminalAccess && !accessLevelsFor(provider, 'terminal').includes(access)) {
    // Not clamped for a pre-#2761 record, and this CLI refuses a level it lacks.
    refuse('access_unavailable');
  }
  if (clampedByRuntime) accessSource = 'runtime_clamp';

  if (runner !== 'chat' && (sandbox.value || approvalPolicy.value)
    && executionPolicyReason(provider, runner === 'headless' ? 'headless' : 'terminal', policy(), runner === 'pty' && !!request.resume)) {
    refuse('execution_policy');
  }

  // The launch wrapper and its MCP selection. Chat never gets the wrapper.
  const wrapper = !!settings.launchWrapper;
  const mcpIds: LaunchPlan['mcp']['mcpIds'] = !wrapper ? { value: [], source: 'none' }
    : saved?.mcpIds ? { value: saved.mcpIds, source: 'record' }
      : { value: settings.defaultMcps ?? [], source: 'project' };
  const mcpConfigs: LaunchPlan['mcp']['mcpConfigs'] = !wrapper ? { value: {}, source: 'none' }
    : saved?.mcpConfigs ? { value: saved.mcpConfigs, source: 'record' }
      : { value: settings.projectMcpConfigs ?? {}, source: 'project' };
  const mapped = !!settings.launchWrapper?.orchestratorMap[provider];
  const enabled = !refusal && mapped && runner !== 'chat' && facts.wrapperValid !== false;

  const starts = !refusal;
  const parameter = (value: Sourced<string | undefined>, reaches: boolean): LaunchParameter =>
    ({ ...value, applied: starts && reaches && !!value.value });
  const agentSource = parameter(requestedValue(request.agentSource, saved?.agentSource), runner === 'pty');
  const needsHomeExpansion = /^~($|[/\\])/.test(agentSource.value ?? '');
  const forwarded = !agentSource.applied ? undefined : needsHomeExpansion ? facts.expandedAgentSource : agentSource.value;

  return {
    ...(refusal && { refusal }),
    orchestrator,
    model,
    effort: parameter(effort, runner !== 'headless'),
    contextWindow: { ...parameter(contextWindow, runner !== 'headless'), ...(droppedContext && { dropped: droppedContext }) },
    runtime: {
      mode: preference.mode,
      ...(preference.driver && { driver: preference.driver }),
      ...(starts && selectedDriver && { selectedDriver }),
      willUseChat: starts && willUseChat,
      ...(starts && willUseChat && { chatStart: facts.chatOutcome ? 'confirmed' as const : 'unprobed' as const }),
      process: starts ? runner : 'none',
      ...(fallbackReason && { fallbackReason }),
      source: runtimeSource,
    },
    access: {
      requested,
      effective,
      legacyRecord,
      freeAgentMode: launch.freeAgentMode,
      permissionMode: launch.permissionMode,
      cappedByHelper,
      clampedByRuntime,
      configUnreadable: !!facts.configUnreadable,
      source: accessSource,
    },
    executionPolicy: { sandbox, approvalPolicy },
    mcp: { enabled, mcpIds, mcpConfigs, source: enabled ? 'wrapper' : 'none' },
    agentFile: parameter(requestedValue(request.agentFile, saved?.agentFile), runner === 'pty'),
    agentSource: { ...agentSource, needsHomeExpansion, ...(forwarded !== undefined && { forwarded }) },
  };
}
