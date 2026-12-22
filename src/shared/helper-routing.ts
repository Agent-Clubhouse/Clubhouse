import type { HelperAutoRule, HelperAutoRuleChange } from './helper-auto-rules';
import type { AutoBudgetPolicy, AutoBudgetReceipt } from './helper-auto-budget';
import type { AutoBurnPacingReceipt, AutoPacingReceipt } from './helper-quota-pacing';
import type { QuotaCalibrationPlan } from './helper-burn-pressure';
import type { HelperTaskProfile } from './telemetry/helper-usage-contract';
import type { QuotaProjection } from './quota-pace';
/**
 * Helper routing (#2671, docs/helper-auto-routing.md): what an orchestrator can
 * ask for with `difficulty`, the per-provider presets behind it, and the record
 * of what a start decided. Pure types and functions shared by main and renderer;
 * the main side lives in services/helper-routing.ts.
 *
 * Stage 2 is preset mode only. A preset stays on one CLI and only acts when an
 * orchestrator sends `difficulty`.
 */

import { isEffortValue } from './agent-helpers';
import { PROVIDER_DESCRIPTORS, providerDescriptor, providerIdsWhere, type AutoProviderId, type PresetProviderId, type ProviderAutoPolicy } from './providers/descriptors';
import type { HelperAutoOffReason, HelperAutoSource } from './orchestration-policy';

export const HELPER_DIFFICULTIES = ['easy', 'medium', 'hard'] as const;
export type HelperDifficulty = (typeof HELPER_DIFFICULTIES)[number];

export function isHelperDifficulty(value: unknown): value is HelperDifficulty {
  return (HELPER_DIFFICULTIES as readonly unknown[]).includes(value);
}

/**
 * Auto's levels (#3044): the three difficulties, plus a minimum and a maximum
 * that a person maps per provider like the others. Minimum is the cheapest
 * level, for small background steps; maximum the strongest. They are mapping
 * levels only: `start_helper`'s `difficulty` still takes the three difficulties.
 */
export const AUTO_LEVELS = ['minimum', 'easy', 'medium', 'hard', 'maximum'] as const;
export type AutoLevel = (typeof AUTO_LEVELS)[number];

export const AUTO_BOUND_LEVELS = ['minimum', 'maximum'] as const;
export type AutoBoundLevel = (typeof AUTO_BOUND_LEVELS)[number];

/**
 * What an unset minimum or maximum uses: the nearest difficulty, as that level
 * resolves (the person's choice, else its built-in). So they have no built-in
 * models of their own, and an app that never set them behaves as before. A
 * saved minimum or maximum that is no longer offered falls back the same way.
 */
export const AUTO_LEVEL_FOLLOWS: Readonly<Record<AutoBoundLevel, HelperDifficulty>> = {
  minimum: 'easy',
  maximum: 'hard',
};

export function isAutoLevel(value: unknown): value is AutoLevel {
  return (AUTO_LEVELS as readonly unknown[]).includes(value);
}

export function isAutoBoundLevel(value: unknown): value is AutoBoundLevel {
  return (AUTO_BOUND_LEVELS as readonly unknown[]).includes(value);
}

/** Recorded on each decision, so telemetry can tell which values produced it. */
export const HELPER_ROUTING_POLICY_VERSION = 5;

/**
 * The providers with an Auto mapping: presets for every level, which
 * `difficulty` and `resolveAutoLevel` use. From each descriptor's
 * `helperRouting.presets`; Copilot joined in #3085. Its model list may report
 * no efforts for a model, so a Copilot cell can have none.
 */
export const PRESET_PROVIDERS: readonly PresetProviderId[] = providerIdsWhere<PresetProviderId>((d) => d.helperRouting.presets !== undefined);
export type PresetProvider = PresetProviderId;

export function isPresetProvider(value: unknown): value is PresetProvider {
  return (PRESET_PROVIDERS as readonly unknown[]).includes(value);
}

/**
 * The providers `cli: "auto"` chooses between: descriptors with presets whose
 * Auto policy is `candidate` or `opt_in` (#3803). Ranking follows the descriptor's quota kind:
 * an `unknown`-quota provider (Copilot) ranks last, behind even low and
 * temporarily unmeasured providers (#3279).
 */
export const AUTO_CANDIDATE_PROVIDERS: readonly AutoCandidateProvider[] = providerIdsWhere<AutoCandidateProvider>((d) => d.helperRouting.auto !== 'excluded' && d.helperRouting.presets !== undefined);
export type AutoCandidateProvider = AutoProviderId & PresetProvider;

export function isAutoCandidateProvider(value: unknown): value is AutoCandidateProvider {
  return (AUTO_CANDIDATE_PROVIDERS as readonly unknown[]).includes(value);
}

/**
 * Why Auto's declared policy (#3803) skips a provider, or undefined when it may
 * be considered. `allowed` is the provider's `allowSetting` as read: a
 * `candidate` is skipped only when it is false; an `opt_in` only when it isn't
 * true; an `excluded` or unknown provider always.
 */
export function autoPolicySkip(provider: string, allowed: boolean | undefined): 'auto_not_supported' | 'auto_disabled' | undefined {
  return isAutoCandidateProvider(provider) ? autoPolicySkipFor(providerDescriptor(provider)?.helperRouting.auto, allowed) : 'auto_not_supported';
}

/** `autoPolicySkip` for a declared policy; undefined is a provider with none. */
export function autoPolicySkipFor(auto: ProviderAutoPolicy | undefined, allowed: boolean | undefined): 'auto_not_supported' | 'auto_disabled' | undefined {
  if (auto === undefined || auto === 'excluded') return 'auto_not_supported';
  if (auto === 'opt_in') return allowed === true ? undefined : 'auto_disabled';
  return allowed === false ? 'auto_disabled' : undefined;
}

/** Auto ranks this provider last because Clubhouse can't read its quota (#3279). */
export function isLastResortProvider(provider: string): boolean {
  return isAutoCandidateProvider(provider) && providerDescriptor(provider)?.helperRouting.quota === 'unknown';
}

export interface PresetCell {
  model: string;
  /** Null passes no level, so the CLI picks. For a model that takes none, or a choice to leave it to the CLI. */
  effort: string | null;
}

