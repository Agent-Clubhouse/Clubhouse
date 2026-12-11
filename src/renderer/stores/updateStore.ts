import { create } from 'zustand';
import type { UpdateStatus, UpdateSettings, PendingReleaseNotes, VersionHistoryEntry } from '../../shared/types';

export const DISMISS_DURATION_MS = 4 * 60 * 60 * 1000; // 4 hours

let dismissTimer: ReturnType<typeof setTimeout> | null = null;

interface UpdateStoreState {
  status: UpdateStatus;
  settings: UpdateSettings;
  dismissed: boolean;
  whatsNew: PendingReleaseNotes | null;
  showWhatsNew: boolean;
  versionHistoryMarkdown: string | null;
  versionHistoryEntries: VersionHistoryEntry[];
  versionHistoryLoading: boolean;
  versionHistoryError: string | null;
  loadSettings: () => Promise<void>;
  saveSettings: (settings: UpdateSettings) => Promise<void>;
  checkForUpdates: () => Promise<void>;
  refreshCheckSettings: () => Promise<void>;
  applyUpdate: () => Promise<void>;
  openUpdateDownload: () => void;
  dismiss: () => void;
  checkWhatsNew: () => Promise<void>;
  dismissWhatsNew: () => Promise<void>;
  loadVersionHistory: () => Promise<void>;
}

const DEFAULT_STATUS: UpdateStatus = {
  state: 'idle',
  availableVersion: null,
  releaseNotes: null,
  releaseMessage: null,
  downloadProgress: 0,
  error: null,
  downloadPath: null,
  artifactUrl: null,
  applyAttempted: false,
};

const DEFAULT_SETTINGS: UpdateSettings = {
  autoUpdate: true,
  previewChannel: false,
  lastCheck: null,
  lastCheckError: null,
  dismissedVersion: null,
  lastSeenVersion: null,
};

const PREFERENCE_KEYS = ['autoUpdate', 'previewChannel'] as const;
type PreferenceKey = typeof PREFERENCE_KEYS[number];
/** Per preference: the last value main confirmed saved, and which save is the latest. */
const confirmedPreferences: Partial<Record<PreferenceKey, boolean>> = {};
const latestPreferenceSave: Partial<Record<PreferenceKey, number>> = {};
/** The save (or load) that set each confirmed value: an older save's late reply can't replace a newer one. */
const confirmedPreferenceSeq: Partial<Record<PreferenceKey, number>> = {};
let preferenceSaveSeq = 0;
/** Tests only: forget save bookkeeping between cases. */
export function _resetPreferenceSavesForTesting(): void {
  for (const key of PREFERENCE_KEYS) { delete confirmedPreferences[key]; delete latestPreferenceSave[key]; delete confirmedPreferenceSeq[key]; }
}

