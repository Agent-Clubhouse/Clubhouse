import type { FreeAgentPermissionMode, HelperCascadeResult } from './types';
import type { PermissionLevel } from './chat/capabilities';
import { ACCESS_LEVELS as FIVE_LEVELS, accessFromLegacy, isAccessLevel as isFiveLevel, isLegacyFreeAgent, type AccessLevel } from './agent-access';

/**
 * Orchestration policy (#2228): whether an agent may start and manage helper
 * agents, what access its helpers get, how much the user is asked, and how
 * many helpers it may run. Pure types and functions shared by main and
 * renderer; the main side lives in services/orchestration-policy.ts.
 */

/**
 * The launch access an agent runs with, lowest first:
 * - `standard`: Free Agent Mode off, the CLI asks for permissions.
 * - `auto`: Free Agent Mode on with the `auto` permission mode.
 * - `bypass`: Free Agent Mode on with `skip-all` (no permission prompts).
 */
export type AgentAccessLevel = 'standard' | 'auto' | 'bypass';

export const ACCESS_LEVELS: readonly AgentAccessLevel[] = ['standard', 'auto', 'bypass'];

/**
 * A helper's access: `same` as the orchestrator (the default, including
 * bypass), or a fixed level. A fixed level is a ceiling request only; the
 * helper never gets more than its orchestrator has at start time.
 */
export type OrchestrationAccess = 'same' | AgentAccessLevel;

/**
 * How much the user is asked:
 * - `hands-off` (default): no approvals; the orchestrator may still ask.
 * - `ask-before-start`: helper starts wait for a batched approval.
 * - `ask-everything`: starts and every dispose come to the user.
 */
export type OrchestrationControl = 'hands-off' | 'ask-before-start' | 'ask-everything';

export const ORCHESTRATION_CONTROLS: readonly OrchestrationControl[] = ['hands-off', 'ask-before-start', 'ask-everything'];

export interface OrchestrationPolicy {
  /** "Let this agent orchestrate": exposes the orchestration MCP tools. */
  orchestrate: boolean;
  access: OrchestrationAccess;
  control: OrchestrationControl;
  /** Live helpers this agent may have at once. */
  maxHelpers: number;
  /** "Cross-project helpers" (#2512): may start helpers in other registered projects. */
  crossProjectHelpers: boolean;
  /**
   * "Connect to Dispatcher" (#2534): the Dispatcher may message this agent and
   * get its reports. Independent of `orchestrate`, which only supplies its
   * default (#2578), and always false on a helper: see resolveOrchestrationPolicy.
   */
  connectToDispatcher: boolean;
  /**
   * "Auto provider" (#2671): this agent's `cli: "auto"` may pick a helper's
   * provider. Unset follows the app setting. A project can only turn it off:
   * see decideHelperAuto, and services/helper-routing.ts for the rest.
   */
  autoHelpers: boolean;
}

/**
 * What is stored on DurableAgentConfig.orchestration: only the fields set
 * explicitly. Unset fields fall back to ORCHESTRATION_DEFAULTS.
 */
export type OrchestrationPolicyConfig = Partial<OrchestrationPolicy>;

export const DEFAULT_MAX_HELPERS = 5;
/** Default app-wide cap on live helpers across every orchestrator. */
export const DEFAULT_GLOBAL_HELPER_CAP = 20;
/** Default app-wide concurrency cap for Dispatcher controller helpers (#4749), separate from project orchestrator caps. */
export const DEFAULT_CONTROLLER_HELPER_CAP = 5;
/** Upper bound accepted for either limit, so a typo can't mean "unlimited". */
export const MAX_HELPER_LIMIT = 100;

/** The most helpers one agent may have: the app cap, and never above the hard limit. */
export function maxHelpersCeiling(globalCap: number): number {
  return Math.max(1, Math.min(MAX_HELPER_LIMIT, globalCap));
}