export type ProviderPresets = Record<HelperDifficulty, PresetCell>;

/**
 * The built-in presets, from each descriptor. These are tunable starting
 * proposals, not measured optimal values: nothing has compared them on real
 * tasks. Every value is checked against the CLI's list when it is used, and one
 * that is no longer offered is never run.
 */
export const BUILTIN_PRESETS: Readonly<Record<PresetProvider, ProviderPresets>> = Object.fromEntries(
  PRESET_PROVIDERS.map((id) => [id, PROVIDER_DESCRIPTORS[id].helperRouting.presets]),
) as Record<PresetProvider, ProviderPresets>;

/**
 * The user's overrides. Only what differs from a built-in is kept. Minimum and
 * maximum have no built-in, so a saved one is kept as chosen until it's reset.
 * Files from before #3044 have only the difficulties, and read unchanged.
 */
export type SavedPresets = Partial<Record<PresetProvider, Partial<Record<AutoLevel, PresetCell>>>>;

/** A model id as a CLI's list gives it: no spaces or shell syntax, since it reaches CLI arguments. */
export function isPresetModel(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:/[\]-]{0,127}$/.test(value);
}

/** Keep only the valid cells of a stored value. Never throws. */
export function normalizeSavedPresets(raw: unknown): SavedPresets {
  const out: SavedPresets = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const provider of PRESET_PROVIDERS) {
    const cells = (raw as Record<string, unknown>)[provider];
    if (!cells || typeof cells !== 'object' || Array.isArray(cells)) continue;
    for (const level of AUTO_LEVELS) {
      const cell = (cells as Record<string, unknown>)[level] as Partial<PresetCell> | undefined;
      if (!cell || !isPresetModel(cell.model)) continue;
      const effort = cell.effort === null || cell.effort === undefined ? null : cell.effort;
      if (effort !== null && !isEffortValue(effort)) continue;
      (out[provider] ??= {})[level] = { model: cell.model, effort };
    }
  }
  return out;
}

// ── Codes ────────────────────────────────────────────────────────────────

export type HelperRoutingMode = 'explicit' | 'preset' | 'auto';
/** `sticky` and `default_order` are policy 1's, and `persona_pinned` is from before personas were retired (#2901), kept so an older saved decision still reads. */
export type HelperRoutingReason = 'explicit_request' | 'persona_pinned' | 'preset_on_cli' | 'only_candidate' | 'lower_pressure' | 'lower_load' | 'fair_rotation' | 'better_quota_tier' | 'unknown_fallback' | 'last_resort_unmeasured' | 'sticky' | 'default_order' | 'reset_urgency' | 'scheduled_provider' | 'pacing_end_of_week' | 'rerouted_on_wake';
export type HelperRoutingFallback = 'none' | 'builtin_preset' | 'candidate_skipped' | 'model_unverified';
/** `persona` is from before personas were retired (#2901), kept so an older saved decision still reads. */
export type HelperRoutingFieldSource = 'request' | 'persona' | 'orchestrator' | 'auto' | 'custom_mapping' | 'builtin_mapping' | 'cli_default';
export type HelperRoutingSkip = 'cli_disabled' | 'cli_unavailable' | 'auto_disabled' | 'auto_not_supported' | 'no_valid_mapping' | 'mapping_changed' | 'cooling_down' | 'quota_near_limit' | 'quota_exhausted' | 'auto_reserve' | 'quota_incomplete' | 'auto_budget_invalid';
export const QUOTA_COOLDOWN_CLEAR_REASONS = ['below_ceiling', 'later_reset', 'lower_usage'] as const;
export type QuotaCooldownClearReason = (typeof QUOTA_COOLDOWN_CLEAR_REASONS)[number];
export type { HelperAutoOffReason, HelperAutoSource } from './orchestration-policy';
export type PresetCellState = 'valid' | 'unverified' | 'stale';
export type PresetStaleReason = 'model_unavailable' | 'effort_unavailable';
export type HelperContextStatus = 'none' | 'applied' | 'reset' | 'not_applied';

/** What the desktop advertises at this stage. A client keys on these, so nothing is listed before it works. */
export const HELPER_ROUTING_MODES: readonly HelperRoutingMode[] = ['explicit', 'preset', 'auto'];
export const HELPER_ROUTING_REASONS: readonly HelperRoutingReason[] = ['explicit_request', 'persona_pinned', 'preset_on_cli', 'only_candidate', 'lower_pressure', 'lower_load', 'fair_rotation', 'better_quota_tier', 'unknown_fallback', 'last_resort_unmeasured', 'sticky', 'default_order', 'reset_urgency', 'scheduled_provider', 'pacing_end_of_week', 'rerouted_on_wake'];
export const HELPER_ROUTING_FALLBACKS: readonly HelperRoutingFallback[] = ['none', 'builtin_preset', 'candidate_skipped', 'model_unverified'];
export const HELPER_ROUTING_SKIPS: readonly HelperRoutingSkip[] = ['cli_disabled', 'cli_unavailable', 'auto_disabled', 'auto_not_supported', 'no_valid_mapping', 'mapping_changed', 'cooling_down', 'quota_near_limit', 'quota_exhausted', 'auto_reserve', 'quota_incomplete', 'auto_budget_invalid'];
export const HELPER_AUTO_OFF_REASONS: readonly HelperAutoOffReason[] = ['not_enabled', 'project_off', 'orchestration_off', 'mcp_off', 'dispatcher_locked'];
export const PRESET_CELL_STATES: readonly PresetCellState[] = ['valid', 'unverified', 'stale'];

/**
 * The words for every code, by family, including codes for later stages, so a
 * client can cache them once per revision. A client falls back to `generic.unknownCode`.
 */
