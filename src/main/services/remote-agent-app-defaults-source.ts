/** Fixed app primaries only. No ordinary settings getters, detection, agents, project overrides or writes. */
import * as path from 'path';
import { capturePassivePreferences, passiveField, passiveKey, passivePreference, readPassiveJsonFile, type PassiveJson } from './passive-json-file';
import { BUILTIN_PROVIDER_IDS, isBuiltinProviderId } from '../../shared/providers/descriptors';
import { DEFAULT_ACCESS, isAccessLevel } from '../../shared/agent-access';
import { CHAT_IDLE_SETTINGS } from '../../shared/settings-definitions';
import { DEFAULT_CHAT_PROVIDER_MODE, readRuntimeModeForDisplay } from './chat-runtime-settings';
import { readGraduatedFlagForDisplay } from './experimental-settings';
import { readIdleSleepForDisplay } from './chat-idle-settings';
import { DEFAULT_HOOK_SERVER_ORCHESTRATOR } from './orchestrator-settings';
import { AGENT_APP_DEFAULTS_LIMITS, isAgentAppDefaultsSnapshot, type AgentAppDefaultsSnapshot, type AgentAppDefaultsView, type AppStored, type AppPreference, type AppEffective, type RuntimeMode, type QuickMode, type StoredQuickMode } from '../../shared/remote-agent-app-defaults';
import { isRecord } from '../../shared/records';