export const ORCHESTRATION_DEFAULTS: Readonly<OrchestrationPolicy> = Object.freeze({
  orchestrate: false,
  access: 'same',
  control: 'hands-off',
  maxHelpers: DEFAULT_MAX_HELPERS,
  crossProjectHelpers: false,
  connectToDispatcher: false,
  autoHelpers: false,
});

/** The refusal an orchestration tool returns for an agent with orchestration off. */
export const ORCHESTRATION_OFF_MESSAGE = 'Orchestration is turned off for this agent.';

/** The refusal a cross-project tool returns for an agent with cross-project helpers off. */
export const CROSS_PROJECT_OFF_MESSAGE = 'Cross-project helpers are turned off for this agent.';

/**
 * The refusal for any Clubhouse tool from a caller the call gate doesn't know,
 * such as an agent whose settings couldn't be read at its start: see
 * clubhouse-mcp/mcp-call-gate. The Clubhouse MCP itself is always on.
 */
export const MCP_CALLER_UNKNOWN_MESSAGE = 'Clubhouse couldn\'t read this agent\'s settings, so Clubhouse tools are unavailable. Restart the agent, or tell the user.';

/** Where each field of a resolved policy came from. */
export type OrchestrationPolicySource = 'agent' | 'default';

export interface ResolvedOrchestrationPolicy extends OrchestrationPolicy {
  sources: Record<keyof OrchestrationPolicy, OrchestrationPolicySource>;
  /** Whether `cli: "auto"` would work for this agent, once the app and the project have had their say. Set by the main side. */
  autoEffective?: { effective: boolean; reason?: HelperAutoOffReason; source: HelperAutoSource };
}

/**
 * `mcp_off` is kept as a code only, so an older saved helper decision still
 * reads: the Clubhouse MCP always runs, so nothing decides it any more.
 */
export type HelperAutoOffReason = 'not_enabled' | 'project_off' | 'orchestration_off' | 'mcp_off' | 'dispatcher_locked';
export type HelperAutoSource = 'agent' | 'project' | 'app' | 'default' | 'mcp_off' | 'dispatcher_locked';

/**
 * Whether `cli: "auto"` is allowed for an agent (#2671). A project's `off`,
 * which never turns it on. Then the agent's own switch, then the app's. A
 * repository's files can't spend another provider's quota, so nothing in one
 * enables this.
 */
export function decideHelperAuto(input: {
  app: boolean;
  projectOff: boolean;
  policy?: Pick<ResolvedOrchestrationPolicy, 'orchestrate' | 'autoHelpers' | 'sources'>;
}): { effective: boolean; reason?: HelperAutoOffReason; source: HelperAutoSource } {
  const { app, projectOff, policy } = input;
  if (projectOff) return { effective: false, source: 'project', reason: 'project_off' };
  const own = policy?.sources.autoHelpers === 'agent' ? policy.autoHelpers : undefined;
  if (policy && !policy.orchestrate) return { effective: false, source: own !== undefined ? 'agent' : app ? 'app' : 'default', reason: 'orchestration_off' };
  if (own !== undefined) return own ? { effective: true, source: 'agent' } : { effective: false, source: 'agent', reason: 'not_enabled' };
  return app ? { effective: true, source: 'app' } : { effective: false, source: 'default', reason: 'not_enabled' };
}

/**
 * Explicit Auto policy for Dispatcher controller helpers (#4749), replacing
 * `dispatcher_locked`: follows the app-wide Auto switch while still honoring
 * a target project's explicit `helperAuto: 'off'`.
 */
export function decideControllerHelperAuto(input: {
  app: boolean;
  projectOff: boolean;
}): { effective: boolean; reason?: HelperAutoOffReason; source: HelperAutoSource } {
  return decideHelperAuto({ app: input.app, projectOff: input.projectOff });
}

function isAccess(value: unknown): value is OrchestrationAccess {
  return value === 'same' || (ACCESS_LEVELS as readonly unknown[]).includes(value);
}