export const HELPER_ROUTING_LABELS = {
  reason: {
    explicit_request: 'You or the orchestrator chose this',
    persona_pinned: 'Set by the persona',
    preset_on_cli: 'From the helper settings for this difficulty',
    scheduled_provider: 'Preferred by an active provider rule',
    reset_urgency: 'Preferred usable weekly budget before its reset',
    pacing_end_of_week: 'Preferred leftover weekly allowance before its reset',
    only_candidate: 'The only provider available',
    lower_pressure: 'Less of this provider’s weekly limit is used',
    lower_load: 'Fewer helpers running on this provider',
    fair_rotation: 'Its turn among providers with the same usage',
    better_quota_tier: 'This provider has more of its limit left',
    unknown_fallback: 'Its usage couldn’t be checked, and the others are getting close to their limits',
    last_resort_unmeasured: 'Its quota is unknown. No provider with readable plan usage was eligible',
    sticky: 'Stayed on the provider chosen last',
    default_order: 'No reason to switch',
    rerouted_on_wake: 'Re-routed on wake using current Smart routing conditions',
  },
  fallback: {
    none: 'None',
    builtin_preset: 'The saved choice is no longer offered, so the default was used',
    candidate_skipped: 'Another provider was skipped',
    model_unverified: 'The model list may be out of date, so this couldn’t be checked',
    retried_after_spawn_failure: 'Started on another provider after the first failed to start',
  },
  skipped: {
    cli_disabled: 'Turned off in Settings',
    cli_unavailable: 'Not available on this computer',
    auto_disabled: 'Turned off for Auto in Settings',
    auto_not_supported: 'Auto doesn’t support this provider yet',
    no_valid_mapping: 'No choice for this difficulty is offered now',
    mapping_changed: 'The mapping changed while this start was being prepared',
    cooling_down: 'It failed to start recently',
    quota_near_limit: 'Close to its limit',
    quota_exhausted: 'The provider reports its limit reached',
    auto_reserve: 'Auto’s configured reserve would be reached',
    quota_incomplete: 'Fresh, complete usage is needed to check the Auto reserve',
    auto_budget_invalid: 'The saved Auto budget policy needs to be repaired in Settings',
  },
  quota: {
    known: 'Limit available',
    low: 'Limit getting low',
    near_limit: 'Close to the limit',
    exhausted: 'Limit reached',
    unknown: 'Unknown',
  },
  unknown: {
    not_read: 'Not checked yet',
    stale: 'Last checked too long ago',
    not_applicable: 'This login has no plan limit',
    read_failed: 'Couldn’t check',
    not_supported: 'This provider doesn’t report it',
  },
  window: {
    weekly: 'Weekly limit',
    fiveHour: '5-hour limit',
    other: 'Plan limit',
  },
  autoSource: {
    agent: 'Set on this agent',
    project: 'Set for this project',
    app: 'Set for the whole app',
    default: 'Off unless turned on',
    mcp_off: 'Clubhouse MCP is off for this agent',
    dispatcher_locked: 'Not for the Dispatcher',
  },
  autoOff: {
    not_enabled: 'It isn’t turned on',
    project_off: 'This project turned it off',
    orchestration_off: 'This agent doesn’t orchestrate',
    mcp_off: 'Clubhouse MCP is off for this agent',
    dispatcher_locked: 'The Dispatcher doesn’t start helpers',
  },
  cell: {
    valid: 'Offered',
    unverified: 'Couldn’t be checked',
    stale: 'No longer offered',
  },
  generic: {
    unknownCode: 'Clubhouse gave a reason this version can’t show',
  },
} as const;

// ── What a start decided ─────────────────────────────────────────────────

/**
 * What a start decided, saved on the helper. It describes the decision. It is
 * absent on a helper whose start asked for nothing, and goes when the helper's
 * model or CLI is changed later, so it never names what the helper isn't using.
 */
export interface HelperRouting {
  mode: HelperRoutingMode;
  /** True only when Auto chose among providers, so nothing claims balancing for a helper an argument decided. */
  balanced: boolean;
  decidedAt: string;
  policyVersion: number;
  requested: { provider: string | null; model: string | null; effort: string | null; difficulty: HelperDifficulty | null };
  resolved: { provider: string | null; model: string | null; effort: string | null; difficulty: HelperDifficulty | null };
  source: { provider: HelperRoutingFieldSource; model: HelperRoutingFieldSource; effort: HelperRoutingFieldSource };
  reason: HelperRoutingReason;
  fallback: HelperRoutingFallback;
  context: { status: HelperContextStatus };
  /** A provider this start named looked unwell, as far as was known. It never blocks an explicit choice. */
  warning?: HelperStartWarning;
  /** What Auto saw, for a decision it made. Never live: these are as of `decidedAt`. */
  load?: Record<string, number>;
  quota?: Record<string, QuotaDecisionView>;
  /**
   * `unknown_fallback`: the chosen provider's usage was unknown, and it was used
   * only because every measured one was past the low mark. It says nothing about
   * its capacity. Also used for the last-resort tier, whose reason explicitly
   * says its quota is unknown. `unknown_scored_as_healthy` is policy 1's, kept for old records.
   */
  quotaBasis?: 'known' | 'unknown_fallback' | 'unknown_scored_as_healthy';
  /** The decision's id, for an Auto choice. It names the decision and its reservation, never the helper. */
  decisionId?: string;
  /** Optional explicit task profile requested at start, preserved for Auto re-routing on wake. */
  taskProfile?: HelperTaskProfile;
  /** Decision-time provider preference, preserved after expiry or deletion. */
  appliedRule?: HelperAutoRule;
  /** Decision-time reserve/urgency snapshot; running or outside work may still use more. */
  autoBudget?: AutoBudgetReceipt;
  /** Decision-time pacing snapshot: 5-hour-to-weekly ratio (or weekly-only) and end-of-week stranding risk. */
  pacing?: AutoPacingReceipt;
  /** Decision-time burn-rate decomposition and coast-to-reset pacing receipt (#5935). */
  burnPacing?: AutoBurnPacingReceipt;
  /** The plan-limit pool Auto chose inside the provider, when it reports more than one (#5689). */
  pool?: string;
  skipped?: Record<string, HelperRoutingSkip>;
  /** For quota/reserve skips, which window held each skipped provider back (e.g. `fiveHour` or `weekly`). */
  skippedWindow?: Record<string, QuotaWindowName>;
  /** Providers whose active quota cooldown was cleared by a fresh quota read for this decision, by reason. */
  cooldownCleared?: Record<string, QuotaCooldownClearReason>;
}

/**
 * What was known about a provider a start named. `message` is the words to show:
 * it says what was reported, and never promises capacity. `asOf` is when it became
 * known, so it can be old, since a warning never asks a CLI.
 */
