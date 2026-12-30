import type { SettingsCommitPrecondition } from './settings-store';
import { backupUnreadableSettings, createSettingsStore, latestRecoveryCopy, peekStoredSettingsSync } from './settings-store';
import { readDisplaySettings, ownDisplayValue, displayInput, DISPLAY_SETTINGS_MAX_BYTES, type DisplayValue, type DisplayReceipt } from './display-settings';
import { readWithReceipt } from './display-receipt';
import { isPreviewEligible } from './preview-eligible';
import { COPILOT_ACP_REMOVED_NOTICE_KEY, PREVIEW_ONLY_EXPERIMENTAL_FLAGS, STRUCTURED_MODE_REMOVED_NOTICE_KEY, type ExperimentalSettings } from '../../shared/types';
import { RICH_CHAT_CONTENT_FLAG } from '../../shared/chat';
import { NEW_CHROME_FLAG } from '../../shared/chrome-flag';
import { isGraduatedFlagOn } from '../../shared/graduated-flags';
import { VOICE_DISPATCHER_FLAG } from '../../shared/voice';
import { noteTelemetryMutation, withTelemetryMutation } from '../telemetry/mutation-lock';

/**
 * Flags that were removed, the marker each leaves when it was on, and whether
 * it was in effect: a preview-only flag did nothing outside Preview, so a
 * leftover `true` there gets no marker.
 */
const REMOVED_FLAGS: ReadonlyArray<{ flag: string; notice: string; previewOnly: boolean }> = [
  // Agents that used structured mode now run in Chat or the terminal.
  { flag: 'structuredMode', notice: STRUCTURED_MODE_REMOVED_NOTICE_KEY, previewOnly: false },
  // The legacy Copilot ACP opt-in (#2868): Copilot chat now always uses the SDK.
  // It only selected ACP in a preview-eligible build.
  { flag: 'copilotLegacyAcp', notice: COPILOT_ACP_REMOVED_NOTICE_KEY, previewOnly: true },
];

/**
 * Drop removed flags. If one was on and in effect, leave a marker recording
 * that. Nothing shows a notice for it any more (#4730), and a saved marker is
 * kept. Saving the migrated settings removes the old key from disk either way.
 */
export function migrateExperimentalSettings(raw: Record<string, unknown>, previewEligible: () => boolean = isPreviewEligible): ExperimentalSettings {
  const settings = { ...raw };
  for (const { flag, notice, previewOnly } of REMOVED_FLAGS) {
    if (!(flag in settings)) continue;
    if (settings[flag] === true && (!previewOnly || previewEligible())) settings[notice] = true;
    delete settings[flag];
  }
  return settings as ExperimentalSettings;
}

const FILENAME = 'experimental-settings.json';

// A failed save must not stay in memory: a toggle that reverted would show it again on remount, and the next save would write it.
let chatTipCachedLoadUncertain = false;
export function isChatTipExperimentalReadUncertain(): boolean { return chatTipCachedLoadUncertain; }
const store = createSettingsStore<ExperimentalSettings>(FILENAME, {}, migrateExperimentalSettings, {
  audit: { key: 'experimental' },
  displaySnapshot: true,
  rollBackFailedSaves: true,
  // Other flag consumers rely on the pending runtime view. Appearance
  // broadcasts and fresh windows must see only the committed gradient flag.
  publishPendingSave: (current, next) => current.themeGradients === next.themeGradients,
  skipUnchangedUpdates: true,
  onLoad: (result) => {
    if ('error' in result) {
      chatTipCachedLoadUncertain = (result.error as NodeJS.ErrnoException)?.code !== 'ENOENT';
      return;
    }
    try {
      const parsed: unknown = JSON.parse(result.raw);
      chatTipCachedLoadUncertain = parsed === null || typeof parsed !== 'object' || Array.isArray(parsed);
    } catch {
      // telemetry-exempt: the toast defers if the cached source is uncertain.
      chatTipCachedLoadUncertain = true;
    }
  },
});

function pickFlags(settings: ExperimentalSettings, keep: (key: string) => boolean): ExperimentalSettings {
  return Object.fromEntries(Object.entries(settings).filter(([key]) => keep(key)));
}

const isPreviewOnly = (key: string): boolean => PREVIEW_ONLY_EXPERIMENTAL_FLAGS.includes(key);

/**
 * Whether there is a file and it can't be read. The store falls back to `{}`
 * then, which on its own looks the same as nothing saved: a graduated flag would
 * read as on when the person's saved false may be in that file.
 */
export function savedSettingsUnreadable(primary?: ReturnType<typeof peekStoredSettingsSync>): boolean {
  return savesInFlight > 0 ? unreadableBeforeSaves : primary === undefined ? fileUnreadableNow() : primary === 'unreadable';
}