function isControl(value: unknown): value is OrchestrationControl {
  return (ORCHESTRATION_CONTROLS as readonly unknown[]).includes(value);
}

function isLimit(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_HELPER_LIMIT;
}

/**
 * Keep only the valid fields of a stored or front-matter policy. Returns
 * undefined when nothing valid is left. Never throws.
 */
export function normalizeOrchestrationConfig(raw: unknown): OrchestrationPolicyConfig | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const out: OrchestrationPolicyConfig = {};
  if (typeof r.orchestrate === 'boolean') out.orchestrate = r.orchestrate;
  if (isAccess(r.access)) out.access = r.access;
  if (isControl(r.control)) out.control = r.control;
  if (isLimit(r.maxHelpers)) out.maxHelpers = r.maxHelpers;
  if (typeof r.crossProjectHelpers === 'boolean') out.crossProjectHelpers = r.crossProjectHelpers;
  if (typeof r.connectToDispatcher === 'boolean') out.connectToDispatcher = r.connectToDispatcher;
  if (typeof r.autoHelpers === 'boolean') out.autoHelpers = r.autoHelpers;
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Validate a policy patch from IPC or a tool. Unlike normalize, an invalid
 * field is an error, so a bad request never half-applies. `null` for a field
 * clears it back to the default value.
 */
export function validateOrchestrationPatch(raw: unknown): { [K in keyof OrchestrationPolicy]?: OrchestrationPolicy[K] | null } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Orchestration policy must be an object');
  const r = raw as Record<string, unknown>;
  const out: { [K in keyof OrchestrationPolicy]?: OrchestrationPolicy[K] | null } = {};
  for (const [key, value] of Object.entries(r)) {
    if (value === undefined) continue;
    switch (key) {
      case 'orchestrate':
        if (value !== null && typeof value !== 'boolean') throw new Error('orchestrate must be a boolean');
        out.orchestrate = value as boolean | null;
        break;
      case 'access':
        if (value !== null && !isAccess(value)) throw new Error(`access must be one of same, ${ACCESS_LEVELS.join(', ')}`);
        out.access = value as OrchestrationAccess | null;
        break;
      case 'control':
        if (value !== null && !isControl(value)) throw new Error(`control must be one of ${ORCHESTRATION_CONTROLS.join(', ')}`);
        out.control = value as OrchestrationControl | null;
        break;
      case 'maxHelpers':
        if (value !== null && !isLimit(value)) throw new Error(`maxHelpers must be a whole number from 1 to ${MAX_HELPER_LIMIT}`);
        out.maxHelpers = value as number | null;
        break;
      case 'crossProjectHelpers':
        if (value !== null && typeof value !== 'boolean') throw new Error('crossProjectHelpers must be a boolean');
        out.crossProjectHelpers = value as boolean | null;
        break;
      case 'connectToDispatcher':
        if (value !== null && typeof value !== 'boolean') throw new Error('connectToDispatcher must be a boolean');
        out.connectToDispatcher = value as boolean | null;
        break;
      case 'autoHelpers':
        if (value !== null && typeof value !== 'boolean') throw new Error('autoHelpers must be a boolean');
        out.autoHelpers = value as boolean | null;
        break;
      default:
        throw new Error(`Unknown orchestration policy field: ${key}`);
    }
  }
  return out;
}

/** Apply a validated patch to a stored config. Returns undefined when nothing is left set. */
export function applyOrchestrationPatch(
  stored: OrchestrationPolicyConfig | undefined,
  patch: ReturnType<typeof validateOrchestrationPatch>,
): OrchestrationPolicyConfig | undefined {
  const next: Record<string, unknown> = { ...(stored ?? {}) };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete next[key];
    else next[key] = value;
  }
  return normalizeOrchestrationConfig(next);
}

