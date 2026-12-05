import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { useUpdateStore, initUpdateListener, DISMISS_DURATION_MS, _resetPreferenceSavesForTesting } from './updateStore';

// Mock window.clubhouse API
const mockGetUpdateSettings = vi.fn();
const mockSaveUpdateSettings = vi.fn();
const mockCheckForUpdates = vi.fn();
const mockGetUpdateStatus = vi.fn();
const mockApplyUpdate = vi.fn();
const mockOnUpdateStatusChanged = vi.fn();
const mockGetVersion = vi.fn();
const mockGetPendingReleaseNotes = vi.fn();
const mockClearPendingReleaseNotes = vi.fn();
const mockOpenExternalUrl = vi.fn();

Object.defineProperty(globalThis, 'window', {
  value: {
    clubhouse: {
      app: {
        getUpdateSettings: mockGetUpdateSettings,
        saveUpdateSettings: mockSaveUpdateSettings,
        checkForUpdates: mockCheckForUpdates,
        getUpdateStatus: mockGetUpdateStatus,
        applyUpdate: mockApplyUpdate,
        onUpdateStatusChanged: mockOnUpdateStatusChanged,
        getVersion: mockGetVersion,
        getPendingReleaseNotes: mockGetPendingReleaseNotes,
        clearPendingReleaseNotes: mockClearPendingReleaseNotes,
        openExternalUrl: mockOpenExternalUrl,
      },
    },
  },
  writable: true,
});