const fileUnreadableNow = (): boolean => peekStoredSettingsSync(FILENAME) === 'unreadable';

/**
 * Saves queued or being written by this process. Until the atomic replacement
 * commits, an unreadable original remains unreadable. Keep the answer from
 * before the queued saves until they finish.
 */
let savesInFlight = 0;
let unreadableBeforeSaves = false;

async function updateFlags(fn: (current: ExperimentalSettings) => ExperimentalSettings, precondition?: SettingsCommitPrecondition): Promise<void> {
  return withTelemetryMutation('opt-in', async token => {
    if (savesInFlight === 0) unreadableBeforeSaves = fileUnreadableNow();
    savesInFlight++;
    try {
      let changed = false;
      await store.update(current => {
        const next = fn(current);
        changed = next !== current;
        if (current.telemetry !== next.telemetry) noteTelemetryMutation('opt-in', token);
        return next;
      }, precondition);
      if (changed) chatTipCachedLoadUncertain = false;
    } finally {
      savesInFlight--;
    }
  }, precondition?.telemetryMutation);
}

/**
 * Off while the file can't be read: a saved false in it is an opt-out, so it isn't guessed away.
 * Each has a switch outside Experimental, so a false written over the file has a way back.
 * Azure Voice Live needs voice too, so it is off with it.
 * The Dispatcher's old flag is one too: its way back is the switch in Settings > Dispatcher, which wins over it.
 * The layout flag no longer chooses a layout (#3983). It stays here so a saved
 * false lost with the file is still saved as false, for older versions and paired computers.
 */
const OFF_WHEN_UNREADABLE = ['chat', RICH_CHAT_CONTENT_FLAG, NEW_CHROME_FLAG, VOICE_DISPATCHER_FLAG, 'dispatcher'];

/** What those read as, for the renderer and for a write over the file: a choice in it isn't guessed away. */
const offWhenUnreadable = (): ExperimentalSettings => Object.fromEntries(OFF_WHEN_UNREADABLE.map((key) => [key, false]));

/** Chat, rich content, voice or the Dispatcher's old flag: on unless saved off, and off while the file can't be read. */
export function isGraduatedFeatureOn(key: string): boolean {
  return !savedSettingsUnreadable() && isGraduatedFlagOn(getSettings(), key);
}

/** What is saved, whatever this build honours. */
export const getStoredSettings = store.get;

/** The flags in force: in a build that isn't preview-eligible, the preview-only ones read as off. An unverified main-owned flag isn't a flag at all. */
export function getSettings(): ExperimentalSettings {
  const saved = store.get();
  const eligible = isPreviewEligible();
  return pickFlags(saved, (key) => (eligible || !isPreviewOnly(key)) && !(MAIN_OWNED_FLAGS.includes(key) && typeof saved[key] !== 'boolean'));
}

/**
 * Saved flags only main sets. The renderer gets them with the rest, and whatever
 * it sends back for them, including nothing, leaves the saved value alone.
 */
const MAIN_OWNED_FLAGS: readonly string[] = ['telemetry'];

/**
 * A main-owned flag whose value was lost: the file couldn't be read and is being
 * overwritten. Its key stays, so the next load still knows the value can't be
 * verified, however any other save went. `null` because it's falsy everywhere:
 * older builds read their flags with `=== true` and `!!`, and keep the key.
 */
const unverifiedFlags = (): ExperimentalSettings =>
  Object.fromEntries(MAIN_OWNED_FLAGS.map((key): [string, null] => [key, null])) as unknown as ExperimentalSettings;

/** What one flag holds on disk right now, not what this run has in memory. A value of the wrong type is unreadable. */
export function peekStoredFlag(key: string): 'true' | 'false' | 'missing' | 'unreadable' {
  const stored = peekStoredSettingsSync(FILENAME);
  if (stored === 'missing' || stored === 'unreadable') return stored;
  if (!(key in stored)) return 'missing';
  return stored[key] === true ? 'true' : stored[key] === false ? 'false' : 'unreadable';
}

/**
 * Keep a copy of a file that can't be read, because the next save replaces it.
 * Throws if it can't, and the save must then not happen.
 */
export function preserveUnreadableFile(): void {
  if (fileUnreadableNow()) backupUnreadableSettings(FILENAME);
}

/** Where a copy of the unreadable file was kept, if one was. */
export function recoveryCopyPath(): string | undefined {
  return latestRecoveryCopy(FILENAME);
}

/**
 * Set one saved flag and leave the rest as they are, whatever this build honours.
 * Rejects if it can't be saved, with the file as it was and this run back on the
 * value it had.
 */