export const useUpdateStore = create<UpdateStoreState>((set, get) => ({
  status: DEFAULT_STATUS,
  settings: DEFAULT_SETTINGS,
  dismissed: false,
  whatsNew: null,
  showWhatsNew: false,
  versionHistoryMarkdown: null,
  versionHistoryEntries: [],
  versionHistoryLoading: false,
  versionHistoryError: null,

  loadSettings: async () => {
    try {
      const [settings, status] = await Promise.all([
        window.clubhouse.app.getUpdateSettings(),
        window.clubhouse.app.getUpdateStatus(),
      ]);
      // What main has saved: a failed save goes back to this.
      for (const key of PREFERENCE_KEYS) {
        confirmedPreferences[key] = (settings || DEFAULT_SETTINGS)[key];
        confirmedPreferenceSeq[key] = preferenceSaveSeq;
      }
      set({
        settings: settings || DEFAULT_SETTINGS,
        status: status || DEFAULT_STATUS,
      });
    } catch {
      // Keep defaults on error
    }
  },

  saveSettings: async (settings: UpdateSettings) => {
    // Send only the preferences that changed; main merges them over the saved file, so this
    // window's copies of updater-owned fields (dismissed version, last seen) can't overwrite it.
    const before = get().settings;
    const patch: Partial<Record<PreferenceKey, boolean>> = {};
    for (const key of PREFERENCE_KEYS) if (settings[key] !== before[key]) patch[key] = settings[key];
    const keys = Object.keys(patch) as PreferenceKey[];
    if (keys.length === 0) return;
    const seq = ++preferenceSaveSeq;
    for (const key of keys) {
      confirmedPreferences[key] ??= before[key];
      latestPreferenceSave[key] = seq;
    }
    set((s) => ({ settings: { ...s.settings, ...patch } }));
    try {
      await window.clubhouse.app.saveUpdateSettings(patch);
      for (const key of keys) {
        // Replies can arrive out of order: only a save newer than the current confirmation replaces it.
        if (seq > (confirmedPreferenceSeq[key] ?? 0)) { confirmedPreferences[key] = patch[key]; confirmedPreferenceSeq[key] = seq; }
      }
    } catch {
      // telemetry-exempt: no renderer report. Main's aggregate settings signal covers disk-write failures only, not a refused (invalid) patch or a reply lost after the write committed.
      // On any failure the switch goes back to its last confirmed value, which may differ from what was persisted until settings are read again.
      // Only a field whose latest save this was goes back, to its last saved value: a later save wins.
      set((s) => {
        const reverted = { ...s.settings };
        for (const key of keys) {
          const saved = confirmedPreferences[key];
          if (latestPreferenceSave[key] === seq && saved !== undefined) reverted[key] = saved;
        }
        return { settings: reverted };
      });
    }
  },

  checkForUpdates: async () => {
    // Show "Checking…" right away; main broadcasts the same state a moment later.
    set((s) => ({ status: { ...s.status, state: 'checking' } }));
    try {
      const status = await window.clubhouse.app.checkForUpdates();
      set({ status, dismissed: false });
    } catch (err) {
      // Main records its own failures; this is the IPC call itself failing.
      set((s) => ({
        status: { ...s.status, state: 'error', error: err instanceof Error ? err.message : String(err) },
      }));
    }
    // Main saves the check time and any failure reason; pick them up.
    await get().refreshCheckSettings();
  },

  refreshCheckSettings: async () => {
    try {
      const saved = await window.clubhouse.app.getUpdateSettings();
      if (saved) {
        set((s) => ({ settings: { ...s.settings, lastCheck: saved.lastCheck, lastCheckError: saved.lastCheckError ?? null } }));
      }
    } catch {
      // Keep what is shown
    }
  },

  applyUpdate: async () => {
    try {
      await window.clubhouse.app.applyUpdate();
    } catch {
      // On failure, main process sets error state with artifactUrl preserved
      // via the UPDATE_STATUS_CHANGED broadcast — no extra action needed here.
    }
  },

  openUpdateDownload: () => {
    const { status: s } = get();
    if (s.artifactUrl) {
      window.clubhouse.app.openExternalUrl(s.artifactUrl);
    }
  },

  dismiss: () => {
    set({ dismissed: true });
    // Re-show the banner after 4 hours
    if (dismissTimer) clearTimeout(dismissTimer);
    dismissTimer = setTimeout(() => {
      set({ dismissed: false });
      dismissTimer = null;
    }, DISMISS_DURATION_MS);
  },

  checkWhatsNew: async () => {
    try {
      const pending = await window.clubhouse.app.getPendingReleaseNotes();
      if (!pending) return;

      // Check if this is actually an upgrade (not a fresh install)
      const currentVersion = await window.clubhouse.app.getVersion();
      const { settings } = get();
      if (settings.lastSeenVersion === currentVersion) {
        // Same version — not an upgrade; clean up stale file
        await window.clubhouse.app.clearPendingReleaseNotes();
        return;
      }

      set({ whatsNew: pending, showWhatsNew: true });
    } catch {
      // Non-critical
    }
  },

  dismissWhatsNew: async () => {
    set({ whatsNew: null, showWhatsNew: false });
    try {
      await window.clubhouse.app.clearPendingReleaseNotes();
      const currentVersion = await window.clubhouse.app.getVersion();
      set((s) => ({ settings: { ...s.settings, lastSeenVersion: currentVersion } }));
      await window.clubhouse.app.saveUpdateSettings({ lastSeenVersion: currentVersion });
    } catch {
      // Non-critical
    }
  },

  loadVersionHistory: async () => {
    set({ versionHistoryLoading: true, versionHistoryError: null });
    try {
      const result = await window.clubhouse.app.getVersionHistory();
      set({
        versionHistoryMarkdown: result.markdown,
        versionHistoryEntries: result.entries,
        versionHistoryLoading: false,
      });
    } catch (err) {
      set({
        versionHistoryLoading: false,
        versionHistoryError: err instanceof Error ? err.message : String(err),
      });
    }
  },
}));

/** Clear the dismiss timer. Call in test teardown to avoid leaked timers. */
export function resetDismissTimer(): void {
  if (dismissTimer) {
    clearTimeout(dismissTimer);
    dismissTimer = null;
  }
}

// Listen for status updates from main process
export function initUpdateListener(): () => void {
  return window.clubhouse.app.onUpdateStatusChanged((status) => {
    useUpdateStore.setState({ status: status as UpdateStatus });
    // A finished check (background ones too) saved its time and any failure reason first.
    if (status.state !== 'checking' && status.state !== 'downloading') {
      void useUpdateStore.getState().refreshCheckSettings();
    }
    // If a new version becomes ready, un-dismiss so the banner shows
    if (status.state === 'ready') {
      useUpdateStore.setState({ dismissed: false });
    }
  });
}