/**
 * Resolve a policy: the agent's own fields, then ORCHESTRATION_DEFAULTS.
 * (The persona layer that sat between them was retired in #2901: the switch
 * to managed and the startup pass wrote what it decided to agents' own fields
 * first, see managed-agents/legacy-migration.)
 *
 * An unset `connectToDispatcher` follows the resolved `orchestrate` (#2578),
 * with `default` as its source, so agents that orchestrate connect without a
 * bulk write.
 *
 * A helper talks only to its parent, so with `helper` it is always false,
 * whatever the agent says. Its source is `default` then, since no
 * stored value is in effect.
 */
export function resolveOrchestrationPolicy(
  agentConfig: OrchestrationPolicyConfig | undefined,
  options: { helper?: boolean } = {},
): ResolvedOrchestrationPolicy {
  const agent = normalizeOrchestrationConfig(agentConfig) ?? {};
  const keys = Object.keys(ORCHESTRATION_DEFAULTS) as Array<keyof OrchestrationPolicy>;
  const policy = { ...ORCHESTRATION_DEFAULTS } as OrchestrationPolicy;
  const sources = {} as ResolvedOrchestrationPolicy['sources'];
  for (const key of keys) {
    if (agent[key] !== undefined) {
      (policy as unknown as Record<string, unknown>)[key] = agent[key];
      sources[key] = 'agent';
    } else {
      sources[key] = 'default';
    }
  }
  if (options.helper) {
    policy.connectToDispatcher = false;
    sources.connectToDispatcher = 'default';
  } else if (sources.connectToDispatcher === 'default') {
    policy.connectToDispatcher = policy.orchestrate;
  }
  return { ...policy, sources };
}

// ── Access ───────────────────────────────────────────────────────────────

/** The launch settings an agent starts or runs with, as spawnAgent takes them. */
export interface AgentLaunchAccess {
  freeAgentMode: boolean;
  /**
   * Always set on settings Clubhouse produces for a helper, even with Free
   * Agent Mode off: an unset mode is filled from project settings at spawn,
   * and some providers read it without Free Agent Mode (Copilot adds
   * --allow-all-tools for skip-all).
   */
  permissionMode: FreeAgentPermissionMode;
  /**
   * The five-level Access level (#2761) it runs at, when known. The three ranks
   * above can't tell Plan, Ask first and Auto-accept edits apart, so the
   * helper ceiling compares this when both sides have it (#3000).
   */
  access?: AccessLevel;
}

/** The five-level level of launch settings: the recorded one, else what the legacy pair gives. */
export function fiveLevelOf(launch: { freeAgentMode?: boolean; permissionMode?: FreeAgentPermissionMode; access?: AccessLevel } | undefined): AccessLevel {
  if (launch?.access && isFiveLevel(launch.access)) return launch.access;
  return accessFromLegacy(launch?.freeAgentMode, launch?.permissionMode);
}

/** The lower of two Access levels. */
export function lowerFiveLevel(a: AccessLevel, b: AccessLevel): AccessLevel {
  return FIVE_LEVELS.indexOf(a) <= FIVE_LEVELS.indexOf(b) ? a : b;
}

/** What start_helper saved as asked for: a saved policy value, or an Access level (#3000). */
export type HelperRequestedAccess = AgentAccessLevel | AccessLevel;

/** A level start_helper may ask for: `same`, one of the saved policy values, or an Access level (#3000). */
export function helperAccessRequest(value: unknown): { legacy: AgentAccessLevel; access: AccessLevel } | undefined {
  if (isFiveLevel(value)) {
    const legacy: AgentAccessLevel = value === 'full_access' ? 'bypass' : value === 'auto' ? 'auto' : 'standard';
    return { legacy, access: value };
  }
  if (value === 'standard') return { legacy: 'standard', access: 'ask' };
  if (value === 'auto') return { legacy: 'auto', access: 'auto' };
  if (value === 'bypass') return { legacy: 'bypass', access: 'full_access' };
  return undefined;
}

