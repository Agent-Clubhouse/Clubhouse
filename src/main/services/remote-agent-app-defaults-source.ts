/** Fixed app primaries only. No ordinary settings getters, detection, agents, project overrides or writes. */
import * as fs from 'fs';
import * as path from 'path';
import { app } from 'electron';
import { createHash } from 'crypto';
import { BUILTIN_PROVIDER_IDS, isBuiltinProviderId } from '../../shared/providers/descriptors';
import { DEFAULT_ACCESS, isAccessLevel } from '../../shared/agent-access';
import { CHAT_IDLE_SETTINGS } from '../../shared/settings-definitions';
import { DEFAULT_CHAT_PROVIDER_MODE, readRuntimeModeForDisplay } from './chat-runtime-settings';
import { readGraduatedFlagForDisplay } from './experimental-settings';
import { readIdleSleepForDisplay } from './chat-idle-settings';
import { DEFAULT_HOOK_SERVER_ORCHESTRATOR } from './orchestrator-settings';
import { AGENT_APP_DEFAULTS_LIMITS, isAgentAppDefaultsSnapshot, type AgentAppDefaultsSnapshot, type AgentAppDefaultsView, type AppDefaultReason, type AppStored, type AppPreference, type AppEffective, type RuntimeMode, type QuickMode, type StoredQuickMode } from '../../shared/remote-agent-app-defaults';

const FILES = ['orchestrator-settings.json', 'experimental-settings.json', 'chat-runtime-settings.json', 'headless-settings.json', 'free-agent-settings.json', 'chat-idle-settings.json', 'session-settings.json'] as const;
type Primary = { raw: Record<string, unknown>; missing: boolean; key: string } | { reason: AppDefaultReason; key: string };
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const own = (v: Record<string, unknown>, key: string) => Object.prototype.hasOwnProperty.call(v, key) ? v[key] : undefined;
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const stamp = (s: fs.BigIntStats) => [s.dev, s.ino, s.mode, s.uid, s.gid, s.nlink, s.size, s.mtimeNs, s.ctimeNs, s.birthtimeNs].join(':');
function primary(root: string, filename: string): Primary {
  const file = path.join(root, filename);
  const states = () => [root, file].map((p, i) => {
    try {
      const s = fs.lstatSync(p, { bigint: true });
      if (s.isSymbolicLink() || (i === 0 ? !s.isDirectory() : !s.isFile())) throw new Error('unreadable');
      return stamp(s);
    } catch (error) {
      // telemetry-exempt: only a bounded reason leaves this fixed-primary reader.
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing'; throw error;
    }
  });
  let fd: number | undefined;
  try {
    const before = states(), key = hash(before);
    if (before[1] === 'missing') return { raw: {}, missing: true, key };
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stamp(stat) !== before[1]) return { reason: 'changed', key };
    if (stat.size > BigInt(AGENT_APP_DEFAULTS_LIMITS.primaryBytes)) return { reason: 'limit', key };
    const bytes = Buffer.alloc(Number(stat.size)); let offset = 0;
    while (offset < bytes.length) { const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset); if (!count) return { reason: 'changed', key }; offset += count; }
    if (stamp(stat) !== stamp(fs.fstatSync(fd, { bigint: true })) || key !== hash(states())) return { reason: 'changed', key };
    const fullKey = hash([key, createHash('sha256').update(bytes).digest('hex')]);
    try {
      const raw: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
      return object(raw) ? { raw, missing: false, key: fullKey } : { reason: 'invalid', key: fullKey };
    } catch {
      // telemetry-exempt: private bytes and parser errors are never returned.
      return { reason: 'invalid', key: fullKey };
    }
  } catch {
    // telemetry-exempt: denied access must never turn into verified defaults.
    return { reason: 'unreadable', key: 'unreadable' };
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}
const unknownEffective = <T>(): AppEffective<T> => ({ state: 'unavailable', reason: 'host-cache-unobserved' });
function stored<T>(file: Primary, key: string, check: (v: unknown) => boolean): AppStored<T> {
  if ('reason' in file) return { state: 'unavailable', reason: file.reason };
  const value = own(file.raw, key);
  return value === undefined ? { state: 'absent', source: file.missing ? 'missing' : 'field' }
    : check(value) ? { state: 'stored', value: value as T } : { state: 'unavailable', reason: 'invalid' };
}
function preference<T>(value: AppStored<T>, fallback: T): AppPreference<T> {
  return { stored: value, default: fallback, resolved: value.state === 'unavailable' ? value : { state: 'resolved', value: value.state === 'stored' ? value.value : fallback, source: value.state === 'stored' ? 'stored' : 'default' }, effective: unknownEffective<T>() };
}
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
  const files = FILES.map(name => primary(root, name));
  const [orchestrators, flags, runtimes, headless, accessFile, idleFile, session] = files;
  const enabledProviders = preference<AgentAppDefaultsView['enabledProviders']['default']>(stored(orchestrators, 'enabled', v => Array.isArray(v) && v.length <= BUILTIN_PROVIDER_IDS.length && v.every(isBuiltinProviderId) && new Set(v).size === v.length), ['claude-code']);
  const chatEnabled = preference(stored<boolean>(flags, 'chat', bool), true);
  chatEnabled.effective = chatEnabled.stored.state === 'unavailable' ? chatEnabled.stored : observed(() => readGraduatedFlagForDisplay('chat'), v => v);
  const providers = BUILTIN_PROVIDER_IDS.map(id => {
    let hookFile: Primary = orchestrators, runtimeFile: Primary = runtimes;
    if ('raw' in orchestrators) {
      const hooks = own(orchestrators.raw, 'hookServerEnabled');
      hookFile = hooks === undefined ? { ...orchestrators, raw: {} } : object(hooks) ? { ...orchestrators, raw: hooks } : { reason: 'invalid', key: orchestrators.key };
    }
    if ('raw' in runtimes) {
      const setting = own(runtimes.raw, id);
      runtimeFile = setting === undefined ? { ...runtimes, raw: {} } : object(setting) ? { ...runtimes, raw: setting } : { reason: 'invalid', key: runtimes.key };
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
  return { view, key: hash([root, files.map(f => f.key), view]) };
}
export interface AgentAppDefaultsSource { current(): boolean; snapshot(): AgentAppDefaultsSnapshot }
/** Future host adapters must add their human/window/pair authority witness; this source adds no SettingsActor scope. */
export function captureAgentAppDefaults(): AgentAppDefaultsSource {
  let root = '', original: ReturnType<typeof capture> | undefined;
  try { root = app.getPath('userData'); original = capture(root); }
  catch { /* telemetry-exempt: no path or raw metadata is exposed on failure. */ }
  let retired = false;
  const current = () => {
    if (!original || retired) return false;
    try { if (root !== app.getPath('userData') || original.key !== capture(root).key) retired = true; }
    catch { /* telemetry-exempt: a lost source permanently retires this receipt. */ retired = true; }
    return !retired;
  };
  return { current, snapshot() {
    if (!original) return { version: 1, state: 'unavailable', reason: 'unreadable' };
    if (!current()) return { version: 1, state: 'unavailable', reason: 'changed' };
    return structuredClone(original.view);
  } };
}
