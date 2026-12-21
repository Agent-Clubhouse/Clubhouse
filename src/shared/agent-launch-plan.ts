/**
 * What an agent's next start uses, and where each value comes from (#5462).
 *
 * A pure copy of the rules `spawnAgent` and `tryStartChatAgent` apply today
 * (main/services/agent-system.ts and agent-runtime/chat-spawn.ts). The caller
 * reads the record, the settings and the machine facts; nothing here reads,
 * writes, migrates or probes. No start or reader calls it yet: consumers move
 * over one at a time.
 */

import {
  ACCESS_LEVELS, accessForLegacyToggle, accessFromLegacy, accessLevelsFor, isAccessLevel, legacyLaunchFor,
  savedAccess, startableAccess, type AccessLevel,
} from './agent-access';
import { isEffortValue } from './agent-helpers';
import type { AgentRuntimeMode, ChatDriverId, ChatRuntimeSettings } from './chat';
import { chatFailsExplicitly } from './chat/start-failure';
import {
  executionPolicyReason, helperExecutionPolicy, type AgentApprovalPolicy, type AgentSandbox, type ExecutionPolicy,
} from './execution-policy';
import {
  effectiveHelperRequestedAccess, isLowerAccess, launchAccessFor, providerAccessLevel, rankHelperLaunch,
  type HelperAccessResolution, type HelperLaunch,
} from './orchestration-policy';
import { ANTIGRAVITY_PROVIDER_ID } from './providers/antigravity';
import type {
  DurableAgentConfig, FreeAgentPermissionMode, LaunchWrapperConfig, OrchestratorId, SpawnMode,
} from './types';

/** The app default CLI, as main's agent registry has it. */
const APP_DEFAULT_ORCHESTRATOR: OrchestratorId = 'claude-code';

/** The saved agent fields a start reads. A quick agent has no record. */
export type LaunchRecord = Partial<Pick<DurableAgentConfig,
  | 'orchestrator' | 'model' | 'effort' | 'contextWindow' | 'runtimeMode' | 'access' | 'freeAgentMode'
  | 'sandbox' | 'approvalPolicy' | 'mcpIds' | 'mcpConfigs' | 'agentFile' | 'agentSource'
  | 'parentAgentId' | 'requestedAccess' | 'managed' | 'providerTransition'>>;

/** What this start was asked for. A passive reader passes only `kind`. */
export interface LaunchRequest extends ExecutionPolicy {
  kind: 'durable' | 'quick';
  /** A quick agent someone talks to; it follows the Chat / CLI setting. */
  interactive?: boolean;
  /** A quick agent no one watches; it never opens a terminal. */
  headless?: boolean;
  resume?: boolean;
  strictManagedDelivery?: boolean;
  orchestrator?: OrchestratorId;
  model?: string;
  effort?: string;
  access?: AccessLevel;
  freeAgentMode?: boolean;
  permissionMode?: FreeAgentPermissionMode;
  agentFile?: string;
  agentSource?: string;
}

