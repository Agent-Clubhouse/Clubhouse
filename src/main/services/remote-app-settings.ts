import { IPC } from '../../shared/ipc-channels';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { isGraduatedFlagOn } from '../../shared/graduated-flags';
import { createHash, randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { app } from 'electron';
import { canonical } from '../../shared/canonical';
import { PREVIEW_ONLY_EXPERIMENTAL_FLAGS } from '../../shared/types';
import { VOICE_DISPATCHER_FLAG, VOICE_REMOTE_CALLS_FLAG } from '../../shared/voice';
import { parseRemoteAppSettingsPatch, REMOTE_APP_SETTING_DEFINITIONS, validRemoteSettingValue, type RemoteAppSetting, type RemoteAppSettingKey, type RemoteAppSettings } from '../../shared/remote-app-settings';
import * as experimental from './experimental-settings';
import * as annex from './annex-settings';
import { isAntigravityHeldOff } from './orchestrator-settings';
import { isExperimentalProvider } from '../../shared/providers/descriptors';
import { DEFAULT_UPDATE_SETTINGS } from './update-settings';
import { summarizeAnnexNetworkSettings } from './annex-settings-status';
import { peekStoredSettingsSync, type SettingsCommitPrecondition } from './settings-store';
import { isSafeModeActive } from './safe-mode';
import { readPreviewEligibility } from './preview-eligible';
import { settingsChanged } from '../telemetry/feature-events';
import { getTelemetrySettings } from '../telemetry/settings';
import { TELEMETRY_CONSENT_VERSION } from '../../shared/telemetry/settings-types';
import { getRemoteAnnexSettingsHost, remoteAnnexServerListening, restartFromSettings } from './remote-app-settings-host';
import { getProvider } from '../orchestrators';
import { DEFAULT_CHAT_PROVIDER_MODE, cleanRuntimeSettings, saveSettings as saveChatRuntimeSettings } from './chat-runtime-settings';

export class RemoteAppSettingsError extends Error {
  constructor(readonly code: 'invalid_settings' | 'settings_changed' | 'settings_unreadable' | 'authorization_changed' | 'setting_unavailable') { super(code); }
}
/** Capture the original effective pairing once, including temporary pairings. */
export function remoteAppSettingsFence(trust: () => string | null, live: () => boolean): () => void {
  const original = trust();
  return () => {
    if (!original || trust() !== original || !live()) throw new RemoteAppSettingsError('authorization_changed');
  };
}
const instanceId = randomUUID();
type Primary = ReturnType<typeof peekStoredSettingsSync>;
const persisted = (file = 'experimental-settings.json'): Primary => peekStoredSettingsSync(file, { maxBytes: 64 * 1024 });
const hash = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex');
// Keep the original revision algorithm for clients of #4032.
const legacyRevision = (raw: Primary) => createHash('sha256').update(JSON.stringify(raw)).digest('hex');
function secretRevision(): string {
  try {
    const file = path.join(app.getPath('userData'), 'telemetry-secret.bin');
    if (fs.statSync(file).size > 256 * 1024) return 'unreadable';
    return hash(fs.readFileSync(file).toString('base64'));
  } catch (error) { /* telemetry-exempt: the secret state is reported as missing or unreadable in the revision */
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable';
  }
}
/** One synchronous source snapshot per GET; commit checks always create a fresh one. */
function readContext() {
  const files = new Map<string, Primary>();
  const primary = (filename = 'experimental-settings.json') => {
    if (!files.has(filename)) files.set(filename, persisted(filename));
    return files.get(filename)!;
  };
  const once = <T>(read: () => T) => {
    let loaded = false;
    let value: T;
    return (): T => { if (!loaded) { value = read(); loaded = true; } return value; };
  };
  return { primary, secret: once(secretRevision), preview: once(readPreviewEligibility), annex: once(annex.getSettings),
    flags: once(experimental.getSettings), telemetry: once(getTelemetrySettings) };
}
function sources(key: RemoteAppSettingKey, context = readContext()): unknown {
  if (key.startsWith('experimental.')) return [context.primary(), context.preview() ?? 'unavailable'];
  if (key.startsWith('annex.')) return context.primary('annex-settings.json');
  if (key.startsWith('update.')) return context.primary('update-settings.json');
  if (key.startsWith('telemetry.')) return [context.primary('telemetry-settings.json'), context.primary(), context.secret()];
  // The provider map, the experimental flags that hold Chat and the Antigravity CLI, and which CLIs are turned on.
  if (key.startsWith('chatRuntime.')) return [context.primary('chat-runtime-settings.json'), context.primary(), context.primary('orchestrator-settings.json')];
  return [instanceId, context.primary(), context.primary('annex-settings.json'), context.primary('telemetry-settings.json')];
}
/** Graduated permissions: off unless saved true, in every build, as on the host. */
const DEFAULT_OFF_FLAGS: readonly string[] = [VOICE_REMOTE_CALLS_FLAG];
/** Shown to a paired computer but changed only on the host: a permission for paired devices isn't granted by one. */
const HOST_ONLY_FLAGS: Readonly<Record<string, string>> = {
  [VOICE_REMOTE_CALLS_FLAG]: 'It lets paired devices call this host, so it changes only on the host.',
};
/**
 * Flags from removed preview switches that v1.0 ignores: always on, whatever is
 * saved, so nothing can strand a person with no switch. Rows stay for older clients.
 */
const IGNORED_FLAGS: Readonly<Record<string, string>> = {
  antigravityProvider: 'Antigravity CLI is always listed now. Turn it on or off in Agents & CLIs on that computer.',
};

function projection(key: RemoteAppSettingKey, context = readContext()): RemoteAppSetting {
  const field = key.split('.')[1];
  const revision = hash(sources(key, context));
  if (key === 'app.restart' || key === 'annex.reset') return { key, revision, stored: null, effective: false, source: 'default', writable: true };
  if (key === 'annex.on') {
    const raw = context.primary('annex-settings.json');
    const unreadable = raw === 'unreadable' || typeof raw === 'object' && ['enableServer', 'enableClient', 'enabled'].some((k) => k in raw && typeof raw[k] !== 'boolean');
    const primary = raw === 'unreadable' ? null : annex.settingsFromPrimary(raw);
    const effective = context.annex();
    return { key, revision, stored: unreadable || raw === 'missing' ? null : !!(primary.enableServer || primary.enableClient),
      effective: !!(effective.enableServer || effective.enableClient), source: unreadable ? 'unreadable' : raw === 'missing' ? 'default' : 'saved', writable: !unreadable };
  }
  if (key.startsWith('update.')) {
    const raw = context.primary('update-settings.json');
    const unreadable = raw === 'unreadable' || typeof raw === 'object' && ['autoUpdate', 'previewChannel'].some(k => k in raw && typeof raw[k] !== 'boolean');
    const stored = !unreadable && typeof raw === 'object' && typeof raw[field] === 'boolean' ? raw[field] as boolean : null;
    const fallback = DEFAULT_UPDATE_SETTINGS[field as 'autoUpdate' | 'previewChannel'];
    return { key, revision, stored, effective: stored ?? fallback, source: unreadable ? 'unreadable' : stored === null ? 'default' : 'saved', writable: !unreadable,
      reason: 'Saved update preference; running updater state is not observed.' };
  }
  if (key.startsWith('chatRuntime.')) return chatRuntimeRow(key, key.slice('chatRuntime.'.length), revision, context);
  if (key.startsWith('telemetry.')) {
    const settings = context.telemetry();
    const entry = settings.destinations.find((d) => d.kind === field);
    const raw = context.primary('telemetry-settings.json');
    const unreadable = raw === 'unreadable' || context.primary() === 'unreadable' || context.secret() === 'unreadable';
    return { key, revision, stored: entry?.enabled === true, effective: entry?.enabled === true && settings.consentVersion >= TELEMETRY_CONSENT_VERSION && !settings.exportSuspended,
      source: unreadable ? 'unreadable' : raw === 'missing' ? 'default' : 'saved', writable: !unreadable,
      ...(settings.exportSuspended && { reason: 'Telemetry export is paused by the host. Its settings must be recovered before export can resume.' }) };
  }
  const raw = context.primary(key.startsWith('annex.') ? 'annex-settings.json' : 'experimental-settings.json');
  const hasStored = typeof raw === 'object' && Object.prototype.hasOwnProperty.call(raw, field);
  const stored = hasStored ? raw[field] : null;
  const unreadable = raw === 'unreadable' || hasStored && !validRemoteSettingValue(key, stored);
  const previewOnly = key.startsWith('experimental.') && PREVIEW_ONLY_EXPERIMENTAL_FLAGS.includes(field);
  const previewUnavailable = previewOnly && context.preview() === undefined;
  const previewOff = previewOnly && context.preview() !== true;
  const resolved = key.startsWith('annex.')
    ? (context.annex() as unknown as Record<string, boolean | string>)[field] ?? (field === 'networkEnabled' || field === 'acceptHandoffs' ? true : field === 'loopbackOnly' ? false : '')
    : PREVIEW_ONLY_EXPERIMENTAL_FLAGS.includes(field) ? !previewOff && context.flags()[field] === true
      : IGNORED_FLAGS[field] ? true
      : DEFAULT_OFF_FLAGS.includes(field) ? !experimental.savedSettingsUnreadable(context.primary()) && context.flags()[field] === true
        : !experimental.savedSettingsUnreadable(context.primary()) && isGraduatedFlagOn(context.flags(), field);
  const hostOnly = key.startsWith('experimental.') ? HOST_ONLY_FLAGS[field] ?? IGNORED_FLAGS[field] : undefined;
  const definition = REMOTE_APP_SETTING_DEFINITIONS.find((d) => d.key === key)!;
  const effective = definition.kind === 'boolean' ? resolved === true : typeof resolved === 'string' ? resolved : '';
  return { key, revision, stored: unreadable ? null : stored as boolean | string | null, effective,
    source: unreadable || previewUnavailable ? 'unreadable' : stored === null ? 'default' : 'saved', writable: !unreadable && !previewOff && !hostOnly,
    ...(previewOff ? { reason: previewUnavailable ? 'Preview eligibility evidence is unavailable on this host.' : 'This host build is not eligible for experimental features.' }
      : hostOnly ? { reason: hostOnly } : {}) };
}

/**
 * A built-in CLI's Chat or Terminal default (#4668), as Settings › Agents &
 * providers shows it: the saved mode, or Chat. Writable only where that page
 * offers it: with Chat on, for a CLI this computer has and that is turned on
 * in Agents & CLIs (OrchestratorSettingsView shows View only for those).
 */
function chatRuntimeRow(key: RemoteAppSettingKey, provider: string, revision: string, context: ReturnType<typeof readContext>): RemoteAppSetting {
  const raw = context.primary('chat-runtime-settings.json');
  const entry = typeof raw === 'object' && Object.prototype.hasOwnProperty.call(raw, provider) ? (raw as Record<string, unknown>)[provider] : undefined;
  const mode = entry && typeof entry === 'object' ? (entry as { mode?: unknown }).mode : undefined;
  const unreadable = raw === 'unreadable' || (typeof raw === 'object' && (Array.isArray(raw) || entry !== undefined && mode !== undefined && mode !== 'chat' && mode !== 'terminal'));
  const stored = !unreadable && (mode === 'chat' || mode === 'terminal') ? mode : null;
  // From the persisted flags this row's revision covers, as the host decides at each start: on unless saved off.
  const flags = context.primary();
  const chatOn = typeof flags === 'object' ? !Array.isArray(flags) && isGraduatedFlagOn(flags as Record<string, boolean | undefined>, 'chat') : flags === 'missing';
  const available = !!getProvider(provider);
  // The persisted list the page reads (orchestrator-settings.json `enabled`, Claude Code when unsaved).
  const orchestrators = context.primary('orchestrator-settings.json');
  const enabledList = orchestrators === 'missing' ? ['claude-code']
    : typeof orchestrators === 'object' && !Array.isArray(orchestrators)
      ? orchestrators.enabled === undefined ? ['claude-code'] : Array.isArray(orchestrators.enabled) ? orchestrators.enabled : null
      : null;
  // Antigravity held off by a preview opt-out counts as off until turned on again in Agents & CLIs.
  const enabled = !!enabledList?.includes(provider) && !(isExperimentalProvider(provider) && isAntigravityHeldOff());
  const reason = !chatOn ? 'Chat is off on this computer, so its agents open in Terminal.'
    : !available ? 'This CLI is not available on this computer.'
      : !enabled ? 'This CLI is turned off in Agents & CLIs on this computer.' : undefined;
  return { key, revision, stored, effective: stored ?? DEFAULT_CHAT_PROVIDER_MODE, source: unreadable ? 'unreadable' : stored === null ? 'default' : 'saved',
    writable: !unreadable && chatOn && available && enabled, ...(reason && { reason }) };
}

/** A bounded allowlist; credentials, hash salts, arbitrary flags and pairing codes never leave the host. */
export function readRemoteAppSettings(): RemoteAppSettings {
  const context = readContext();
  const raw = context.primary();
  const rich = projection('experimental.richChatContent', context);
  const runtime = summarizeAnnexNetworkSettings(context.annex());
  return { version: 1, revision: legacyRevision(raw),
    richChatContent: { stored: rich.stored as boolean | null, effective: rich.effective as boolean, source: rich.source },
    startup: { safeMode: isSafeModeActive(), instanceId }, catalog: REMOTE_APP_SETTING_DEFINITIONS.map((definition) => projection(definition.key, context)),
    annexRuntime: { effectiveScope: runtime.effective_scope, processRestricted: runtime.process_restricted, serverListening: remoteAnnexServerListening() },
  };
}

/** One key per write; every final atomic replacement checks the reviewed persisted revision. */
export async function patchRemoteAppSettings(input: unknown, assertCurrent: () => void): Promise<RemoteAppSettings> {
  const patch = parseRemoteAppSettingsPatch(input);
  if (!patch) throw new RemoteAppSettingsError('invalid_settings');
  const legacy = 'richChatContent' in patch;
  const key = legacy ? 'experimental.richChatContent' : patch.key;
  const value = legacy ? patch.richChatContent : patch.value;
  const check = () => {
    assertCurrent();
    const row = projection(key);
    if (row.source === 'unreadable') throw new RemoteAppSettingsError('settings_unreadable');
    if ((legacy ? legacyRevision(persisted()) : row.revision) !== patch.expectedRevision) throw new RemoteAppSettingsError('settings_changed');
    if (!row.writable) throw new RemoteAppSettingsError('setting_unavailable');
  };
  check();
  const precondition: SettingsCommitPrecondition = { prepare: async () => {}, check };
  if (key.startsWith('experimental.')) {
    const field = key.split('.')[1];
    await experimental.setStoredFlag(field, value as boolean, precondition);
    settingsChanged('experimental');
    if (field === 'themeGradients') {
      broadcastToAllWindows(IPC.APP.THEME_CHANGED);
      const { broadcastThemeChanged } = await import('./annex-app-events');
      broadcastThemeChanged();
    }
    // As a local save does: voice turned off ends its calls, and open windows show or hide voice.
    // Loaded on use: the handler module pulls in the whole IPC layer.
    if (field === VOICE_DISPATCHER_FLAG) await (await import('../ipc/app-handlers')).runExperimentalSettingsFollowUps();
  } else if (key.startsWith('update.')) {
    const { saveUpdateSettings } = await import('./update-settings-control');
    check();
    const raw = persisted('update-settings.json');
    if (raw === 'unreadable') throw new RemoteAppSettingsError('settings_unreadable');
    await saveUpdateSettings({ ...DEFAULT_UPDATE_SETTINGS, ...(typeof raw === 'object' ? raw : {}), [key.split('.')[1]]: value }, precondition);
  } else if (key === 'annex.reset') {
    await getRemoteAnnexSettingsHost().reset(precondition);
  } else if (key.startsWith('annex.')) {
    const host = getRemoteAnnexSettingsHost();
    await host.save(() => {
      check();
      const raw = persisted('annex-settings.json');
      if (raw === 'unreadable') throw new RemoteAppSettingsError('settings_unreadable');
      const primary = annex.settingsFromPrimary(raw);
      if (key === 'annex.on') return { ...primary, enableServer: value as boolean, enableClient: value as boolean, ...(value && { networkEnabled: true }) };
      return { ...primary, [key.split('.')[1]]: value, ...(key === 'annex.alias' && typeof value === 'string' && value.trim() && { deviceName: value }) };
    }, precondition);
  } else if (key.startsWith('chatRuntime.')) {
    // The same map Settings › Agents & providers saves, the same cleaning, one provider's mode changed.
    check();
    const raw = persisted('chat-runtime-settings.json');
    if (raw === 'unreadable' || (typeof raw === 'object' && Array.isArray(raw))) throw new RemoteAppSettingsError('settings_unreadable');
    const current = typeof raw === 'object' ? raw as Record<string, unknown> : {};
    const provider = key.slice('chatRuntime.'.length);
    const previous = current[provider] && typeof current[provider] === 'object' ? current[provider] as Record<string, unknown> : {};
    await saveChatRuntimeSettings(cleanRuntimeSettings({ ...current, [provider]: { ...previous, mode: value } }), precondition);
  } else if (key === 'app.restart') {
    // Admission is synchronous; the existing bounded local shutdown owns the restart thereafter.
    check();
    await restartFromSettings();
  } else if (key.startsWith('telemetry.') && !legacy) {
    const { setEnabled } = await import('../telemetry/control');
    check();
    let expected = sources(key) as [Primary, Primary, string];
    const guardedCheck = () => {
      assertCurrent();
      if (hash(sources(key)) !== hash(expected)) throw new RemoteAppSettingsError('settings_changed');
    };
    const guarded: SettingsCommitPrecondition = { prepare: async () => {}, check: guardedCheck };
    const answer = await setEnabled(key.split('.')[1], value as boolean, patch.acknowledgements, {
      settings: guarded, optIn: guarded,
      afterOptIn: () => {
        const flags = expected[1];
        expected = [expected[0], { ...experimental.migrateExperimentalSettings(typeof flags === 'object' ? { ...flags } : {}), telemetry: true }, expected[2]];
      },
    });
    const result: NonNullable<RemoteAppSettings['result']> = answer.ok === true ? { status: 'completed' }
      : answer.reason === 'needs_confirmation' && 'needs' in answer
        ? { status: 'needs_confirmation', needs: answer.needs, host: answer.host, hosts: answer.hosts, followHost: answer.followHost }
        : { status: 'refused', message: 'message' in answer ? answer.message : 'The host could not apply this telemetry choice.' };
    return { ...readRemoteAppSettings(), result };
  }
  return { ...readRemoteAppSettings(), result: { status: 'completed' } };
}

/** A committed operation stays committed if its request retires after persistence/runtime effects. */
export function remoteAppSettingsReply(result: RemoteAppSettings, assertCurrent: () => void):
  | { status: 200; body: RemoteAppSettings }
  | { status: 409; body: { error: 'settings_committed_connection_changed'; committed: true } } {
  try { assertCurrent(); }
  catch (error) {
    if (!(error instanceof RemoteAppSettingsError) || error.code !== 'authorization_changed' || result.result?.status !== 'completed') throw error;
    // No catalog is disclosed to a device whose authorization ended after commit.
    return { status: 409, body: { error: 'settings_committed_connection_changed', committed: true } };
  }
  return { status: 200, body: result };
}