export interface HelperStartWarning {
  code: 'quota_near_limit' | 'quota_exhausted' | 'cooling_down';
  message: string;
  asOf: string;
}

/** A provider's quota as a decision saw it. */
export type QuotaDecisionView = Pick<QuotaView, 'state' | 'unknownReason' | 'asOf' | 'limitingWindow'>;

/** The snapshot's codes-only form, for a helper in every row. */
export function minimalRouting(routing: HelperRouting) {
  const { mode, reason, resolved: { difficulty, provider, model, effort } } = routing;
  return { mode, difficulty, provider, model, effort, reason };
}

/** A string from a label family, or the generic one for a code this version doesn't have. */
export function routingLabel(family: keyof typeof HELPER_ROUTING_LABELS, code: string): string {
  const labels = HELPER_ROUTING_LABELS[family] as Record<string, string>;
  return labels[code] ?? HELPER_ROUTING_LABELS.generic.unknownCode;
}

/** One line for a person: what a helper runs on and why. */
export function describeRouting(routing: HelperRouting): string {
  const { resolved, reason } = routing;
  const what = [resolved.model ?? 'its default model', resolved.effort && `${resolved.effort} effort`].filter(Boolean).join(', ');
  const reserve = routing.autoBudget?.retainedPercent;
  const budget = reserve === undefined ? '' : ` Auto admission reserve: ${reserve}%. Running or outside work may still use more. Burn pace was not measured.`;
  const rule = routing.appliedRule ? ` Rule ${routing.appliedRule.id} preferred ${routing.appliedRule.provider} until ${new Date(routing.appliedRule.endMs).toISOString()}.` : '';
  const pool = routing.pool ? ` (${poolLabel(routing.pool)})` : '';
  return `${what}${pool}. ${routingLabel('reason', reason)}.${budget}${rule}`;
}

/** Control characters (C0, DEL, C1) and bidi overrides and isolates (U+202A to U+202E, U+2066 to U+2069), which could reorder the text around a label. */
function hiddenInLabel(code: number): boolean {
  return code < 0x20 || (code >= 0x7f && code <= 0x9f) || (code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069);
}

/** A pool's name as a CLI reported it, made safe to show in one line. */
export function poolLabel(id: string): string {
  const printable = [...id].map((c) => (hiddenInLabel(c.charCodeAt(0)) ? ' ' : c)).join('');
  return printable.replace(/\s+/g, ' ').trim().slice(0, 64);
}

// ── The settings ─────────────────────────────────────────────────────────

/** One provider and level, as Settings and a phone show it. */
export interface PresetCellView {
  /** What a start uses now, or null when nothing valid is left and the start is refused. */
  effective: PresetCell | null;
  source: 'custom' | 'builtin';
  state: PresetCellState;
  staleReason?: PresetStaleReason;
  fallback?: HelperRoutingFallback;
  custom: PresetCell | null;
  /** For minimum and maximum, the built-in of the difficulty they follow. */
  builtin: PresetCell;
  editable: boolean;
  /**
   * Minimum and maximum only, while they have no usable choice of their own:
   * the difficulty whose cell is used instead (see AUTO_LEVEL_FOLLOWS).
   */
  follows?: HelperDifficulty;
}

export interface PresetChoice {
  id: string;
  label: string;
  /** Model identity reported by the CLI, for read-only benchmark matching. */
  resolvedId?: string;
  /** Empty when the list reports no levels for the model: a cell then takes no effort, and its CLI picks. */
  efforts: string[];
}

export type ProviderRoutingView =
  | {
    /** The provider has an Auto mapping: presets for every level. */
    autoEligible: true;
    /**
     * Whether `cli: "auto"` can choose it. Copilot is a last-resort candidate
     * (#3279). Older desktops don't send it.
     */
    autoCandidate: boolean;
    /**
     * Whether the provider is turned on in Agents & providers. Auto skips a
     * disabled one (`cli_disabled`). Older desktops don't send it.
     */
    enabled?: boolean;
    /** Whether its CLI is usable on this computer. Auto skips one that isn't (`cli_unavailable`). Older desktops don't send it. */
    available?: boolean;
    quota: QuotaView;
    /** Each plan-limit pool, when the CLI reports more than one (#5689). Older desktops don't send it. */
    pools?: QuotaPoolView[];
    /**
     * Burn-rate projections of `quota`, by window key (quota-pace.ts). Only the
     * phone's GET sends them (#5044), and only for windows that have one.
     */
    projections?: Record<string, QuotaProjection[]>;
    choices: { source: 'live' | 'fallback'; asOf: string | null; models: PresetChoice[] };
    /** Every Auto level. A client from before #3044 reads only the difficulties. */
    cells: Record<AutoLevel, PresetCellView>;
  }
  | { autoEligible: false; reason: 'auto_not_supported'; quota: QuotaView; projections?: Record<string, QuotaProjection[]>; cells: null };

export interface HelperRoutingSettings {
  revision: string;
  /** To show a reading's age from its `asOf`, whatever the client's clock says. */
  serverTime: string;
  labels: typeof HELPER_ROUTING_LABELS;
  providers: Record<string, ProviderRoutingView>;
  /** Allow Copilot as Auto's last resort. Absent on older desktops; defaults to true. */
  copilotAuto?: boolean;
  /** Capability absent on older desktops. Policy edits are app-wide only. */
  autoRules?: { rules: HelperAutoRule[]; editable: boolean };
  autoBudget?: { policy: AutoBudgetPolicy | null; invalid: boolean; editable: boolean };
  /** With an agent in the request: whether it can use presets, and why not. */
  agent?: { usable: boolean; reason?: 'dispatcher_locked' | 'orchestration_off' };
  auto: HelperAutoView;
}

/** Whether `cli: "auto"` is allowed, at the scope asked about, and each level's say in it. */
export interface HelperAutoView {
  effective: boolean;
  source: HelperAutoSource;
  reason?: HelperAutoOffReason;
  scopes: {
    app: { value: boolean; editable: boolean };
    /** Only `off` or null: a project can't turn it on. */
    project?: { value: 'off' | null; choices: ['off', null]; editable: boolean };
    /** Always null: personas were retired (#2901). Kept for clients that read it. */
    persona?: { value: null; editable: false };
    agent?: { value: boolean | null; editable: boolean };
  };
}

