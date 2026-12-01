import { createHash, randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { app } from 'electron';
import { canonical } from '../../shared/canonical';
import { RICH_CHAT_CONTENT_FLAG } from '../../shared/chat';
import { PREVIEW_ONLY_EXPERIMENTAL_FLAGS } from '../../shared/types';
import { parseRemoteAppSettingsPatch, REMOTE_APP_SETTING_DEFINITIONS, validRemoteSettingValue, type RemoteAppSetting, type RemoteAppSettingKey, type RemoteAppSettings } from '../../shared/remote-app-settings';
import * as experimental from './experimental-settings';
import * as annex from './annex-settings';
import { summarizeAnnexNetworkSettings } from './annex-settings-status';
import { peekStoredSettingsSync, type SettingsCommitPrecondition } from './settings-store';
import { isSafeModeActive } from './safe-mode';
import { isPreviewEligible } from './preview-eligible';
import { settingsChanged } from '../telemetry/feature-events';
import { getTelemetrySettings } from '../telemetry/settings';
import { TELEMETRY_CONSENT_VERSION } from '../../shared/telemetry/settings-types';
import { getRemoteAnnexSettingsHost, remoteAnnexServerListening, restartFromSettings } from './remote-app-settings-host';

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
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable';
  }
}
function sources(key: RemoteAppSettingKey): unknown {
  if (key.startsWith('experimental.')) return [persisted(), isPreviewEligible()];
  if (key.startsWith('annex.')) return persisted('annex-settings.json');
  if (key.startsWith('telemetry.')) return [persisted('telemetry-settings.json'), persisted(), secretRevision()];
  return [instanceId, persisted(), persisted('annex-settings.json'), persisted('telemetry-settings.json')];
}
function projection(key: RemoteAppSettingKey): RemoteAppSetting {
  const field = key.split('.')[1];
  const revision = hash(sources(key));
  if (key === 'app.restart' || key === 'annex.reset') return { key, revision, stored: null, effective: false, source: 'default', writable: true };
  if (key === 'annex.on') {
    const raw = persisted('annex-settings.json');
    const unreadable = raw === 'unreadable' || typeof raw === 'object' && ['enableServer', 'enableClient', 'enabled'].some((k) => k in raw && typeof raw[k] !== 'boolean');
    const primary = raw === 'unreadable' ? null : annex.settingsFromPrimary(raw);
    const effective = annex.getSettings();
    return { key, revision, stored: unreadable || raw === 'missing' ? null : !!(primary.enableServer || primary.enableClient),
      effective: !!(effective.enableServer || effective.enableClient), source: unreadable ? 'unreadable' : raw === 'missing' ? 'default' : 'saved', writable: !unreadable };
  }
  if (key.startsWith('telemetry.')) {
    const settings = getTelemetrySettings();
    const entry = settings.destinations.find((d) => d.kind === field);
    const raw = persisted('telemetry-settings.json');
    const unreadable = raw === 'unreadable' || persisted() === 'unreadable' || secretRevision() === 'unreadable';
    return { key, revision, stored: entry?.enabled === true, effective: entry?.enabled === true && settings.consentVersion >= TELEMETRY_CONSENT_VERSION && !settings.exportSuspended,
      source: unreadable ? 'unreadable' : raw === 'missing' ? 'default' : 'saved', writable: !unreadable,
      ...(settings.exportSuspended && { reason: 'Telemetry export is paused by the host. Its settings must be recovered before export can resume.' }) };
  }
  const raw = persisted(key.startsWith('annex.') ? 'annex-settings.json' : 'experimental-settings.json');
  const hasStored = typeof raw === 'object' && Object.prototype.hasOwnProperty.call(raw, field);
  const stored = hasStored ? raw[field] : null;
  const unreadable = raw === 'unreadable' || hasStored && !validRemoteSettingValue(key, stored);
  const previewOff = key.startsWith('experimental.') && PREVIEW_ONLY_EXPERIMENTAL_FLAGS.includes(field) && !isPreviewEligible();
  const resolved = key.startsWith('annex.')
    ? (annex.getSettings() as unknown as Record<string, boolean | string>)[field] ?? (field === 'networkEnabled' || field === 'acceptHandoffs' ? true : field === 'loopbackOnly' ? false : '')
    : PREVIEW_ONLY_EXPERIMENTAL_FLAGS.includes(field) ? experimental.getSettings()[field] === true : experimental.isGraduatedFeatureOn(field);
  const definition = REMOTE_APP_SETTING_DEFINITIONS.find((d) => d.key === key)!;
  const effective = definition.kind === 'boolean' ? resolved === true : typeof resolved === 'string' ? resolved : '';
  return { key, revision, stored: unreadable ? null : stored as boolean | string | null, effective,
    source: unreadable ? 'unreadable' : stored === null ? 'default' : 'saved', writable: !unreadable && !previewOff,
    ...(previewOff && { reason: 'This host build is not eligible for experimental features.' }) };
}

/** A bounded allowlist; credentials, hash salts, arbitrary flags and pairing codes never leave the host. */
export function readRemoteAppSettings(): RemoteAppSettings {
  const raw = persisted();
  const rich = projection('experimental.richChatContent');
  const runtime = summarizeAnnexNetworkSettings(annex.getSettings());
  return { version: 1, revision: legacyRevision(raw),
    richChatContent: { stored: rich.stored as boolean | null, effective: rich.effective as boolean, source: rich.source },
    startup: { safeMode: isSafeModeActive(), instanceId }, catalog: REMOTE_APP_SETTING_DEFINITIONS.map((definition) => projection(definition.key)),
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
    await experimental.setStoredFlag(key.split('.')[1], value as boolean, precondition);
    settingsChanged('experimental');
  } else if (key === 'annex.reset') {
    await getRemoteAnnexSettingsHost().reset(precondition);
  } else if (key.startsWith('annex.')) {
    const host = getRemoteAnnexSettingsHost();
    const previous = annex.getSettings();
    const updated = await annex.updateSettings(() => {
      check();
      const raw = persisted('annex-settings.json');
      if (raw === 'unreadable') throw new RemoteAppSettingsError('settings_unreadable');
      const primary = annex.settingsFromPrimary(raw);
      if (key === 'annex.on') return { ...primary, enableServer: value as boolean, enableClient: value as boolean, ...(value && { networkEnabled: true }) };
      return { ...primary, [key.split('.')[1]]: value, ...(key === 'annex.alias' && typeof value === 'string' && value.trim() && { deviceName: value }) };
    }, precondition);
    settingsChanged('annex');
    host.apply(updated, previous);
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
