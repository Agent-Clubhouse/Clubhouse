/**
 * Settings and feature-usage events from main-process call sites (spec
 * §4.14). Keys and static ids only: never setting values, names or paths.
 * Renderer-side events (settings pages, command palette, help)
 * belong to the chrome refresh (§9.1).
 */
import { exactModel } from '../../shared/telemetry/model-values';
import { ATTR, SETTINGS_KEYS, countBucket } from '../../shared/telemetry/attributes';
import { BUILTIN_THEME_IDS, type BuiltinThemeId } from '../../shared/types';
import { tel } from './facade';
import type { HelperRouting, AutoLevel } from '../../shared/helper-routing';
import type { DurableAutoSwitchPoint, DurableAutoSwitchReason } from '../../shared/agent-auto-routing';
import { modelFamily } from './spawn-telemetry';
import { providerTelemetryCode, type ProviderTelemetryCode } from '../../shared/providers/descriptors';

export type SettingsKey = (typeof SETTINGS_KEYS)[number];

const settingsKeys = new Set<string>(SETTINGS_KEYS);

/**
 * Managed-settings keys never reported: TELEMETRY_SETTINGS has no generic
 * save IPC, and its own actions are measured as clubhouse.telemetry.*.
 */
export const SETTINGS_KEYS_EXCLUDED = ['telemetry'] as const;

export function isSettingsKey(key: string): key is SettingsKey {
  return settingsKeys.has(key);
}

export function settingsChanged(key: SettingsKey): void {
  tel.event('clubhouse.settings.changed', [ATTR.settingsKey(key)]);
}

function loadBucket(load: number | undefined): '0' | '1' | '2-3' | '4-7' | '8+' {
  const n = load ?? 0;
  return n <= 0 ? '0' : n === 1 ? '1' : n <= 3 ? '2-3' : n <= 7 ? '4-7' : '8+';
}

function quotaAge(asOf: string | null | undefined, at: string): 'fresh' | 'under_15m' | 'over_15m' | 'none' {
  if (!asOf) return 'none';
  const age = Date.parse(at) - Date.parse(asOf);
  return age < 5 * 60_000 ? 'fresh' : age <= 15 * 60_000 ? 'under_15m' : 'over_15m';
}

function knownCli(cli: string | null): ProviderTelemetryCode | 'other' {
  return providerTelemetryCode(cli);
}

const EFFORT_LEVELS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra']);

/** A start's decision: closed codes, model family and bounded canonical model enum; never arbitrary ids. */
export function helperRouted(routing: HelperRouting): void {
  const { requested, resolved, source } = routing;
  const chosen = resolved.provider;
  tel.event('clubhouse.helper.routed', [
    ATTR.helperRoutingRequestedCli(requested.provider === 'auto' ? 'auto' : requested.provider ? knownCli(requested.provider) : 'unset'),
    ATTR.helperRoutingDifficulty(resolved.difficulty ?? 'none'),
    ATTR.helperRoutingMode(routing.mode),
    ATTR.orchestrator(knownCli(resolved.provider)),
    ATTR.modelFamily(modelFamily(resolved.model ?? undefined)),
    ATTR.modelExact(exactModel(resolved.model)),
    ATTR.helperRoutingEffort(!resolved.effort ? 'none' : EFFORT_LEVELS.has(resolved.effort) ? resolved.effort as 'low' : 'other'),
    ATTR.helperRoutingPreset(source.model === 'custom_mapping' ? 'custom' : source.model === 'builtin_mapping' ? 'builtin' : 'none'),
    ATTR.helperRoutingConfigSource(source.model),
    ATTR.helperRoutingReason(routing.reason),
    ATTR.helperRoutingFallback(routing.fallback),
    ATTR.helperRoutingPolicyVersion(routing.policyVersion),
    ATTR.helperRoutingLoad(loadBucket(chosen ? routing.load?.[chosen] : 0)),
    ATTR.helperRoutingQuotaBasis(routing.quotaBasis ?? 'none'),
    ATTR.helperRoutingQuotaAge(quotaAge(chosen ? routing.quota?.[chosen]?.asOf : null, routing.decidedAt)),
    ...(chosen && routing.quota?.[chosen] ? [ATTR.helperQuotaState(routing.quota[chosen].state)] : []),
  ]);
}