/** Asks each CLI again rather than using what's cached. Changes nothing saved. */
export interface HelperRoutingReadOptions {
  refresh: true;
}

export interface HelperRoutingUpdate {
  /** The revision the change was made from. */
  revision: string;
  /** `difficulty` takes any Auto level, minimum and maximum included. */
  cells?: Array<{ provider: string; difficulty: string; model: string; effort: string | null }>;
  /** Back to the built-ins: one cell, one provider, or `{}` for all. A reset minimum or maximum follows its difficulty again. */
  reset?: { provider?: string; difficulty?: string };
  /** `cli: "auto"`, at the write's scope: a boolean app-wide, `off` or null for a project. */
  auto?: boolean | 'off' | null;
  /** App-wide only. Allow Copilot as Auto's last resort without enabling Auto itself. */
  copilotAuto?: boolean;
  /** Explicit, versioned opt-in/off with selected provider reserves. Omission preserves the saved policy. */
  autoBudgetPolicy?: AutoBudgetPolicy;
  /** One app-wide provider preference mutation, with server-owned identity and creation time. */
  autoRule?: HelperAutoRuleChange;
}

export type HelperRoutingUpdateResult =
  | { ok: true; settings: HelperRoutingSettings }
  | { ok: false; code: string; message: string; settings?: HelperRoutingSettings };

// ── Quota ────────────────────────────────────────────────────────────────

/**
 * These are tunable starting proposals, not measured values. Percent used is
 * only ever compared within a provider's own plan: it says nothing about cost.
 */
export const QUOTA_LOW_PERCENT = 80;
export const QUOTA_NEAR_LIMIT_PERCENT = 95;
/** A reading older than this is `unknown`, keeping its `asOf`. */
export const QUOTA_STALE_MS = 15 * 60_000;

export const QUOTA_STATES = ['known', 'low', 'near_limit', 'exhausted', 'unknown'] as const;
export type QuotaState = (typeof QUOTA_STATES)[number];
export const QUOTA_UNKNOWN_REASONS = ['not_read', 'stale', 'not_applicable', 'read_failed', 'not_supported'] as const;
export type QuotaUnknownReason = (typeof QUOTA_UNKNOWN_REASONS)[number];
export const QUOTA_SOURCES = ['cli_query', 'session_event', 'none'] as const;
export type QuotaSource = (typeof QUOTA_SOURCES)[number];

/** One limit as a CLI reports it. A window with no `usedPercent` exists but couldn't be read. */
export interface QuotaWindow {
  /** `week`, `5h`, `week_opus`, `week:<model>`, or another duration such as `1d`. */
  name: string;
  group?: string;
  models?: readonly string[];
  bucket?: string;
  window?: string;
  usedPercent?: number;
  /** Epoch milliseconds. */
  resetsAt?: number;
  /** The provider itself said this limit is reached. Used percent alone never sets this. */
  limitReached?: boolean;
  /** Runtime exhaustion had no group scope, even if its reset was anchored to this bucket. */
  unscopedLimitReached?: true;
  /** Internal provenance: true when `resetsAt` came from a fallback cooldown rather than the provider. */
  syntheticReset?: boolean;
  /** Epoch milliseconds: when this window was last heard. */
  asOf: number;
}

/** What a CLI says about its plan limits. `not_applicable`: this login has none (an API key, say). */
export type PlanQuotaReading = { kind: 'windows'; windows: QuotaWindow[]; calibrationPlan?: QuotaCalibrationPlan } | { kind: 'not_applicable' };

export type QuotaWindowName = 'weekly' | 'fiveHour' | 'other' | `model:${string}`;

export interface QuotaWindowView {
  usedPercent: number | null;
  resetsAt: string | null;
  /** Only when the provider explicitly reported this window exhausted; never inferred from percent. */
  limitReached?: boolean;
  /** Optional provenance marker when a window carries a synthetic fallback reset rather than a provider reset. */
  syntheticReset?: boolean;
}

export interface QuotaBucket extends QuotaWindowView {
  group: string;
  bucket: string;
  window: string;
  models?: readonly string[];
}

export interface QuotaView {
  state: QuotaState;
  source: QuotaSource;
  /** When the reading behind this was made. Kept on a stale reading; null when there has been none. */
  asOf: string | null;
  unknownReason?: QuotaUnknownReason;
  /** The most constrained window, which sets `state`, and when it resets. */
  limitingWindow?: QuotaWindowName;
  resetsAt?: string | null;
  weekly?: QuotaWindowView | null;
  fiveHour?: QuotaWindowView | null;
  /** Other plan durations, without the provider's arbitrary window labels. */
  otherWindows?: QuotaWindowView[];
  buckets?: QuotaBucket[];
  /** True: exhaustion applies to every group. False: bucket-only evidence. Absent: legacy/unknown scope. */
  unscopedLimitReached?: boolean;
  /** Limits for one model. They don't set this state, because they only apply to that model. */
  modelWindows?: Array<QuotaWindowView & { name: string }>;
  /** Windows that exist but couldn't be read, so the others decided. */
  unreadableWindows?: QuotaWindowName[];
  /** Known applicable windows omitted because stale, expired or invalid. Never a new zero-usage reading. */
  incompleteWindows?: QuotaWindowName[];
  /**
   * Antigravity bucket groups whose 5-hour bucket was present in the raw reading
   * but unusable (expired, stale, unreadable, or invalid). Preserved through
   * projection so pacing does not mistake an unusable 5-hour read for weekly-only.
   */
  unusableFiveHourGroups?: string[];
  /** How long a fetch would return this same reading. */
  refreshAfterSeconds?: number;
}

function iso(ms: number | undefined): string | null {
  return ms === undefined ? null : new Date(ms).toISOString();
}

function wireName(name: string): QuotaWindowName {
  if (name === 'week') return 'weekly';
  if (name === '5h') return 'fiveHour';
  return isModelWindow(name) ? `model:${name.replace(/^week[:_]/, '')}` : 'other';
}

function isModelWindow(name: string): boolean {
  return name.startsWith('week:') || name === 'week_opus' || name === 'week_sonnet';
}