describe('updateStore', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGetVersion.mockResolvedValue('0.27.0');
    mockGetPendingReleaseNotes.mockResolvedValue(null);
    mockClearPendingReleaseNotes.mockResolvedValue(undefined);
    useUpdateStore.setState({
      status: {
        state: 'idle',
        availableVersion: null,
        releaseNotes: null,
        releaseMessage: null,
        downloadProgress: 0,
        error: null,
        downloadPath: null,
        artifactUrl: null,
        applyAttempted: false,
      },
      settings: {
        autoUpdate: true,
        lastCheck: null,
        dismissedVersion: null,
        lastSeenVersion: null,
      },
      dismissed: false,
      whatsNew: null,
      showWhatsNew: false,
    });
  });

  describe('initial state', () => {
    it('defaults to idle state', () => {
      const { status } = useUpdateStore.getState();
      expect(status.state).toBe('idle');
    });

    it('defaults to auto-update enabled', () => {
      const { settings } = useUpdateStore.getState();
      expect(settings.autoUpdate).toBe(true);
    });

    it('defaults to not dismissed', () => {
      const { dismissed } = useUpdateStore.getState();
      expect(dismissed).toBe(false);
    });

    it('defaults whatsNew to null', () => {
      const { whatsNew, showWhatsNew } = useUpdateStore.getState();
      expect(whatsNew).toBeNull();
      expect(showWhatsNew).toBe(false);
    });

    it('defaults artifactUrl to null', () => {
      const { status } = useUpdateStore.getState();
      expect(status.artifactUrl).toBeNull();
    });
  });

  describe('loadSettings', () => {
    it('loads settings and status from IPC', async () => {
      mockGetUpdateSettings.mockResolvedValue({
        autoUpdate: false,
        lastCheck: '2026-02-17T00:00:00Z',
        dismissedVersion: '0.26.0',
        lastSeenVersion: '0.25.0',
      });
      mockGetUpdateStatus.mockResolvedValue({
        state: 'ready',
        availableVersion: '0.27.0',
        releaseNotes: 'Bug fixes',
        releaseMessage: 'Bug Fixes & More',
        downloadProgress: 100,
        error: null,
        downloadPath: '/tmp/update.zip',
        artifactUrl: 'https://cdn.example.com/update.zip',
        applyAttempted: false,
      });

      await useUpdateStore.getState().loadSettings();

      const state = useUpdateStore.getState();
      expect(state.settings.autoUpdate).toBe(false);
      expect(state.settings.lastCheck).toBe('2026-02-17T00:00:00Z');
      expect(state.settings.lastSeenVersion).toBe('0.25.0');
      expect(state.status.state).toBe('ready');
      expect(state.status.availableVersion).toBe('0.27.0');
      expect(state.status.releaseMessage).toBe('Bug Fixes & More');
      expect(state.status.artifactUrl).toBe('https://cdn.example.com/update.zip');
    });

    it('keeps defaults on API error', async () => {
      mockGetUpdateSettings.mockRejectedValue(new Error('IPC failed'));
      mockGetUpdateStatus.mockRejectedValue(new Error('IPC failed'));

      await useUpdateStore.getState().loadSettings();

      const state = useUpdateStore.getState();
      expect(state.settings.autoUpdate).toBe(true);
      expect(state.status.state).toBe('idle');
    });

    it('handles null settings response', async () => {
      mockGetUpdateSettings.mockResolvedValue(null);
      mockGetUpdateStatus.mockResolvedValue(null);

      await useUpdateStore.getState().loadSettings();

      const state = useUpdateStore.getState();
      expect(state.settings.autoUpdate).toBe(true);
      expect(state.status.state).toBe('idle');
    });
  });

  describe('saveSettings', () => {
    const shown = { autoUpdate: true, previewChannel: false, lastCheck: null, lastCheckError: null, dismissedVersion: null, lastSeenVersion: '0.26.0' };

    beforeEach(() => _resetPreferenceSavesForTesting());

    it('updates local state and sends only the changed preference (#4140)', async () => {
      useUpdateStore.setState({ settings: { ...shown } });
      mockSaveUpdateSettings.mockResolvedValue(undefined);

      await useUpdateStore.getState().saveSettings({ ...shown, autoUpdate: false });

      expect(useUpdateStore.getState().settings.autoUpdate).toBe(false);
      // Never this window's copies of updater-owned fields, so a stale dismissedVersion can't be written back.
      expect(mockSaveUpdateSettings).toHaveBeenCalledWith({ autoUpdate: false });
    });

    it('puts the switch back when the save fails (#4140)', async () => {
      useUpdateStore.setState({ settings: { ...shown } });
      mockSaveUpdateSettings.mockRejectedValue(new Error('disk full'));

      await useUpdateStore.getState().saveSettings({ ...shown, previewChannel: true });

      expect(useUpdateStore.getState().settings.previewChannel).toBe(false);
      expect(useUpdateStore.getState().settings.autoUpdate).toBe(true);
    });

    it('keeps a later save when an earlier one fails: off, on, off with the first failing last (#4140)', async () => {
      useUpdateStore.setState({ settings: { ...shown } });
      const deferred: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
      mockSaveUpdateSettings.mockImplementation(() => new Promise<void>((resolve, reject) => { deferred.push({ resolve, reject }); }));
      const save = (autoUpdate: boolean) => useUpdateStore.getState().saveSettings({ ...useUpdateStore.getState().settings, autoUpdate });

      const a = save(false); const b = save(true); const c = save(false);
      expect(useUpdateStore.getState().settings.autoUpdate).toBe(false);
      deferred[1].resolve(); deferred[2].resolve(); await Promise.all([b, c]);
      deferred[0].reject(new Error('disk full')); await a;

      // A's value equals C's, but C is the latest save, so A doesn't put the switch back.
      expect(useUpdateStore.getState().settings.autoUpdate).toBe(false);
    });

    it('puts a failed latest save back to the last value main saved, not to a pending one (#4140)', async () => {
      useUpdateStore.setState({ settings: { ...shown } });
      const deferred: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
      mockSaveUpdateSettings.mockImplementation(() => new Promise<void>((resolve, reject) => { deferred.push({ resolve, reject }); }));
      const save = (autoUpdate: boolean) => useUpdateStore.getState().saveSettings({ ...useUpdateStore.getState().settings, autoUpdate });

      const a = save(false); deferred[0].resolve(); await a;
      const b = save(true); deferred[1].reject(new Error('disk full')); await b;

      expect(useUpdateStore.getState().settings.autoUpdate).toBe(false);
    });

    it('keeps the newer confirmation when an older save replies late: A after B, then C fails (#4140)', async () => {
      useUpdateStore.setState({ settings: { ...shown, autoUpdate: false } });
      const deferred: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
      mockSaveUpdateSettings.mockImplementation(() => new Promise<void>((resolve, reject) => { deferred.push({ resolve, reject }); }));
      const save = (autoUpdate: boolean) => useUpdateStore.getState().saveSettings({ ...useUpdateStore.getState().settings, autoUpdate });

      const a = save(true); const b = save(false);
      deferred[1].resolve(); await b; // B (off) is confirmed first...
      deferred[0].resolve(); await a; // ...then A's (on) reply arrives late.
      const c = save(true); deferred[2].reject(new Error('disk full')); await c;

      // C goes back to B's newer confirmed off, not A's stale on.
      expect(useUpdateStore.getState().settings.autoUpdate).toBe(false);
    });

    it('sends nothing when no preference changed', async () => {
      useUpdateStore.setState({ settings: { ...shown } });
      await useUpdateStore.getState().saveSettings({ ...shown });
      expect(mockSaveUpdateSettings).not.toHaveBeenCalled();
    });
  });

  describe('checkForUpdates', () => {
    it('calls IPC and updates status', async () => {
      const newStatus = {
        state: 'ready' as const,
        availableVersion: '0.26.0',
        releaseNotes: 'New features',
        releaseMessage: 'New Features',
        downloadProgress: 100,
        error: null,
        downloadPath: '/tmp/update.zip',
        artifactUrl: 'https://cdn.example.com/update.zip',
      };
      mockCheckForUpdates.mockResolvedValue(newStatus);

      await useUpdateStore.getState().checkForUpdates();

      const state = useUpdateStore.getState();
      expect(state.status.state).toBe('ready');
      expect(state.status.availableVersion).toBe('0.26.0');
      expect(state.dismissed).toBe(false);
    });

    it('shows checking right away, then the saved last check time', async () => {
      useUpdateStore.setState({ settings: { ...useUpdateStore.getState().settings, lastCheck: '2026-01-01T00:00:00Z' } });
      let resolveCheck: (s: unknown) => void = () => {};
      mockCheckForUpdates.mockReturnValue(new Promise((r) => { resolveCheck = r; }));
      mockGetUpdateSettings.mockResolvedValue({
        autoUpdate: true, previewChannel: false, lastCheck: '2026-11-09T12:00:00Z', lastCheckError: null,
        dismissedVersion: null, lastSeenVersion: null,
      });

      const pending = useUpdateStore.getState().checkForUpdates();
      expect(useUpdateStore.getState().status.state).toBe('checking');
      expect(useUpdateStore.getState().settings.lastCheck).toBe('2026-01-01T00:00:00Z');

      resolveCheck({ state: 'idle', availableVersion: null, error: null });
      await pending;
      expect(useUpdateStore.getState().status.state).toBe('idle');
      expect(useUpdateStore.getState().settings.lastCheck).toBe('2026-11-09T12:00:00Z');
    });

    it('keeps the failure reason main saved', async () => {
      mockCheckForUpdates.mockResolvedValue({ state: 'error', availableVersion: null, error: 'HTTP 503' });
      mockGetUpdateSettings.mockResolvedValue({
        autoUpdate: true, previewChannel: false, lastCheck: '2026-11-09T12:00:00Z', lastCheckError: 'HTTP 503',
        dismissedVersion: null, lastSeenVersion: null,
      });

      await useUpdateStore.getState().checkForUpdates();
      expect(useUpdateStore.getState().settings.lastCheckError).toBe('HTTP 503');
    });

    it('shows an error when the check call itself rejects', async () => {
      mockCheckForUpdates.mockRejectedValue(new Error('IPC gone'));
      mockGetUpdateSettings.mockResolvedValue(undefined);

      await useUpdateStore.getState().checkForUpdates();
      expect(useUpdateStore.getState().status.state).toBe('error');
      expect(useUpdateStore.getState().status.error).toBe('IPC gone');
    });

    it('resets dismissed flag on check', async () => {
      useUpdateStore.setState({ dismissed: true });
      mockCheckForUpdates.mockResolvedValue({
        state: 'idle',
        availableVersion: null,
        releaseNotes: null,
        releaseMessage: null,
        downloadProgress: 0,
        error: null,
        downloadPath: null,
        artifactUrl: null,
      });

      await useUpdateStore.getState().checkForUpdates();

      expect(useUpdateStore.getState().dismissed).toBe(false);
    });
  });

  describe('dismiss', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('sets dismissed to true', () => {
      useUpdateStore.getState().dismiss();
      expect(useUpdateStore.getState().dismissed).toBe(true);
    });

    it('re-shows banner after 4 hours', () => {
      useUpdateStore.getState().dismiss();
      expect(useUpdateStore.getState().dismissed).toBe(true);

      // Advance just under 4 hours — should still be dismissed
      vi.advanceTimersByTime(DISMISS_DURATION_MS - 1000);
      expect(useUpdateStore.getState().dismissed).toBe(true);

      // Advance past 4 hours — should be un-dismissed
      vi.advanceTimersByTime(1000);
      expect(useUpdateStore.getState().dismissed).toBe(false);
    });

    it('resets timer on re-dismiss', () => {
      useUpdateStore.getState().dismiss();

      // Advance 2 hours
      vi.advanceTimersByTime(DISMISS_DURATION_MS / 2);
      expect(useUpdateStore.getState().dismissed).toBe(true);

      // Dismiss again — should restart the 4-hour timer
      useUpdateStore.getState().dismiss();

      // Advance another 2 hours (would have expired with original timer)
      vi.advanceTimersByTime(DISMISS_DURATION_MS / 2);
      expect(useUpdateStore.getState().dismissed).toBe(true);

      // Advance the remaining 2 hours to hit the new timer
      vi.advanceTimersByTime(DISMISS_DURATION_MS / 2);
      expect(useUpdateStore.getState().dismissed).toBe(false);
    });
  });

  describe('applyUpdate', () => {
    it('calls IPC applyUpdate', async () => {
      mockApplyUpdate.mockResolvedValue(undefined);

      await useUpdateStore.getState().applyUpdate();

      expect(mockApplyUpdate).toHaveBeenCalled();
    });
  });

  describe('openUpdateDownload', () => {
    it('calls openExternalUrl with artifact URL', () => {
      useUpdateStore.setState({
        status: {
          state: 'ready',
          availableVersion: '0.26.0',
          releaseNotes: null,
          releaseMessage: null,
          downloadProgress: 100,
          error: null,
          downloadPath: '/tmp/update.zip',
          artifactUrl: 'https://cdn.example.com/Clubhouse-0.26.0-Setup.exe',
          applyAttempted: false,
        },
      });

      useUpdateStore.getState().openUpdateDownload();

      expect(mockOpenExternalUrl).toHaveBeenCalledWith(
        'https://cdn.example.com/Clubhouse-0.26.0-Setup.exe',
      );
    });

    it('does nothing when artifactUrl is null', () => {
      useUpdateStore.setState({
        status: {
          state: 'ready',
          availableVersion: '0.26.0',
          releaseNotes: null,
          releaseMessage: null,
          downloadProgress: 100,
          error: null,
          downloadPath: '/tmp/update.zip',
          artifactUrl: null,
        },
      });

      useUpdateStore.getState().openUpdateDownload();

      expect(mockOpenExternalUrl).not.toHaveBeenCalled();
    });
  });

  describe('checkWhatsNew', () => {
    it('shows dialog when pending release notes exist for an upgrade', async () => {
      mockGetPendingReleaseNotes.mockResolvedValue({
        version: '0.27.0',
        releaseNotes: '## New Features\n\n- Cool stuff',
      });
      mockGetVersion.mockResolvedValue('0.27.0');
      useUpdateStore.setState({
        settings: {
          autoUpdate: true,
          lastCheck: null,
          dismissedVersion: null,
          lastSeenVersion: '0.26.0', // different from current = upgrade
        },
      });

      await useUpdateStore.getState().checkWhatsNew();

      const state = useUpdateStore.getState();
      expect(state.showWhatsNew).toBe(true);
      expect(state.whatsNew).toEqual({
        version: '0.27.0',
        releaseNotes: '## New Features\n\n- Cool stuff',
      });
    });

    it('does not show dialog when no pending notes', async () => {
      mockGetPendingReleaseNotes.mockResolvedValue(null);

      await useUpdateStore.getState().checkWhatsNew();

      expect(useUpdateStore.getState().showWhatsNew).toBe(false);
    });

    it('cleans up stale file when lastSeenVersion matches current (not an upgrade)', async () => {
      mockGetPendingReleaseNotes.mockResolvedValue({
        version: '0.27.0',
        releaseNotes: 'Some notes',
      });
      mockGetVersion.mockResolvedValue('0.27.0');
      useUpdateStore.setState({
        settings: {
          autoUpdate: true,
          lastCheck: null,
          dismissedVersion: null,
          lastSeenVersion: '0.27.0', // same as current = not an upgrade
        },
      });

      await useUpdateStore.getState().checkWhatsNew();

      expect(useUpdateStore.getState().showWhatsNew).toBe(false);
      expect(mockClearPendingReleaseNotes).toHaveBeenCalled();
    });
  });

  describe('dismissWhatsNew', () => {
    it('clears dialog state and saves lastSeenVersion', async () => {
      mockSaveUpdateSettings.mockResolvedValue(undefined);
      mockGetVersion.mockResolvedValue('0.27.0');
      useUpdateStore.setState({
        showWhatsNew: true,
        whatsNew: { version: '0.27.0', releaseNotes: 'Notes' },
        settings: {
          autoUpdate: true,
          lastCheck: null,
          dismissedVersion: null,
          lastSeenVersion: '0.26.0',
        },
      });

      await useUpdateStore.getState().dismissWhatsNew();

      const state = useUpdateStore.getState();
      expect(state.showWhatsNew).toBe(false);
      expect(state.whatsNew).toBeNull();
      expect(state.settings.lastSeenVersion).toBe('0.27.0');
      expect(mockClearPendingReleaseNotes).toHaveBeenCalled();
      // Only the last seen version: the rest of this window's copy is never written back (#4140).
      expect(mockSaveUpdateSettings).toHaveBeenCalledWith({ lastSeenVersion: '0.27.0' });
    });
  });

  describe('initUpdateListener', () => {
    it('subscribes to status change events', () => {
      const unsubscribe = vi.fn();
      mockOnUpdateStatusChanged.mockReturnValue(unsubscribe);

      const cleanup = initUpdateListener();

      expect(mockOnUpdateStatusChanged).toHaveBeenCalledWith(expect.any(Function));
      expect(typeof cleanup).toBe('function');
    });

    it('reloads the saved check time when a background check finishes', async () => {
      let callback: ((status: any) => void) | null = null;
      mockOnUpdateStatusChanged.mockImplementation((cb: any) => { callback = cb; return vi.fn(); });
      mockGetUpdateSettings.mockResolvedValue({
        autoUpdate: true, previewChannel: false, lastCheck: '2026-11-09T13:00:00Z', lastCheckError: null,
        dismissedVersion: null, lastSeenVersion: null,
      });
      initUpdateListener();

      callback!({ state: 'checking', error: null });
      expect(mockGetUpdateSettings).not.toHaveBeenCalled();

      callback!({ state: 'idle', error: null });
      await vi.waitFor(() => expect(useUpdateStore.getState().settings.lastCheck).toBe('2026-11-09T13:00:00Z'));
    });

    it('updates store when status event fires', () => {
      let callback: ((status: any) => void) | null = null;
      mockOnUpdateStatusChanged.mockImplementation((cb: any) => {
        callback = cb;
        return vi.fn();
      });

      initUpdateListener();

      // Simulate a status change event
      callback!({
        state: 'ready',
        availableVersion: '0.26.0',
        releaseNotes: 'Bug fixes',
        releaseMessage: 'Bug Fixes',
        downloadProgress: 100,
        error: null,
        downloadPath: '/tmp/update.zip',
        artifactUrl: 'https://cdn.example.com/update.zip',
        applyAttempted: false,
      });

      const state = useUpdateStore.getState();
      expect(state.status.state).toBe('ready');
      expect(state.status.availableVersion).toBe('0.26.0');
      expect(state.status.artifactUrl).toBe('https://cdn.example.com/update.zip');
    });

    it('un-dismisses when status becomes ready', () => {
      useUpdateStore.setState({ dismissed: true });

      let callback: ((status: any) => void) | null = null;
      mockOnUpdateStatusChanged.mockImplementation((cb: any) => {
        callback = cb;
        return vi.fn();
      });

      initUpdateListener();

      callback!({
        state: 'ready',
        availableVersion: '0.26.0',
        releaseNotes: null,
        releaseMessage: null,
        downloadProgress: 100,
        error: null,
        downloadPath: '/tmp/update.zip',
        artifactUrl: null,
      });

      expect(useUpdateStore.getState().dismissed).toBe(false);
    });

    it('returns cleanup function that is the IPC unsubscribe', () => {
      const unsubscribe = vi.fn();
      mockOnUpdateStatusChanged.mockReturnValue(unsubscribe);

      const cleanup = initUpdateListener();
      cleanup();

      // cleanup IS the unsubscribe function returned by onUpdateStatusChanged
      expect(unsubscribe).toHaveBeenCalledTimes(1);
    });
  });
});