/** `cli: "auto"` was refused. The code only. */
export function helperAutoRefused(code: 'auto_off' | 'no_candidate' | 'no_valid_mapping' | 'auto_not_supported'): void {
  tel.event('clubhouse.helper_auto.refused', [ATTR.helperAutoRefusal(code)]);
}

/** Auto is leaving a provider alone for a while. */
export function helperAutoCooldown(provider: string, kind: 'auth' | 'quota' | 'availability'): void {
  tel.event('clubhouse.helper_auto.cooling', [ATTR.orchestrator(knownCli(provider)), ATTR.helperAutoCooldown(kind)]);
}

/** Presets were changed or reset. Never the values. */
export function helperPresetsChanged(
  action: 'set' | 'toggle' | 'reset_cell' | 'reset_provider' | 'reset_all',
  surface: 'ui' | 'mcp' | 'mobile' | 'annex_desktop' | 'dispatcher' | 'persona' | 'cli' | 'system',
  ok: boolean,
): void {
  tel.event('clubhouse.helper_routing.changed', [
    ATTR.helperPresetsAction(action), ATTR.helperPresetsSurface(surface), ATTR.outcome(ok ? 'ok' : 'error'),
  ]);
}

/** A read of a CLI's plan limits. The state and outcome, never a percent or anything from the login. */
export function helperQuotaRead(provider: string, state: 'known' | 'low' | 'near_limit' | 'exhausted' | 'unknown', ok: boolean): void {
  tel.event('clubhouse.helper_quota.read', [ATTR.orchestrator(knownCli(provider)), ATTR.helperQuotaState(state), ATTR.outcome(ok ? 'ok' : 'error')]);
}

/** Durable-agent opt-in Auto provider switch (#4766). Local-only, closed enums, never prompts or secrets. */
export function durableAgentAutoSwitched(args: {
  fromProvider: string | null;
  toProvider: string;
  reason: DurableAutoSwitchReason;
  safePoint: DurableAutoSwitchPoint;
  level: AutoLevel;
  outcome: 'switched' | 'deferred_unsafe' | 'failed';
  policyVersion: number;
}): void {
  tel.event(
    'clubhouse.agent.auto_routed',
    [
      ATTR.durableAutoFromProvider(args.fromProvider ? knownCli(args.fromProvider) : 'none'),
      ATTR.durableAutoToProvider(knownCli(args.toProvider)),
      ATTR.durableAutoReason(args.reason),
      ATTR.durableAutoSafePoint(args.safePoint),
      ATTR.durableAutoLevel(args.level),
      ATTR.durableAutoOutcome(args.outcome),
      ATTR.durableAutoPolicyVersion(args.policyVersion),
    ],
    { localOnly: true },
  );
}

const builtinThemes = new Set<string>(BUILTIN_THEME_IDS);

/** Plugin-contributed theme ids are never sent; they report `plugin` / `other`. */
export function themeChanged(themeId: string): void {
  const builtin = builtinThemes.has(themeId);
  tel.event('clubhouse.theme.changed', [
    ATTR.themeKind(builtin ? 'builtin' : 'plugin'),
    ATTR.themeBuiltinId(builtin ? (themeId as BuiltinThemeId) : 'other'),
  ]);
  tel.event('clubhouse.settings.changed', [ATTR.settingsKey('theme')]);
}

export function popoutOpened(type: 'agent' | 'canvas'): void {
  tel.event('clubhouse.popout.opened', [ATTR.popoutType(type)]);
}

/** An agent's MCP tools/list (spec §12 H8): the count bucket and whether it was empty, never tool names. */
export function recordToolsList(toolCount: number): void {
  tel.event('clubhouse.mcp.tools_list', [ATTR.mcpToolsCount(countBucket(toolCount)), ATTR.mcpToolsEmpty(toolCount === 0)]);
}