function windowView(window: QuotaWindow | undefined): QuotaWindowView | null {
  return window ? { usedPercent: window.usedPercent ?? null, resetsAt: iso(window.resetsAt), ...(window.limitReached && { limitReached: true }) } : null;
}

function isUsableFiveHourWindow(
  w: { asOf: number; resetsAt?: number; usedPercent?: number; limitReached?: boolean },
  now: number,
): boolean {
  return Number.isFinite(w.asOf) && w.asOf <= now && now - w.asOf <= QUOTA_STALE_MS
    && w.resetsAt !== undefined && Number.isFinite(w.resetsAt) && w.resetsAt > now
    && (Boolean(w.limitReached) || (typeof w.usedPercent === 'number' && Number.isFinite(w.usedPercent) && w.usedPercent >= 0 && w.usedPercent <= 100));
}

/**
 * The state a set of windows comes to, from the most constrained one that can
 * be read: the highest used percent, with the later reset breaking a tie. A limit
 * the provider says is reached makes it `exhausted`, whatever the percent. A
 * window past its reset says nothing any more. `model` adds that model's own
 * window, by exact name; only a choice of model should pass it.
 */
export function classifyQuota(windows: readonly QuotaWindow[], now: number, options: { model?: string } = {}): Omit<QuotaView, 'source' | 'refreshAfterSeconds'> {
  const current = windows.filter((w) => (w.resetsAt === undefined || w.resetsAt > now) && now - w.asOf <= QUOTA_STALE_MS);
  // By name, ignoring case: a provider labels a window `Fable` where the model's id is `fable`.
  const counts = (w: QuotaWindow) => !isModelWindow(w.name) || (!!options.model && wireName(w.name).toLowerCase() === `model:${options.model.toLowerCase()}`);
  const readable = current.filter((w) => counts(w) && (w.usedPercent !== undefined || w.limitReached));
  const unreadable = current.filter((w) => counts(w) && w.usedPercent === undefined && !w.limitReached).map((w) => wireName(w.name));
  const incomplete = windows.filter((w) => counts(w) && (!Number.isFinite(w.asOf) || w.asOf > now || now - w.asOf > QUOTA_STALE_MS
    || (w.resetsAt !== undefined && (!Number.isFinite(w.resetsAt) || w.resetsAt <= now))
    || (w.usedPercent !== undefined && (!Number.isFinite(w.usedPercent) || w.usedPercent < 0 || w.usedPercent > 100)))).map((w) => wireName(w.name));
  const agyFiveHourByGroup = new Map<string, { usable: boolean }>();
  for (const w of windows) {
    if (w.name !== 'agy_bucket' || !w.group || antigravityBucketWindowName(w.window ?? '') !== '5h') continue;
    const state = agyFiveHourByGroup.get(w.group) ?? { usable: false };
    if (isUsableFiveHourWindow(w, now)) state.usable = true;
    agyFiveHourByGroup.set(w.group, state);
  }
  const unusableFiveHourGroups = [...agyFiveHourByGroup.entries()]
    .filter(([, state]) => !state.usable)
    .map(([group]) => group);
  const listed = {
    ...(current.some((w) => w.name === 'agy_bucket') && { buckets: current.filter((w) => w.name === 'agy_bucket').map((w) => ({ ...windowView(w)!, group: w.group!, ...(w.models && { models: w.models }), bucket: w.bucket!, window: w.window! })) }),
    ...(current.some((w) => w.name === 'agy_bucket') && {
      unscopedLimitReached: readable.some((w) => w.limitReached && (w.name !== 'agy_bucket' || w.unscopedLimitReached)),
    }),
    ...(incomplete.length > 0 && { incompleteWindows: incomplete }),
    ...(unusableFiveHourGroups.length > 0 && { unusableFiveHourGroups }),
    weekly: windowView(current.find((w) => w.name === 'week')),
    fiveHour: windowView(current.find((w) => w.name === '5h')),
    ...(current.some((w) => wireName(w.name) === 'other') && {
      otherWindows: current.filter((w) => wireName(w.name) === 'other').map((w) => windowView(w)!),
    }),
    ...(current.some((w) => isModelWindow(w.name)) && {
      modelWindows: current.filter((w) => isModelWindow(w.name)).map((w) => ({ name: wireName(w.name).slice('model:'.length), ...windowView(w)! })),
    }),
    ...(unreadable.length > 0 && { unreadableWindows: unreadable }),
  };
  if (readable.length === 0) {
    const anyHeard = windows.length > 0 ? Math.max(...windows.map((w) => w.asOf)) : undefined;
    const allStale = windows.length > 0 && windows.every((w) => now - w.asOf > QUOTA_STALE_MS);
    return { state: 'unknown', unknownReason: allStale ? 'stale' : 'read_failed', asOf: iso(anyHeard), ...listed };
  }
  const reached = readable.filter((w) => w.limitReached);
  const pool = reached.length > 0 ? reached : readable;
  const limiting = [...pool].sort((a, b) => (b.usedPercent ?? 0) - (a.usedPercent ?? 0) || (b.resetsAt ?? 0) - (a.resetsAt ?? 0))[0];
  const used = limiting.usedPercent ?? 0;
  const state: QuotaState = reached.length > 0 ? 'exhausted'
    : used >= QUOTA_NEAR_LIMIT_PERCENT ? 'near_limit'
      : used >= QUOTA_LOW_PERCENT ? 'low' : 'known';
  return {
    state,
    // The oldest reading that counted, so a fresh event can't vouch for an old window.
    asOf: iso(Math.min(...readable.map((w) => w.asOf))),
    limitingWindow: wireName(limiting.name),
    resetsAt: iso(limiting.resetsAt),
    ...listed,
  };
}

export function antigravityBucketWindowName(window: string): 'week' | '5h' | null {
  const normalized = window.trim().toLowerCase();
  if (normalized === 'weekly' || normalized === 'week') return 'week';
  if (normalized === '5h' || normalized === '5-hour' || normalized === '5_hour' || normalized === 'five_hour' || normalized === 'fivehour' || normalized === 'five-hour') return '5h';
  return null;
}