export interface LaunchSettings {
  request: LaunchRequest;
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
  cliAvailable?: boolean;
  /** Whether a chat driver resolves for the preferred driver. */
  chatDriverAvailable?: boolean;
  cliBinaryFound?: boolean;
  headlessCapable?: boolean;
  /** Whether the launch wrapper passes validation for this CLI. */
  wrapperValid?: boolean;
  /** The CLI's catalog no longer offers the saved context choice. */
  contextWindowRejected?: boolean;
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

export type RuntimeFallbackReason = 'kind' | 'chat_disabled' | 'no_driver' | 'binary_missing';

export type LaunchRefusal =
  | 'config_unreadable'
  | 'cli_unavailable'
  | 'execution_policy'
  | 'managed_requires_terminal'
  | 'managed_delivery_unsupported'
  | 'managed_no_terminal_fallback'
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
  contextWindow: LaunchParameter;
  runtime: {
    /** The Chat / CLI preference, as `resolveRuntimeMode` answers it. */
    mode: AgentRuntimeMode;
    driver?: ChatDriverId;
    willUseChat: boolean;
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
  agentSource: LaunchParameter;
}

/** The rule `resolveRuntimeMode` applies, with its two settings passed in. */
export function resolveRuntimeModePure(
  provider: string,
  agentOverride: AgentRuntimeMode | undefined,
  settings: Pick<LaunchSettings, 'chatEnabled' | 'providerRuntime'>,
): { mode: AgentRuntimeMode; driver?: ChatDriverId } {
  if (!settings.chatEnabled) return { mode: 'terminal' };
  const setting = settings.providerRuntime[provider];
  // Copilot has one chat driver; a saved one from an older build is never read.
  const driver: ChatDriverId | undefined = provider === 'copilot-cli' ? 'copilot_sdk' : setting?.driver;
  return {
    mode: agentOverride ?? setting?.mode ?? 'chat',
    ...(driver ? { driver } : {}),
  };
}

/** Request, then the saved agent, then the project, then the app default. */
export function resolveLaunchOrchestrator(
  record: LaunchRecord | null | undefined,
  settings: Pick<LaunchSettings, 'request' | 'projectOrchestrator'>,
): LaunchPlan['orchestrator'] {
  if (settings.request.orchestrator) return { value: settings.request.orchestrator, source: 'override' };
  if (record?.orchestrator) return { value: record.orchestrator, source: 'record' };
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
  if (facts.cliAvailable === false) refuse('cli_unavailable');

  const orchestrator = resolveLaunchOrchestrator(saved, settings);
  const provider = orchestrator.value;

  // Model, effort and context choice belong to one CLI, so a reroute leaves the saved ones behind.
  const rerouted = facts.reroute !== undefined;
  const model = requestedValue(request.model, rerouted ? undefined : saved?.model);
  // A saved effort wins over the caller's.
  const effort: Sourced<string | undefined> = !rerouted && isEffortValue(saved?.effort)
    ? { value: saved.effort, source: 'record' }
    : { value: request.effort, source: request.effort === undefined ? 'default' : 'override' };
  const contextDropped = facts.reroute?.kind === 'durable_auto'
    || (facts.reroute?.kind === 'helper_auto' && facts.reroute.cliChanged)
    || !!facts.contextWindowRejected;
  const contextWindow: Sourced<string | undefined> = saved?.contextWindow && !contextDropped
    ? { value: saved.contextWindow, source: 'record' }
    : { value: undefined, source: 'default' };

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
  if (!chatEligible) fallbackReason = 'kind';
  else if (!settings.chatEnabled) fallbackReason = 'chat_disabled';
  else if (preference.mode === 'chat') {
    if (facts.chatDriverAvailable === false) fallbackReason = 'no_driver';
    else if (facts.cliBinaryFound === false) {
      fallbackReason = 'binary_missing';
      if (chatFailsExplicitly(provider)) refuse('chat_start_failed');
    } else willUseChat = true;
  }

  // Managed lanes with their own runtime rules.
  const transition = !!saved?.providerTransition;
  const strictDelivery = !transition && !!request.strictManagedDelivery && !!saved?.managed;
  if (transition && preference.mode !== 'terminal') refuse('managed_requires_terminal');
  if ((transition || strictDelivery) && (settings.launchWrapper || request.agentFile || request.agentSource || saved?.agentFile || saved?.agentSource)) {
    refuse('managed_delivery_unsupported');
  }
  if (strictDelivery && chatEligible && preference.mode === 'chat' && !willUseChat) refuse('managed_no_terminal_fallback');

  const unattended = request.kind === 'quick' && !!request.headless && !request.interactive;
  const wantsHeadless = !willUseChat && request.kind === 'quick' && !request.interactive
    && (settings.quickSpawnMode === 'headless' || unattended);
  const headless = wantsHeadless && facts.headlessCapable !== false;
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
    if (provider === ANTIGRAVITY_PROVIDER_ID && access !== 'full_access') refuse('access_unavailable');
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
  } else if (provider === ANTIGRAVITY_PROVIDER_ID && !accessLevelsFor(provider, 'terminal').includes(access)) {
    // Not clamped for a pre-#2761 record, and this CLI refuses a level it lacks.
    refuse('access_unavailable');
  }
  if (clampedByRuntime) accessSource = 'runtime_clamp';

  if (runner !== 'chat' && (sandbox.value || approvalPolicy.value)
    && executionPolicyReason(provider, runner === 'headless' ? 'headless' : 'terminal', policy(), !!request.resume)) {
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
  const enabled = !refusal && wrapper && runner !== 'chat' && facts.wrapperValid !== false;

  const starts = !refusal;
  const parameter = (value: Sourced<string | undefined>, reaches: boolean): LaunchParameter =>
    ({ ...value, applied: starts && reaches && !!value.value });

  return {
    ...(refusal && { refusal }),
    orchestrator,
    model,
    effort: parameter(effort, runner !== 'headless'),
    contextWindow: parameter(contextWindow, runner !== 'headless'),
    runtime: {
      mode: preference.mode,
      ...(preference.driver && { driver: preference.driver }),
      willUseChat: starts && willUseChat,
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
    agentSource: parameter(requestedValue(request.agentSource, saved?.agentSource), runner === 'pty'),
  };
}
