/** Host-owned semantic contracts, distinct from status-hook availability. */
import type { HookAssetPayload } from '../../shared/asset-catalog-types';
import { MANAGED_HOOK_EVENTS, type ManagedHookEvent, type ManagedHookFinalPlan } from '../../shared/managed-hook-types';
import { ANTIGRAVITY_PROVIDER_ID } from '../../shared/providers/antigravity';

export const HOOK_COMPOSITION_GENERATION = 'protected-composition-v1';
export const HOOK_RUNNER_GENERATION = 'confined-runner-v1';
const MAPPINGS: Readonly<Record<string, Partial<Record<ManagedHookEvent, string>>>> = {
  'claude-code': { 'session.start': 'SessionStart', 'tool.before': 'PreToolUse', 'tool.after': 'PostToolUse', 'tool.failure': 'PostToolUseFailure',
    'turn.stop': 'Stop', 'user.prompt': 'UserPromptSubmit', 'permission.request': 'PermissionRequest', 'context.after_compact': 'PostCompact' },
  'codex-cli': { 'session.start': 'SessionStart', 'tool.before': 'PreToolUse', 'tool.after': 'PostToolUse', 'turn.stop': 'Stop',
    'session.end': 'SessionEnd', 'user.prompt': 'UserPromptSubmit', 'permission.request': 'PermissionRequest', 'context.after_compact': 'PostCompact' },
  'copilot-cli': { 'session.start': 'sessionStart', 'tool.before': 'preToolUse', 'tool.after': 'postToolUse', 'turn.stop': 'agentStop',
    'session.end': 'sessionEnd', 'user.prompt': 'userPromptSubmitted', 'permission.request': 'permissionRequest' },
  [ANTIGRAVITY_PROVIDER_ID]: { 'session.start': 'SessionStart', 'tool.before': 'PreToolUse', 'tool.after': 'PostToolUse',
    'turn.stop': 'Stop', 'model.before': 'PreInvocation', 'model.after': 'PostInvocation' },
};
export interface HookTupleEvidence {
  provider: string; event: ManagedHookEvent; runtime: string; platform: string;
  asynchronous: boolean;
  toolDialect: string; toolIdentityMap: Readonly<Record<string, string>>;
  sourceContract: string; inputContract: string; outputContract: string;
  adapterGeneration: string; confinementGeneration: string; compositionGeneration: string;
  nativeApproval: true; mandatoryChecks: true; isolationThroughReload: true;
}
/** Empty until independent exact-version provider/platform/confinement evidence is admitted. */
export const PRODUCTION_HOOK_EVIDENCE: readonly HookTupleEvidence[] = Object.freeze([] as HookTupleEvidence[]);
export function nativeHookEvent(provider: string, event: HookAssetPayload['event']): string | null {
  return Object.prototype.hasOwnProperty.call(MAPPINGS, provider) ? MAPPINGS[provider][event as ManagedHookEvent] ?? null : null;
}
export function hookCapability(hook: HookAssetPayload, target: { provider: string; runtime: string; platform: string },
  evidence: readonly HookTupleEvidence[] = PRODUCTION_HOOK_EVIDENCE): HookTupleEvidence | null {
  if (target.provider === ANTIGRAVITY_PROVIDER_ID && target.platform === 'win32') return null;
  if (!(MANAGED_HOOK_EVENTS as readonly string[]).includes(hook.event) || !nativeHookEvent(target.provider, hook.event)
    || !hook.command || hook.async === true && (hook.outputContract === 'restrictive' || hook.event === 'permission.request') || hook.outputContract === 'source-specific' || Object.keys(hook.unsupportedFields ?? {}).length > 0) return null;
  const admitted = evidence.find(row => row.provider === target.provider && row.runtime === target.runtime && row.platform === target.platform
    && row.event === hook.event && row.asynchronous === (hook.async === true) && row.sourceContract === hook.sourceContract && row.nativeApproval && row.mandatoryChecks
    && row.isolationThroughReload && row.compositionGeneration === HOOK_COMPOSITION_GENERATION
    && row.confinementGeneration === HOOK_RUNNER_GENERATION
    && row.inputContract === 'closed-event-tool-name-v1' && row.outputContract === 'decision-v1') ?? null;
  if (!admitted) return null;
  try { translateHookMatcher(hook.matcher, hook.sourceContract, admitted.toolDialect, admitted.toolIdentityMap); }
  catch { /* telemetry-exempt: untranslatable matchers never widen to all tools */ return null; }
  return admitted;
}

