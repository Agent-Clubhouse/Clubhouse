/** Fixed allowlisted preference only. No clipboard contents, Browser KV, policy changes or settings-store loads. */
import * as path from 'path';
import { capturePassivePreferences, passiveField, passiveKey, readPassiveJsonFile, unlessBoolean } from './passive-json-file';
import { CLIPBOARD_SETTINGS, isClipboardCompatPlatform } from '../../shared/settings-definitions';
import { CLIPBOARD_PREFERENCES_LIMITS, isClipboardSecurityPreferencesSnapshot, type ClipboardSecurityPreferencesSnapshot, type ClipboardSecurityPreferencesView } from '../../shared/remote-clipboard-security-preferences';

function capture(root: string) {
  const file = readPassiveJsonFile([root], path.join(root, CLIPBOARD_SETTINGS.filename), CLIPBOARD_PREFERENCES_LIMITS.primaryBytes), platform = process.platform;
  const fallback = isClipboardCompatPlatform(platform);
  const stored = passiveField<boolean>(file, 'clipboardCompat', unlessBoolean);
  const view: ClipboardSecurityPreferencesView = { version: 1, state: 'recorded', scope: 'clipboard', clipboardObserved: false, clipboardCompat: {
    stored, default: { value: fallback, source: 'default', reason: 'platform' }, resolved: stored.state === 'unavailable' ? { ...stored }
      : stored.state === 'stored' ? { state: 'resolved', value: stored.value, source: 'stored' } : { state: 'resolved', value: fallback, source: 'default', reason: 'platform' },
    effective: { state: 'unavailable', reason: 'host-cache-unobserved' },
  } };
  if (!isClipboardSecurityPreferencesSnapshot(view)) throw new Error('invalid projection');
  return { key: passiveKey([root, platform, file.key]), view };
}
/** The future adapter must add its original human/window/pair authority receipt. */
export const captureClipboardSecurityPreferences = (): { current(): boolean; snapshot(): ClipboardSecurityPreferencesSnapshot } => capturePassivePreferences(capture);