/**
 * Encode a five-level Access level for `requestedAccess` (#3000): uses the
 * legacy policy value when there is one (`standard`, `auto`, `bypass`), so an
 * older Clubhouse after a rollback still reads it.
 */
export function helperRequestedAccessFor(level: AccessLevel): HelperRequestedAccess {
  if (level === 'plan' || level === 'auto_edit') return level;
  return level === 'full_access' ? 'bypass' : level === 'auto' ? 'auto' : 'standard';
}

/**
 * The effective requested access ceiling for a helper record (#5260).
 *
 * Rules (fail-closed on any ambiguity, disagreement, or malformed field):
 * - Malformed `access`, `requestedAccess`, or `freeAgentMode` fails closed to at
 *   most Ask first (`standard`), never raising a lower valid `plan` ceiling.
 * - Explicit canonical `access` with matching `freeAgentMode` is unconditionally
 *   authoritative over `requestedAccess` — preserving pre-fix human upgrades
 *   (still bounded by the orchestrator's live ceiling and policy in
 *   `rankHelperLaunch`), pre-fix human downgrades, and indistinguishable
 *   creation-time clamps without silently restoring higher access on later wakes.
 * - Disagreement between `access` and `freeAgentMode` (an older client toggled
 *   only the legacy flag) honors the lowest of `access`, the legacy flag, and
 *   `requestedAccess` so disagreement never escalates.
 * - Legacy pre-#2761 helpers without `access` preserve `requestedAccess` (#2256),
 *   except an explicit `freeAgentMode: false` caps it to at most Ask first.
 */
export function effectiveHelperRequestedAccess(
  helper: { access?: unknown; freeAgentMode?: unknown; requestedAccess?: unknown } | null | undefined,
): HelperRequestedAccess | undefined {
  if (!helper) return undefined;
  const hasAccess = helper.access !== undefined;
  const hasReq = helper.requestedAccess !== undefined;
  const hasFam = helper.freeAgentMode !== undefined;
  const validAccess = hasAccess && isFiveLevel(helper.access) ? helper.access : undefined;
  const validReq = hasReq ? helperAccessRequest(helper.requestedAccess)?.access : undefined;
  if ((hasAccess && !validAccess) || (hasReq && !validReq) || (hasFam && typeof helper.freeAgentMode !== 'boolean')) {
    let safe: AccessLevel = 'ask';
    if (validAccess) safe = lowerFiveLevel(safe, validAccess);
    if (validReq) safe = lowerFiveLevel(safe, validReq);
    return helperRequestedAccessFor(safe);
  }

  if (validAccess) {
    const famOn = helper.freeAgentMode === true;
    if (isLegacyFreeAgent(validAccess) === famOn) {
      return helperRequestedAccessFor(validAccess);
    }
    const legacyLevel: AccessLevel = famOn ? 'auto' : 'ask';
    let lowest = lowerFiveLevel(validAccess, legacyLevel);
    if (validReq) lowest = lowerFiveLevel(lowest, validReq);
    return helperRequestedAccessFor(lowest);
  }

  if (helper.freeAgentMode === false) {
    return helperRequestedAccessFor(validReq ? lowerFiveLevel('ask', validReq) : 'ask');
  }
  return hasReq ? (helper.requestedAccess as HelperRequestedAccess) : undefined;
}

/**
 * The access level of a running agent's launch settings. Anything not known
 * to be higher reads as standard: Free Agent Mode with no recorded mode is
 * standard, never bypass.
 */
export function accessLevelOf(launch: { freeAgentMode?: boolean; permissionMode?: FreeAgentPermissionMode } | undefined): AgentAccessLevel {
  if (!launch?.freeAgentMode) return 'standard';
  if (launch.permissionMode === 'skip-all') return 'bypass';
  if (launch.permissionMode === 'auto') return 'auto';
  return 'standard';
}

