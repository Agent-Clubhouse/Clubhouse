/** Passive app preferences only: these values do not describe a running agent or grant authority. */
import { BUILTIN_PROVIDER_IDS, isBuiltinProviderId, type BuiltinProviderId } from './providers/descriptors';
import { isAccessLevel, type AccessLevel } from './agent-access';

export const AGENT_APP_DEFAULTS_LIMITS = { primaryBytes: 64 * 1024, responseBytes: 32 * 1024 } as const;
export type AppDefaultReason = 'unreadable' | 'invalid' | 'limit' | 'changed' | 'host-cache-unobserved';
export type AppStored<T> = { state: 'stored'; value: T } | { state: 'absent'; source: 'missing' | 'field' } | { state: 'unavailable'; reason: AppDefaultReason };
export type AppResolved<T> = { state: 'resolved'; value: T; source: 'stored' | 'default' | 'legacy' | 'gate' } | { state: 'unavailable'; reason: AppDefaultReason };
/** host-cache means at least one resolution dependency came from the established cache. */
export type AppEffective<T> = { state: 'observed'; value: T; source: 'primary' | 'host-cache' } | { state: 'unavailable'; reason: AppDefaultReason };
export interface AppPreference<T, S = T> {
  stored: AppStored<S>;
  default: T;
  /** Resolution of the primary metadata, independently of the host's potentially different cache. */
  resolved: AppResolved<T>;
  effective: AppEffective<T>;
}
export type RuntimeMode = 'chat' | 'terminal';
export type QuickMode = 'headless' | 'interactive';
export type StoredQuickMode = QuickMode | 'structured';
export interface AgentAppDefaultsView {
  version: 1; state: 'recorded'; scope: 'app'; runningAgentsObserved: false;
  enabledProviders: AppPreference<BuiltinProviderId[]>;
  chatEnabled: AppPreference<boolean>;
  providers: { id: BuiltinProviderId; hooks: AppPreference<boolean>; runtime: AppPreference<RuntimeMode> }[];
  quickMode: AppPreference<QuickMode, StoredQuickMode>;
  legacyQuickEnabled: AppStored<boolean>;
  access: AppPreference<AccessLevel>;
  idleMinutes: AppPreference<number>;
  promptForName: AppPreference<boolean>;
}
export type AgentAppDefaultsSnapshot = AgentAppDefaultsView | { version: 1; state: 'unavailable'; reason: AppDefaultReason };

const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const exact = (v: Record<string, unknown>, keys: string[]) => Object.keys(v).length === keys.length && keys.every(k => Object.prototype.hasOwnProperty.call(v, k));
const reason = (v: unknown) => ['unreadable', 'invalid', 'limit', 'changed', 'host-cache-unobserved'].includes(v as string);
const unavailable = (v: Record<string, unknown>) => v.state === 'unavailable' && exact(v, ['state', 'reason']) && reason(v.reason);
type Check = (v: unknown) => boolean;
const bool: Check = v => typeof v === 'boolean';
const runtime: Check = v => v === 'chat' || v === 'terminal';
const quick: Check = v => v === 'headless' || v === 'interactive';
const storedQuick: Check = v => quick(v) || v === 'structured';
const providers: Check = v => Array.isArray(v) && v.length <= BUILTIN_PROVIDER_IDS.length && v.every(isBuiltinProviderId) && new Set(v).size === v.length;
function stored(v: unknown, check: Check): boolean {
  return object(v) && (unavailable(v) || v.state === 'stored' && exact(v, ['state', 'value']) && check(v.value)
    || v.state === 'absent' && exact(v, ['state', 'source']) && ['missing', 'field'].includes(v.source as string));
}
function preference(v: unknown, check: Check, storedCheck = check): boolean {
  if (!object(v) || !exact(v, ['stored', 'default', 'resolved', 'effective']) || !stored(v.stored, storedCheck) || !check(v.default) || !object(v.resolved) || !object(v.effective)) return false;
  const r = v.resolved, e = v.effective;
  return (unavailable(r) || r.state === 'resolved' && exact(r, ['state', 'value', 'source']) && check(r.value) && ['stored', 'default', 'legacy', 'gate'].includes(r.source as string))
    && (unavailable(e) || e.state === 'observed' && exact(e, ['state', 'value', 'source']) && check(e.value) && ['primary', 'host-cache'].includes(e.source as string));
}
export function isAgentAppDefaultsSnapshot(v: unknown): v is AgentAppDefaultsSnapshot {
  if (!object(v) || v.version !== 1) return false;
  if (v.state === 'unavailable') return exact(v, ['version', 'state', 'reason']) && reason(v.reason);
  if (!exact(v, ['version', 'state', 'scope', 'runningAgentsObserved', 'enabledProviders', 'chatEnabled', 'providers', 'quickMode', 'legacyQuickEnabled', 'access', 'idleMinutes', 'promptForName'])
    || v.state !== 'recorded' || v.scope !== 'app' || v.runningAgentsObserved !== false
    || !preference(v.enabledProviders, providers) || !preference(v.chatEnabled, bool) || !Array.isArray(v.providers) || v.providers.length !== BUILTIN_PROVIDER_IDS.length
    || !v.providers.every((p, i) => object(p) && exact(p, ['id', 'hooks', 'runtime']) && p.id === BUILTIN_PROVIDER_IDS[i] && preference(p.hooks, bool) && preference(p.runtime, runtime))
    || !preference(v.quickMode, quick, storedQuick) || !stored(v.legacyQuickEnabled, bool) || !preference(v.access, isAccessLevel)
    || !preference(v.idleMinutes, n => typeof n === 'number' && Number.isFinite(n) && n >= 0) || !preference(v.promptForName, bool)) return false;
  return new TextEncoder().encode(JSON.stringify(v)).length <= AGENT_APP_DEFAULTS_LIMITS.responseBytes;
}
