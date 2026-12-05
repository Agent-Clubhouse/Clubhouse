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
    const patch: { autoUpdate?: boolean; previewChannel?: boolean } = {};
    if (settings.autoUpdate !== before.autoUpdate) patch.autoUpdate = settings.autoUpdate;
    if (settings.previewChannel !== before.previewChannel) patch.previewChannel = settings.previewChannel;
    if (Object.keys(patch).length === 0) return;
    set((s) => ({ settings: { ...s.settings, ...patch } }));
    try {
      await window.clubhouse.app.saveUpdateSettings(patch);
    } catch {
      // telemetry-exempt: main logs its own save failures; the switch goes back to what's saved.
      // Revert only what this save changed and nothing has changed since.
      set((s) => {
        const reverted = { ...s.settings };
        if (patch.autoUpdate !== undefined && reverted.autoUpdate === patch.autoUpdate) reverted.autoUpdate = before.autoUpdate;
        if (patch.previewChannel !== undefined && reverted.previewChannel === patch.previewChannel) reverted.previewChannel = before.previewChannel;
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