/** The launch settings for an access level, with the permission mode pinned. */
export function launchAccessFor(level: AgentAccessLevel): AgentLaunchAccess {
  switch (level) {
    case 'standard': return { freeAgentMode: false, permissionMode: 'auto' };
    case 'auto': return { freeAgentMode: true, permissionMode: 'auto' };
    case 'bypass': return { freeAgentMode: true, permissionMode: 'skip-all' };
  }
}

/**
 * The access a provider's real launch flags give for these settings, in
 * terminal and chat. Checked against the provider mappings:
 * - claude-code: FAM off, no flags; auto, --permission-mode auto (chat
 *   `auto`); skip-all, --dangerously-skip-permissions (chat
 *   bypassPermissions).
 * - codex-cli: FAM off, no flags; auto, workspace-write sandbox with no
 *   approvals; skip-all, --dangerously-bypass-approvals-and-sandbox.
 * - copilot-cli: any FAM adds --yolo --autopilot (allow everything), and
 *   skip-all adds --allow-all-tools even with FAM off. Copilot chat has no
 *   `auto` level, only ask and allow-all. So FAM ranks as bypass, and
 *   skip-all without FAM as auto.
 * - antigravity-cli: no `auto` level (#3791). FAM off always starts in default
 *   (Ask first) regardless of legacy permissionMode; FAM on maps skip-all to
 *   Full access (--dangerously-skip-permissions) and refuses Auto, so any FAM
 *   ranks as bypass and an Auto ceiling lowers to standard rather than failing
 *   or escalating.
 * An unknown provider is ranked like Copilot, the most permissive mapping.
 */
export function providerAccessLevel(
  providerId: string | undefined,
  launch: { freeAgentMode?: boolean; permissionMode?: FreeAgentPermissionMode },
): AgentAccessLevel {
  if (providerId === 'claude-code' || providerId === 'codex-cli') {
    // Both read an unset mode with FAM as auto.
    if (!launch.freeAgentMode) return 'standard';
    return launch.permissionMode === 'skip-all' ? 'bypass' : 'auto';
  }
  if (providerId === 'antigravity-cli') {
    return launch.freeAgentMode ? 'bypass' : 'standard';
  }
  if (launch.freeAgentMode) return 'bypass';
  return launch.permissionMode === 'skip-all' ? 'auto' : 'standard';
}

/** A chat agent's live permission level as launch settings (lower levels read as standard). */
export function launchAccessForChatLevel(level: PermissionLevel): AgentLaunchAccess {
  switch (level) {
    case 'full_access': return { ...launchAccessFor('bypass'), access: level };
    case 'auto': return { ...launchAccessFor('auto'), access: level };
    default: return { ...launchAccessFor('standard'), access: level };
  }
}

function rank(level: AgentAccessLevel): number {
  return ACCESS_LEVELS.indexOf(level);
}

function lower(a: AgentAccessLevel, b: AgentAccessLevel): AgentAccessLevel {
  return rank(a) <= rank(b) ? a : b;
}

export interface HelperAccessResolution extends AgentLaunchAccess {
  level: AgentAccessLevel;
  /** The orchestrator's live level, the ceiling. Standard when it isn't running or its mode is unknown. */
  ceiling: AgentAccessLevel;
  /** The same ceiling on the five-level ladder (#3000): Ask first when it isn't running. */
  ceilingAccess: AccessLevel;
  /** The policy follows the orchestrator (`same`), so a helper gets its exact level. */
  followsOrchestrator?: boolean;
  /** True when the helper got less than the policy asked for. */
  clamped: boolean;
  /** The provider the level was ranked for. */
  helperProvider?: string;
}

/**
 * A helper's launch access. `orchestratorLive` is what the orchestrator runs
 * with now (undefined when it isn't running); `same` follows it, bypass
 * included, and a fixed level is lowered to it. The level is then lowered
 * until the helper provider's real flags don't exceed the ceiling, so a
 * Copilot helper of an `auto` orchestrator starts standard, not --yolo.
 */