export async function setStoredFlag(key: string, value: boolean, precondition?: SettingsCommitPrecondition): Promise<void> {
  await updateFlags((current) => {
    const persisted = precondition ? peekStoredSettingsSync(FILENAME) : undefined;
    const base = typeof persisted === 'object' ? migrateExperimentalSettings(persisted) : persisted === 'missing' ? {} : current;
    const unreadable = fileUnreadableNow();
    // The earlier save has settled by the time this callback sees its value.
    if (!precondition && current[key] === value && !unreadable) return current;
    if (unreadable) preserveUnreadableFile();
    return { ...base, ...(unreadable ? offWhenUnreadable() : {}), [key]: value };
  }, precondition);
}

/** The flags as the renderer reads them, so it agrees with isGraduatedFeatureOn. */
export function getSettingsForRenderer(): ExperimentalSettings {
  const settings = getSettings();
  if (!savedSettingsUnreadable()) return settings;
  return { ...settings, ...offWhenUnreadable() };
}

/**
 * Save the flags. Callers write back what getSettings gave them, so in a build
 * that isn't preview-eligible the saved preview-only flags are kept as they are,
 * and turning Preview on later finds them again. Main-owned flags are kept as
 * saved in every build.
 */
export async function saveSettings(
  settings: ExperimentalSettings,
  options?: { preserveThemeGradients: true },
): Promise<void> {
  const eligible = isPreviewEligible();
  const keepSaved = (key: string): boolean => MAIN_OWNED_FLAGS.includes(key) || (!eligible && isPreviewOnly(key))
    || (options?.preserveThemeGradients === true && key === 'themeGradients');
  // Inside the update, so it runs after any save still being written: a file
  // part way through a write mustn't read as unreadable.
  await updateFlags((saved) => {
    const unreadable = fileUnreadableNow();
    if (unreadable) preserveUnreadableFile();
    return {
      ...(unreadable ? offWhenUnreadable() : {}),
      ...pickFlags(settings, (key) => !keepSaved(key)),
      ...pickFlags(saved, keepSaved),
      ...(unreadable ? unverifiedFlags() : {}),
    };
  });
}

/** Only graduated metadata flags used by read-only Details; no migration or cold store load. */
export function readGraduatedFlagForDisplay(key: 'chat' | 'dispatcher' | typeof NEW_CHROME_FLAG): DisplayValue<boolean> {
  const field = `Host ${key} flag`;
  if (savesInFlight > 0 && unreadableBeforeSaves) return { state: 'unavailable', inputs: [{ field, source: 'host-cache', observedAt: Date.now() }] };
  // The ordinary runtime gate explicitly honors an unreadable current primary,
  // even with a warm cache. Preserve its queued-save latch without warming it.
  if (savesInFlight === 0 && peekStoredSettingsSync(FILENAME, { maxBytes: DISPLAY_SETTINGS_MAX_BYTES }) === 'unreadable') {
    return { state: 'unavailable', inputs: [{ field, source: 'primary', observedAt: Date.now() }] };
  }
  const evidence = readDisplaySettings(store, FILENAME), inputs = [displayInput(field, evidence)];
  if (evidence.state !== 'ok') return { state: 'unavailable', inputs };
  const value = ownDisplayValue(evidence.raw, key);
  return value === undefined || typeof value === 'boolean'
    ? { state: 'ok', value: value !== false, inputs } : { state: 'unavailable', inputs };
}

/** Configured Chat gate only; no running-agent or provider claim. */
export function readChatFlagForSettings(options: { receipts?: DisplayReceipt[] } = {}) {
  const read = (): { stored: boolean | null; effective: boolean | null; source: 'app' | 'default' | 'uncertain'; state: 'ok' | 'unavailable' | 'uncertain' } => {
    if (savesInFlight > 0) return { stored: null, effective: null, source: 'uncertain', state: 'uncertain' };
    const flag = readGraduatedFlagForDisplay('chat');
    const evidence = readDisplaySettings(store, FILENAME);
    if (evidence.state !== 'ok') return { stored: null, effective: null, source: 'uncertain', state: 'uncertain' };
    const saved = ownDisplayValue(evidence.raw, 'chat');
    if (saved !== undefined && typeof saved !== 'boolean') return { stored: null, effective: null, source: 'app', state: 'unavailable' };
    if (flag.state !== 'ok') return { stored: null, effective: null, source: 'uncertain', state: 'uncertain' };
    return { stored: typeof saved === 'boolean' ? saved : null, effective: flag.value, source: saved === undefined ? 'default' : 'app', state: 'ok' };
  };
  return readWithReceipt(read, (value) => value, options.receipts);
}