/** Map a routed model id to a single matching Antigravity bucket group, or undefined to fall back across all groups. */
export function antigravityGroupForModel(
  model: string | undefined,
  buckets: readonly { group: string; models?: readonly string[] }[] | undefined,
): string | undefined {
  if (!model || !buckets?.length) return undefined;
  const normalized = model.trim().toLowerCase().replace(/\[1m\]$/i, '');
  if (!normalized || normalized === 'default') return undefined;
  const groups = [...new Set(buckets.map((b) => b.group))];
  const exact = groups.find((g) => g.toLowerCase() === normalized);
  if (exact) return exact;
  // CLI membership is authoritative, including previously unseen bare codenames.
  const modelTokens = (value: string) => value.toLowerCase().replace(/\[1m\]$/i, '').split(/[^a-z0-9]+/).filter(Boolean);
  const coreTokens = (tokens: string[]) => tokens.filter((token) => !/^(?:low|medium|high|xhigh|minimal|fast|max|\d+)$/.test(token));
  const inputTokens = modelTokens(normalized);
  const inputCore = coreTokens(inputTokens);
  const generic = /^(?:model|models|pro|flash|mini|preview|latest|default|beta|exp|experimental|chat|code)$/;
  const membershipMatches = groups.filter((group) => buckets.some((bucket) => bucket.group === group && bucket.models?.some((entry) => {
    const entryTokens = modelTokens(entry);
    const entryCore = coreTokens(entryTokens);
    if (!inputCore.some((token) => !generic.test(token)) || !entryCore.some((token) => !generic.test(token))) return false;
    return normalized === entry.trim().toLowerCase().replace(/\[1m\]$/i, '')
      || (entryCore.length > 0 && entryCore.every((token) => inputTokens.includes(token)))
      || inputCore.every((token) => entryCore.includes(token));
  })));
  if (membershipMatches.length > 0) return membershipMatches.length === 1 ? membershipMatches[0] : undefined;
  const tokens: string[] = [];
  if (/claude|opus|sonnet|haiku|fable/.test(normalized)) tokens.push('claude');
  else if (/(?:^|[-_/:.\s(])(?:gpt|o\d)(?:$|[-_/:.\s)\d])|openai|codex/.test(normalized)) tokens.push('gpt', 'openai');
  else if (normalized.includes('gemini') || /(?:^|[-_/:.\s(])(?:orchestrator|antigravity|agy)(?:$|[-_/:.\s)])/.test(normalized)) tokens.push('gemini');
  else {
    const prefix = normalized.split(/[-_/:.\s]/)[0];
    if (prefix && prefix.length >= 3 && !generic.test(prefix)) tokens.push(prefix);
  }
  if (tokens.length === 0) return undefined;
  const matches = groups.filter((g) => {
    const lower = g.toLowerCase();
    return tokens.some((tok) => lower.includes(tok));
  });
  return matches.length === 1 ? matches[0] : undefined;
}

function parseFiniteMs(iso: string | null | undefined): number | undefined {
  if (!iso) return undefined;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : undefined;
}