export function resolveHelperAccess(
  orchestratorLive: { freeAgentMode?: boolean; permissionMode?: FreeAgentPermissionMode; access?: AccessLevel } | undefined,
  access: OrchestrationAccess,
  helperProvider?: string,
): HelperAccessResolution {
  const ceiling = accessLevelOf(orchestratorLive);
  const requested = access === 'same' ? ceiling : access;
  let level = lower(requested, ceiling);
  while (rank(level) > 0 && rank(providerAccessLevel(helperProvider, launchAccessFor(level))) > rank(ceiling)) {
    level = ACCESS_LEVELS[rank(level) - 1];
  }
  return {
    ...launchAccessFor(level),
    level,
    ceiling,
    ceilingAccess: fiveLevelOf(orchestratorLive),
    ...(access === 'same' && { followsOrchestrator: true }),
    clamped: rank(level) < rank(requested),
    ...(helperProvider && { helperProvider }),
  };
}

export function isAccessLevel(value: unknown): value is AgentAccessLevel {
  return (ACCESS_LEVELS as readonly unknown[]).includes(value);
}

/** True when `a` is a lower access level than `b`. */
export function isLowerAccess(a: AgentAccessLevel, b: AgentAccessLevel): boolean {
  return rank(a) < rank(b);
}

export interface HelperLaunch extends AgentLaunchAccess {
  /** What the helper's CLI really gets with these settings. */
  level: AgentAccessLevel;
  /** The five-level level it starts at (#3000): never above the orchestrator's, nor above what was asked. */
  access: AccessLevel;
  /** True when the helper got less than the policy or the request asked for. */
  clamped: boolean;
}

/**
 * The launch settings for a helper on `provider`: the policy's resolution
 * (already under the orchestrator's live ceiling), lowered to `requested`
 * (the access start_helper asked for) when that asks for less, then ranked
 * for the provider's real flags so the helper never gets more than the lower
 * of the two. `level` is the level those flags give.
 */
export function rankHelperLaunch(
  resolved: HelperAccessResolution,
  requested: string | undefined,
  provider: string | undefined,
): HelperLaunch {
  let target = resolved.level;
  const request = helperAccessRequest(requested);
  const asked = request?.legacy;
  if (asked && rank(asked) < rank(target)) target = asked;
  const ranked = resolveHelperAccess(launchAccessFor(target), 'same', provider);
  const launch = { freeAgentMode: ranked.freeAgentMode, permissionMode: ranked.permissionMode };
  const level = providerAccessLevel(provider, launch);
  const wanted = asked ?? resolved.level;
  // The five-level level (#3000): what was asked (or the policy's), never above the
  // orchestrator's live level. With Free Agent Mode on, the flags decide (Auto or Full
  // access, already ranked for the provider); off, Plan, Ask first and Auto-accept edits
  // stay as asked, and anything higher the provider lowered starts at Ask first.
  // With nothing asked, a policy at the orchestrator's rank follows its exact level (`same`).
  const wantedAccess = request?.access
    ?? (resolved.followsOrchestrator ? resolved.ceilingAccess : fiveLevelOf(launchAccessFor(resolved.level)));
  const capped = lowerFiveLevel(wantedAccess, resolved.ceilingAccess);
  const access = launch.freeAgentMode
    ? lowerFiveLevel(capped, fiveLevelOf(launch))
    : (capped === 'auto' || capped === 'full_access' ? 'ask' : capped);
  return {
    ...launch,
    level,
    access,
    clamped: resolved.clamped || rank(level) < rank(wanted) || FIVE_LEVELS.indexOf(access) < FIVE_LEVELS.indexOf(wantedAccess),
  };
}

// ── Limits ───────────────────────────────────────────────────────────────