const FILES = ['orchestrator-settings.json', 'experimental-settings.json', 'chat-runtime-settings.json', 'headless-settings.json', 'free-agent-settings.json', 'chat-idle-settings.json', 'session-settings.json'] as const;
const own = (v: Record<string, unknown>, key: string) => Object.prototype.hasOwnProperty.call(v, key) ? v[key] : undefined;
const unknownEffective = <T>(): AppEffective<T> => ({ state: 'unavailable', reason: 'host-cache-unobserved' });
const stored = <T>(file: PassiveJson, key: string, check: (v: unknown) => boolean): AppStored<T> => passiveField<T>(file, key, v => check(v) ? undefined : 'invalid');
const preference = <T>(value: AppStored<T>, fallback: T): AppPreference<T> => passivePreference(value, fallback);
type Passive<T> = { state: 'ok'; value: T; inputs: { source: string }[] } | { state: 'unavailable' };
function observed<T, U>(read: () => Passive<U>, project: (v: U) => T): AppEffective<T> {
  try {
    const value = read();
    return value.state === 'ok' ? { state: 'observed', value: project(value.value), source: value.inputs.some(i => i.source === 'host-cache') ? 'host-cache' : 'primary' }
      : { state: 'unavailable', reason: 'unreadable' };
  } catch {
    // telemetry-exempt: unavailable passive evidence never invokes a loading getter.
    return { state: 'unavailable', reason: 'unreadable' };
  }
}
const bool = (v: unknown) => typeof v === 'boolean';
const runtime = (v: unknown) => v === 'chat' || v === 'terminal';
function capture(root: string) {
  const files = FILES.map(name => readPassiveJsonFile([root], path.join(root, name), AGENT_APP_DEFAULTS_LIMITS.primaryBytes));
  const [orchestrators, flags, runtimes, headless, accessFile, idleFile, session] = files;
  const enabledProviders = preference<AgentAppDefaultsView['enabledProviders']['default']>(stored(orchestrators, 'enabled', v => Array.isArray(v) && v.length <= BUILTIN_PROVIDER_IDS.length && v.every(isBuiltinProviderId) && new Set(v).size === v.length), ['claude-code']);
  const chatEnabled = preference(stored<boolean>(flags, 'chat', bool), true);
  chatEnabled.effective = chatEnabled.stored.state === 'unavailable' ? chatEnabled.stored : observed(() => readGraduatedFlagForDisplay('chat'), v => v);
  const providers = BUILTIN_PROVIDER_IDS.map(id => {
    let hookFile: PassiveJson = orchestrators, runtimeFile: PassiveJson = runtimes;
    if ('raw' in orchestrators) {
      const hooks = own(orchestrators.raw, 'hookServerEnabled');
      hookFile = hooks === undefined ? { ...orchestrators, raw: {} } : isRecord(hooks) ? { ...orchestrators, raw: hooks } : { reason: 'invalid', key: orchestrators.key };
    }
    if ('raw' in runtimes) {
      const setting = own(runtimes.raw, id);
      runtimeFile = setting === undefined ? { ...runtimes, raw: {} } : isRecord(setting) ? { ...runtimes, raw: setting } : { reason: 'invalid', key: runtimes.key };
    }
    const mode = preference(stored<RuntimeMode>(runtimeFile, 'mode', runtime), DEFAULT_CHAT_PROVIDER_MODE);
    if (chatEnabled.resolved.state === 'unavailable') mode.resolved = chatEnabled.resolved;
    else if (!chatEnabled.resolved.value) mode.resolved = { state: 'resolved', value: 'terminal', source: 'gate' };
    // Resolve the observed gate first. A different warm flag must never let a passive helper
    // follow a runtime primary that our descriptor read refused (or exceed its smaller cap).
    mode.effective = chatEnabled.effective.state === 'unavailable' ? chatEnabled.effective
      : !chatEnabled.effective.value ? { state: 'observed', value: 'terminal', source: chatEnabled.effective.source }
        : 'reason' in runtimes ? { state: 'unavailable', reason: runtimes.reason }
          : observed(() => readRuntimeModeForDisplay(id), v => v.mode);
    return { id, hooks: preference(stored<boolean>(hookFile, id, bool), id === DEFAULT_HOOK_SERVER_ORCHESTRATOR), runtime: mode };
  });
  const quickStored = stored<StoredQuickMode>(headless, 'defaultMode', v => v === 'headless' || v === 'interactive' || v === 'structured');
  const legacyQuickEnabled = stored<boolean>(headless, 'enabled', bool);
  const quickMode: AppPreference<QuickMode, StoredQuickMode> = { stored: quickStored, default: 'headless', effective: unknownEffective(), resolved:
    quickStored.state === 'unavailable' ? quickStored : quickStored.state === 'stored' ? { state: 'resolved', value: quickStored.value === 'headless' ? 'headless' : 'interactive', source: quickStored.value === 'structured' ? 'legacy' : 'stored' }
      : legacyQuickEnabled.state === 'unavailable' ? legacyQuickEnabled : { state: 'resolved', value: legacyQuickEnabled.state === 'stored' && !legacyQuickEnabled.value ? 'interactive' : 'headless', source: legacyQuickEnabled.state === 'stored' ? 'legacy' : 'default' } };
  const access = preference(stored<AgentAppDefaultsView['access']['default']>(accessFile, 'defaultAccess', isAccessLevel), DEFAULT_ACCESS);
  const idleMinutes = preference(stored<number>(idleFile, 'idleTimeoutMinutes', v => typeof v === 'number' && Number.isFinite(v) && v >= 0), CHAT_IDLE_SETTINGS.defaults.idleTimeoutMinutes);
  idleMinutes.effective = idleMinutes.stored.state === 'unavailable' ? idleMinutes.stored : observed(() => readIdleSleepForDisplay('inherit'), v => v.minutes);
  const view: AgentAppDefaultsView = { version: 1, state: 'recorded', scope: 'app', runningAgentsObserved: false, enabledProviders, chatEnabled, providers, quickMode, legacyQuickEnabled, access, idleMinutes,
    promptForName: preference(stored<boolean>(session, 'promptForName', bool), false) };
  if (!isAgentAppDefaultsSnapshot(view)) throw new Error('invalid projected metadata');
  return { view, key: passiveKey([root, files.map(f => f.key), view]) };
}
/** Future host adapters must add their human/window/pair authority witness; this source adds no SettingsActor scope. */
export const captureAgentAppDefaults = (): { current(): boolean; snapshot(): AgentAppDefaultsSnapshot } => capturePassivePreferences(capture);
