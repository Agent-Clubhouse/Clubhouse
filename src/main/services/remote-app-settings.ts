import { createHash } from 'crypto';
import { RICH_CHAT_CONTENT_FLAG } from '../../shared/chat';
import { parseRemoteAppSettingsPatch, type RemoteAppSettings } from '../../shared/remote-app-settings';
import * as experimental from './experimental-settings';
import { peekStoredSettingsSync } from './settings-store';
import { isSafeModeActive } from './safe-mode';
import { settingsChanged } from '../telemetry/feature-events';

export class RemoteAppSettingsError extends Error {
  constructor(readonly code: 'invalid_settings' | 'settings_changed' | 'settings_unreadable' | 'authorization_changed') { super(code); }
}
/** Capture the original effective pairing once, including temporary pairings. */
export function remoteAppSettingsFence(trust: () => string | null, live: () => boolean): () => void {
  const original = trust();
  return () => {
    if (!original || trust() !== original || !live()) throw new RemoteAppSettingsError('authorization_changed');
  };
}
const persisted = () => peekStoredSettingsSync('experimental-settings.json', { maxBytes: 64 * 1024 });
const unreadable = (raw: ReturnType<typeof persisted>) => raw === 'unreadable' || typeof raw === 'object' && RICH_CHAT_CONTENT_FLAG in raw && typeof raw[RICH_CHAT_CONTENT_FLAG] !== 'boolean';
const revisionOf = (value: ReturnType<typeof persisted>) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Only this allowlisted switch is projected; no paths, secrets or arbitrary flags. */
export function readRemoteAppSettings(): RemoteAppSettings {
  const raw = persisted();
  const stored = typeof raw === 'object' && typeof raw[RICH_CHAT_CONTENT_FLAG] === 'boolean' ? raw[RICH_CHAT_CONTENT_FLAG] as boolean : null;
  return {
    version: 1, revision: revisionOf(raw),
    richChatContent: { stored, effective: experimental.isGraduatedFeatureOn(RICH_CHAT_CONTENT_FLAG), source: unreadable(raw) ? 'unreadable' : stored === null ? 'default' : 'saved' },
    startup: { safeMode: isSafeModeActive() },
  };
}

/** Writes join the existing settings queue. The final check is at atomic rename,
 * after filesystem awaits, rather than against the store's speculative cache. */
export async function patchRemoteAppSettings(input: unknown, assertCurrent: () => void): Promise<RemoteAppSettings> {
  const patch = parseRemoteAppSettingsPatch(input);
  if (!patch) throw new RemoteAppSettingsError('invalid_settings');
  const check = () => {
    assertCurrent();
    const raw = persisted();
    if (unreadable(raw)) throw new RemoteAppSettingsError('settings_unreadable');
    if (revisionOf(raw) !== patch.expectedRevision) throw new RemoteAppSettingsError('settings_changed');
  };
  check();
  await experimental.setStoredFlag(RICH_CHAT_CONTENT_FLAG, patch.richChatContent, { prepare: async () => {}, check });
  settingsChanged('experimental');
  return readRemoteAppSettings();
}