export type HelperLimitCheck =
  | { ok: true; helperCount: number; totalHelperCount: number; maxHelpers: number; globalCap: number }
  | {
    ok: false;
    reason: 'orchestration-off' | 'agent-limit' | 'global-cap' | 'controller-cap';
    message: string;
    helperCount: number;
    totalHelperCount: number;
    maxHelpers: number;
    globalCap: number;
  };

/**
 * Whether an orchestrator may start one more helper: its live helpers must be
 * under its own limit, and live helpers app-wide under the global cap.
 */
export function checkHelperLimit(counts: {
  helperCount: number;
  totalHelperCount: number;
  maxHelpers: number;
  globalCap: number;
}): HelperLimitCheck {
  const { helperCount, totalHelperCount, maxHelpers, globalCap } = counts;
  if (helperCount >= maxHelpers) {
    return {
      ok: false,
      reason: 'agent-limit',
      message: `This agent already has ${helperCount} of ${maxHelpers} helpers. Dispose or hand off one before starting another.`,
      ...counts,
    };
  }
  if (totalHelperCount >= globalCap) {
    return {
      ok: false,
      reason: 'global-cap',
      message: `Clubhouse already has ${totalHelperCount} of ${globalCap} helpers running across all orchestrators.`,
      ...counts,
    };
  }
  return { ok: true, ...counts };
}

/**
 * Concurrency limit for Dispatcher controller helpers (#4749), separate from
 * project orchestrators' per-agent and global caps. Exceeding it refuses the
 * new start cleanly without stopping active helpers.
 */
export function checkControllerHelperLimit(counts: {
  helperCount: number;
  controllerCap: number;
}): HelperLimitCheck {
  const { helperCount, controllerCap } = counts;
  if (helperCount >= controllerCap) {
    return {
      ok: false,
      reason: 'controller-cap',
      message: `The Dispatcher controller already has ${helperCount} of ${controllerCap} helpers. Dispose or hand off one before starting another.`,
      helperCount,
      totalHelperCount: helperCount,
      maxHelpers: controllerCap,
      globalCap: controllerCap,
    };
  }
  return {
    ok: true,
    helperCount,
    totalHelperCount: helperCount,
    maxHelpers: controllerCap,
    globalCap: controllerCap,
  };
}

// ── Turning orchestration off ────────────────────────────────────────────

/** What happens to an agent's helpers when orchestration is turned off. */
export type OrchestrationOffChoice = 'keep' | 'dispose' | 'cancel';

/** An orchestrator's live direct helpers in one project. */
export interface HelperProjectGroup {
  projectPath: string;
  helperIds: string[];
}

/** An orchestrator's live direct helpers in every project, home project first. */
export interface HelperSummary {
  hasHelpers: boolean;
  helperIds: string[];
  projects: HelperProjectGroup[];
}

export interface SetOrchestrationPolicyResult {
  ok: boolean;
  message: string;
  policy?: ResolvedOrchestrationPolicy;
  /**
   * Set when the patch turns orchestration off while the agent has live
   * helpers. Nothing changed; call turnOffOrchestration with a choice.
   */
  needsHelperChoice?: { helperIds: string[]; projects: HelperProjectGroup[] };
  /**
   * Set when the patch turned cross-project helpers off while the agent has
   * live helpers in other projects: how many. Nothing is settled; they keep
   * running and can still be managed.
   */
  crossProjectHelpersKept?: number;
}

/**
 * The result of turnOffOrchestration. With `keep` or `dispose` the helper
 * fields are the cascade's, as for an orchestrator delete; orchestration is
 * off only when `ok` is true. `cancel` changes nothing and returns `cancelled`.
 */
export interface TurnOffOrchestrationResult extends HelperCascadeResult {
  cancelled?: boolean;
  policy?: ResolvedOrchestrationPolicy;
}

/** A policy patch as IPC takes it: a field set to null goes back to the default value. */
export type OrchestrationPolicyPatch = ReturnType<typeof validateOrchestrationPatch>;