export function translateHookMatcher(matcher: HookAssetPayload['matcher'], sourceDialect: string, targetDialect: string,
  exactMap: Readonly<Record<string, string>> = {}): NonNullable<HookAssetPayload['matcher']> {
  const input = matcher ?? { language: 'all' as const };
  if (input.language === 'all') {
    if (input.pattern) throw new Error('All-tools matcher cannot contain an expression.');
    return { language: 'all', dialect: targetDialect };
  }
  if (!input.pattern || input.pattern.length > 128 || input.dialect !== sourceDialect) throw new Error('Hook matcher dialect is unavailable.');
  if (input.language === 'exact') {
    const pattern = sourceDialect === targetDialect ? input.pattern
      : Object.prototype.hasOwnProperty.call(exactMap, input.pattern) ? exactMap[input.pattern] : null;
    if (!pattern || !/^[A-Za-z0-9_.:-]{1,128}$/.test(pattern)) throw new Error('Hook tool identity cannot be translated.');
    return { language: 'exact', dialect: targetDialect, pattern };
  }
  // A deliberately small linear regex language: anchored literals/classes and optional single-character dots.
  // No groups, alternation, repetition, backreferences, escapes or lookaround; native regexes never pass through.
  if (sourceDialect !== targetDialect || !/^\^[A-Za-z0-9_.:[\]-]+\$$/.test(input.pattern)
    || /[+*?(){}\\|]/.test(input.pattern)) throw new Error('Hook regex is outside the bounded matcher language.');
  try { new RegExp(input.pattern); } catch { // telemetry-exempt: parser input is never logged
    throw new Error('Hook regex is invalid.');
  }
  return { language: 'regex', dialect: targetDialect, pattern: input.pattern };
}

export type HostHookDecision = 'allow' | 'deny' | 'pending';
export type PluginHookDecision = 'observe' | 'allow' | 'deny' | 'failed' | 'timed_out' | 'malformed' | 'cancelled';
export function combineHookDecision(host: HostHookDecision, plugin: PluginHookDecision): HostHookDecision {
  if (host !== 'allow') return host;
  return plugin === 'observe' || plugin === 'allow' ? 'allow' : 'deny';
}
export function protectedCompositionContract(provider: string): ManagedHookFinalPlan['protectedComposition'] {
  return { version: HOOK_COMPOSITION_GENERATION, provider, mandatoryFirst: true, pluginCanReplace: false,
    pluginCanExclude: false, pluginCanOverwriteArray: false, callbackCredentials: 'host-only',
    permissionEvent: nativeHookEvent(provider, 'permission.request'),
    mandatoryHandlers: provider === 'codex-cli' ? ['hooks.PermissionRequest:host-array']
      : provider === 'claude-code' ? ['PermissionRequest:host-handler']
        : provider === 'copilot-cli' ? ['permissionRequest:merged-host-handlers'] : ['clubhouse-status:observational'],
    statusIsPermissionEnforcement: false, failure: 'deny', cleanup: 'ownership-receipt-only' };
}
/** Mandatory evaluation and accounting are outside plugin/native short-circuit control. */
export async function dispatchProtectedHook(mandatory: () => Promise<HostHookDecision>, plugin: () => Promise<PluginHookDecision>,
  accounted: () => Promise<void>): Promise<HostHookDecision> {
  let result: HostHookDecision = 'deny';
  try {
    const host = await mandatory();
    if (host !== 'allow') result = host;
    else {
      let decision: PluginHookDecision;
      try { decision = await plugin(); } catch { // telemetry-exempt: untrusted exceptions become a restrictive result
        decision = 'failed';
      }
      result = combineHookDecision(host, decision);
    }
  } catch { // telemetry-exempt: mandatory policy failure must never become native default allow
    result = 'deny';
  } finally {
    try { await accounted(); } catch { // telemetry-exempt: failed mandatory accounting is a blocking failure
      result = 'deny';
    }
  }
  return result;
}

/** Sole constructor for the provider's mandatory permission entries. Plugin entries never enter this array. */
export function protectedMandatoryHandlers<T>(provider: string, nativeEvent: string, mandatory: readonly T[]): T[] {
  if (nativeHookEvent(provider, 'permission.request') !== nativeEvent || mandatory.length === 0) throw new Error('Mandatory permission composition is unavailable.');
  return [...mandatory];
}