function finiteOr(value: number | undefined, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

export interface AntigravityAutoQuotaOptions {
  /** Routed model id used to scope Antigravity buckets to that model's group when a mapping exists. */
  model?: string;
  /** Explicit bucket group override (used for per-group telemetry sampling). */
  group?: string;
  /** Optional custom group resolver for a routed model. */
  resolveGroup?: (model: string, buckets: NonNullable<QuotaView['buckets']>) => string | undefined;
}

/** Auto uses Antigravity's weekly and 5-hour allowances. A readable usage reply proves the CLI's signed-in session. */
export function antigravityAutoQuota(
  provider: string,
  quota: QuotaView,
  now = Date.now(),
  options: AntigravityAutoQuotaOptions = {},
): QuotaView {
  // Any reading with grouped buckets is projected the same way, so another CLI that reports pools needs no special case (#5689).
  if ((!providerDescriptor(provider)?.helperRouting.quotaPools && !quota.buckets?.length) || quota.state === 'unknown') return quota;
  const asOf = parseFiniteMs(quota.asOf) ?? NaN;
  const allBuckets = quota.buckets ?? [];
  const targetGroup = options.group
    ?? (options.model && allBuckets.length > 0
      ? (options.resolveGroup ? options.resolveGroup(options.model, allBuckets) : antigravityGroupForModel(options.model, allBuckets))
      : undefined);
  // Across every pool, a pool that hasn't been used yet says nothing about room, so its 0% doesn't count while another pool has a reading.
  const untried = new Set(poolIds(allBuckets).filter((group) => isUntriedPool(allBuckets, group)));
  const scopedBuckets = targetGroup ? allBuckets.filter((b) => b.group === targetGroup)
    : untried.size > 0 && untried.size < poolIds(allBuckets).length ? allBuckets.filter((b) => !untried.has(b.group)) : allBuckets;

  const weeklyWindows: QuotaWindow[] = [];
  const fiveHourCandidates: Array<{ usedPercent?: number; resetsAt?: number; limitReached?: true }> = [];
  for (const b of scopedBuckets) {
    const name = antigravityBucketWindowName(b.window);
    if (!name) continue;
    const usedPercent = typeof b.usedPercent === 'number' && Number.isFinite(b.usedPercent) ? b.usedPercent : undefined;
    const resetsAt = parseFiniteMs(b.resetsAt);
    if (name === 'week') {
      weeklyWindows.push({
        name: 'week',
        ...(usedPercent !== undefined && { usedPercent }),
        ...(resetsAt !== undefined && { resetsAt }),
        ...(b.limitReached && { limitReached: true }),
        asOf,
      });
    } else {
      fiveHourCandidates.push({
        ...(usedPercent !== undefined && { usedPercent }),
        ...(resetsAt !== undefined && { resetsAt }),
        ...(b.limitReached && { limitReached: true }),
      });
    }
  }

  const hasValidWeekly = weeklyWindows.some((w) =>
    Number.isFinite(w.asOf) && w.asOf <= now && now - w.asOf <= QUOTA_STALE_MS
    && (w.limitReached || (w.usedPercent !== undefined && w.usedPercent >= 0 && w.usedPercent <= 100))
    && (w.resetsAt === undefined || w.resetsAt > now));

  const fiveHourWindows: QuotaWindow[] = [];
  for (const candidate of fiveHourCandidates) {
    const validUsage = !!candidate.limitReached
      || (candidate.usedPercent !== undefined && candidate.usedPercent >= 0 && candidate.usedPercent <= 100);
    const validReset = candidate.resetsAt !== undefined && candidate.resetsAt > now;
    // When a valid weekly bucket exists, drop unusable, expired or malformed 5h buckets so weekly-only routing works.
    if (hasValidWeekly && (!validUsage || !validReset)) continue;
    fiveHourWindows.push({
      name: '5h',
      ...(candidate.usedPercent !== undefined && { usedPercent: candidate.usedPercent }),
      ...(candidate.resetsAt !== undefined && { resetsAt: candidate.resetsAt }),
      ...(candidate.limitReached && { limitReached: true }),
      asOf,
    });
  }

  const mapped: QuotaWindow[] = [...weeklyWindows, ...fiveHourWindows];
  // An aggregate reached bucket only exhausts its own group. Keep runtime
  // failures with no bucket scope, including when another bucket is also out.
  // Legacy remote readings without provenance retain conservative exhaustion.
  const exhaustionApplies = quota.unscopedLimitReached !== false
    || !allBuckets.some((b) => b.limitReached)
    || scopedBuckets.some((b) => b.limitReached);
  if (quota.state === 'exhausted' && exhaustionApplies && !mapped.some((w) => w.limitReached)) {
    const resetsAt = parseFiniteMs(quota.resetsAt);
    mapped.push({
      name: 'window',
      limitReached: true,
      ...(resetsAt !== undefined && { resetsAt }),
      asOf,
    });
  }
  const bucketFiveHourByGroup = new Map<string, { usable: boolean }>();
  for (const b of allBuckets) {
    if (antigravityBucketWindowName(b.window) !== '5h') continue;
    const usedPercent = typeof b.usedPercent === 'number' && Number.isFinite(b.usedPercent) ? b.usedPercent : undefined;
    const resetsAt = parseFiniteMs(b.resetsAt);
    const state = bucketFiveHourByGroup.get(b.group) ?? { usable: false };
    if (isUsableFiveHourWindow({ asOf, resetsAt, usedPercent, limitReached: b.limitReached }, now)) {
      state.usable = true;
    }
    bucketFiveHourByGroup.set(b.group, state);
  }
  const unusableGroupSet = new Set<string>(quota.unusableFiveHourGroups ?? []);
  for (const [group, state] of bucketFiveHourByGroup.entries()) {
    if (state.usable) unusableGroupSet.delete(group);
    else unusableGroupSet.add(group);
  }
  const unusableFiveHourGroups = [...unusableGroupSet];

  mapped.sort((a, b) => Number(!!b.limitReached) - Number(!!a.limitReached)
    || finiteOr(b.usedPercent, -1) - finiteOr(a.usedPercent, -1)
    || finiteOr(b.resetsAt, 0) - finiteOr(a.resetsAt, 0));
  return {
    ...classifyQuota(mapped, now),
    source: quota.source,
    ...(quota.buckets && { buckets: quota.buckets }),
    ...(quota.unscopedLimitReached !== undefined && { unscopedLimitReached: quota.unscopedLimitReached }),
    ...(unusableFiveHourGroups.length > 0 && { unusableFiveHourGroups }),
  };
}

// ── Quota pools (#5689) ─────────────────────────────────────────────────

/**
 * One plan-limit pool inside a CLI: the models that share a group's windows.
 * A CLI whose reading has no groups is one implicit pool and has no list.
 */
export interface QuotaPoolView {
  /** The CLI's own name for the group. */
  id: string;
  /** The reading scoped to this pool's windows. */
  quota: QuotaView;
  /** Every window reads 0% with no reset time: the pool hasn't been used yet, so its room is unknown, not plenty. */
  untried?: true;
}

function poolIds(buckets: readonly { group: string }[]): string[] {
  return [...new Set(buckets.map((b) => b.group))];
}

/** True when every window of `group` reads 0% used with no reset time and no reached limit. */
export function isUntriedPool(
  buckets: readonly { group: string; usedPercent: number | null; resetsAt: string | null; limitReached?: boolean }[],
  group: string,
): boolean {
  const own = buckets.filter((b) => b.group === group);
  return own.length > 0 && own.every((b) => b.usedPercent === 0 && !b.resetsAt && !b.limitReached);
}

/** `quota` scoped to one pool. An untried pool is `unknown` (`not_read`), whatever its 0% says. */
export function poolQuota(provider: string, quota: QuotaView, pool: string, now = Date.now()): QuotaPoolView {
  const scoped = antigravityAutoQuota(provider, quota, now, { group: pool });
  if (!isUntriedPool(quota.buckets ?? [], pool)) return { id: pool, quota: scoped };
  const unknown: QuotaView = { ...scoped, state: 'unknown', unknownReason: 'not_read' };
  delete unknown.limitingWindow;
  delete unknown.resetsAt;
  return { id: pool, untried: true, quota: unknown };
}

/** A CLI's pools, from the groups its reading reports. Empty for a reading with fewer than two groups or none at all. */
export function quotaPools(provider: string, quota: QuotaView, now = Date.now()): QuotaPoolView[] {
  if (quota.state === 'unknown') return [];
  const ids = poolIds(quota.buckets ?? []);
  return ids.length < 2 ? [] : ids.map((id) => poolQuota(provider, quota, id, now));
}

/** The least a client waits before fetching again, whatever a provider says, so a 0 can't make it spin. */
export const QUOTA_REFETCH_FLOOR_SECONDS = 5;

/**
 * How long to wait before fetching the page again, in seconds: the soonest any
 * provider's reading would be new, and never under the floor. A provider with no
 * `refreshAfterSeconds` asks for nothing, and with none at all there's no timer.
 * Reading another provider early does no harm, since its reading is cached.
 */
export function quotaRefetchDelaySeconds(providers: Readonly<Record<string, { quota?: Pick<QuotaView, 'refreshAfterSeconds'> }>>): number | null {
  const delays = Object.values(providers).map((p) => p.quota?.refreshAfterSeconds).filter((s): s is number => typeof s === 'number' && Number.isFinite(s));
  return delays.length > 0 ? Math.max(Math.min(...delays), QUOTA_REFETCH_FLOOR_SECONDS) : null;
}
