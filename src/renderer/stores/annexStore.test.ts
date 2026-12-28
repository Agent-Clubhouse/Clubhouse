import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { AnnexSettings, AnnexStatus } from '../../shared/types';
import { useToastStore } from './toastStore';

// ---------- IPC mock ----------
const mockAnnex = {
  getSettings: vi.fn<() => Promise<AnnexSettings>>(),
  saveSettings: vi.fn().mockResolvedValue(undefined),
  getStatus: vi.fn<() => Promise<AnnexStatus>>(),
  regeneratePin: vi.fn<() => Promise<AnnexStatus>>(),
  onStatusChanged: vi.fn<(cb: (status: AnnexStatus) => void) => () => void>(),
};

Object.defineProperty(globalThis, 'window', {
  value: { clubhouse: { annex: mockAnnex, annexClient: {} } },
  writable: true,
});

import { useAnnexStore, initAnnexListener } from './annexStore';

// ---------- helpers ----------
function getState() {
  return useAnnexStore.getState();
}

const DEFAULT_SETTINGS: AnnexSettings = { enableServer: false, enableClient: false, loopbackOnly: false, deviceName: '', alias: '', icon: 'computer', color: 'indigo', autoReconnect: true };
const DEFAULT_STATUS: AnnexStatus = { advertising: false, port: 0, pin: '', connectedCount: 0, fingerprint: '', alias: '', icon: 'computer', color: 'indigo' };

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((onSuccess, onError) => {
    resolve = onSuccess;
    reject = onError;
  });
  return { promise, resolve, reject };
}

// ---------- tests ----------
describe('annexStore', () => {
  beforeEach(async () => {
    mockAnnex.getSettings.mockResolvedValueOnce(DEFAULT_SETTINGS);
    mockAnnex.getStatus.mockResolvedValueOnce(DEFAULT_STATUS);
    await getState().loadSettings();
    vi.clearAllMocks();
    useToastStore.setState({ toasts: [] });
    useAnnexStore.setState({
      settings: { ...DEFAULT_SETTINGS },
      status: { ...DEFAULT_STATUS },
    });
  });

  // ---- defaults ----
  describe('initialization', () => {
    it('has correct default settings', () => {
      expect(getState().settings).toEqual(DEFAULT_SETTINGS);
    });

    it('has correct default status', () => {
      expect(getState().status).toEqual(DEFAULT_STATUS);
    });
  });

  // ---- loadSettings ----
  describe('loadSettings', () => {
    it('loads both settings and status from IPC', async () => {
      const settings: AnnexSettings = { enableServer: true, enableClient: false, deviceName: 'laptop' };
      const status: AnnexStatus = { advertising: true, port: 8080, pin: '1234', connectedCount: 2 };
      mockAnnex.getSettings.mockResolvedValueOnce(settings);
      mockAnnex.getStatus.mockResolvedValueOnce(status);

      await getState().loadSettings();

      expect(getState().settings).toEqual(settings);
      expect(getState().status).toEqual(status);
    });

    it('uses defaults when IPC returns null', async () => {
      mockAnnex.getSettings.mockResolvedValueOnce(null as unknown as AnnexSettings);
      mockAnnex.getStatus.mockResolvedValueOnce(null as unknown as AnnexStatus);

      await getState().loadSettings();

      expect(getState().settings).toEqual(DEFAULT_SETTINGS);
      expect(getState().status).toEqual(DEFAULT_STATUS);
    });

    it('keeps defaults on error', async () => {
      mockAnnex.getSettings.mockRejectedValueOnce(new Error('ipc failed'));

      await getState().loadSettings();

      expect(getState().settings).toEqual(DEFAULT_SETTINGS);
      expect(getState().status).toEqual(DEFAULT_STATUS);
    });
  });

  // ---- saveSettings ----
  describe('saveSettings', () => {
    it('optimistically updates settings in state', async () => {
      const settings: AnnexSettings = { enableServer: true, enableClient: false, deviceName: 'tablet' };

      await getState().saveSettings(settings);

      expect(getState().settings).toEqual(settings);
      expect(mockAnnex.saveSettings).toHaveBeenCalledWith(settings);
    });

    it('rolls back to saved settings without rejecting to the caller', async () => {
      mockAnnex.saveSettings.mockRejectedValueOnce(new Error('disk full'));
      const attempted = { ...DEFAULT_SETTINGS, enableServer: true };

      const pending = getState().saveSettings(attempted);
      expect(getState().settings).toEqual(attempted);
      await expect(pending).resolves.toBeUndefined();

      expect(getState().settings).toEqual(DEFAULT_SETTINGS);
      expect(useToastStore.getState().toasts).toEqual([
        expect.objectContaining({ message: 'Couldn’t save Annex settings. Try again.', type: 'error' }),
      ]);
    });

    it.each([true, false])('restores the last successful settings after overlapping saves (first save succeeds: %s)', async (firstSucceeds) => {
      const first = deferred();
      const firstSettings = { ...DEFAULT_SETTINGS, alias: 'First' };
      const latestSettings = { ...firstSettings, enableServer: true };
      mockAnnex.saveSettings.mockReturnValueOnce(first.promise).mockRejectedValueOnce(new Error('disk full'));

      const pendingFirst = getState().saveSettings(firstSettings);
      const pendingLatest = getState().saveSettings(latestSettings);
      expect(getState().settings).toEqual(latestSettings);
      if (firstSucceeds) first.resolve();
      else first.reject(new Error('disk full'));
      await Promise.all([pendingFirst, pendingLatest]);

      expect(getState().settings).toEqual(firstSucceeds ? firstSettings : DEFAULT_SETTINGS);
    });

    it('reads back persisted settings when a save fails during the initial load', async () => {
      const initial = deferred<AnnexSettings>();
      const saved = { ...DEFAULT_SETTINGS, alias: 'Saved computer', enableServer: true };
      mockAnnex.getSettings.mockReturnValueOnce(initial.promise).mockResolvedValueOnce(saved);
      mockAnnex.getStatus.mockResolvedValueOnce(DEFAULT_STATUS);
      mockAnnex.saveSettings.mockRejectedValueOnce(new Error('disk full'));

      const loading = getState().loadSettings();
      await getState().saveSettings({ ...DEFAULT_SETTINGS, enableClient: true });
      expect.soft(getState().settings).toEqual(saved);

      initial.resolve({ ...DEFAULT_SETTINGS, alias: 'Stale read' });
      await loading;
      expect(getState().settings).toEqual(saved);
    });

    it('ignores a failed save’s readback after a newer save succeeds', async () => {
      const readback = deferred<AnnexSettings>();
      mockAnnex.getSettings.mockReturnValueOnce(readback.promise);
      mockAnnex.saveSettings.mockRejectedValueOnce(new Error('disk full'));

      const failing = getState().saveSettings({ ...DEFAULT_SETTINGS, alias: 'Rejected' });
      try {
        await vi.waitFor(() => expect(mockAnnex.getSettings).toHaveBeenCalled(), { timeout: 250 });
        const newer = { ...DEFAULT_SETTINGS, alias: 'Newer' };
        await getState().saveSettings(newer);
        readback.resolve(DEFAULT_SETTINGS);
        await failing;
        expect(getState().settings).toEqual(newer);
      } finally {
        readback.resolve(DEFAULT_SETTINGS);
        await failing;
      }
    });

    it('keeps the newer successful save when an older save fails late', async () => {
      const first = deferred();
      mockAnnex.saveSettings.mockReturnValueOnce(first.promise);
      const pendingFirst = getState().saveSettings({ ...DEFAULT_SETTINGS, alias: 'First' });
      const latestSettings = { ...DEFAULT_SETTINGS, alias: 'Latest' };

      await getState().saveSettings(latestSettings);
      first.reject(new Error('disk full'));
      await pendingFirst;

      expect(getState().settings).toEqual(latestSettings);
    });
  });

  // ---- loadStatus ----
  describe('loadStatus', () => {
    it('loads status from IPC', async () => {
      const status: AnnexStatus = { advertising: true, port: 9090, pin: 'abcd', connectedCount: 1 };
      mockAnnex.getStatus.mockResolvedValueOnce(status);

      await getState().loadStatus();

      expect(getState().status).toEqual(status);
    });

    it('uses defaults when IPC returns null', async () => {
      mockAnnex.getStatus.mockResolvedValueOnce(null as unknown as AnnexStatus);

      await getState().loadStatus();

      expect(getState().status).toEqual(DEFAULT_STATUS);
    });

    it('keeps defaults on error', async () => {
      mockAnnex.getStatus.mockRejectedValueOnce(new Error('ipc failed'));

      await getState().loadStatus();

      expect(getState().status).toEqual(DEFAULT_STATUS);
    });
  });

  // ---- regeneratePin ----
  describe('regeneratePin', () => {
    it('updates status from IPC response', async () => {
      const newStatus: AnnexStatus = { advertising: true, port: 8080, pin: 'new-pin', connectedCount: 0 };
      mockAnnex.regeneratePin.mockResolvedValueOnce(newStatus);

      await getState().regeneratePin();

      expect(getState().status).toEqual(newStatus);
    });

    it('uses defaults when IPC returns null', async () => {
      mockAnnex.regeneratePin.mockResolvedValueOnce(null as unknown as AnnexStatus);

      await getState().regeneratePin();

      expect(getState().status).toEqual(DEFAULT_STATUS);
    });

    it('keeps current state on error', async () => {
      const currentStatus: AnnexStatus = { advertising: true, port: 5000, pin: 'keep', connectedCount: 3 };
      useAnnexStore.setState({ status: currentStatus });
      mockAnnex.regeneratePin.mockRejectedValueOnce(new Error('failed'));

      await getState().regeneratePin();

      // Error is caught, state remains unchanged
      expect(getState().status).toEqual(currentStatus);
    });
  });

  // ---- initAnnexListener ----
  describe('initAnnexListener', () => {
    it('registers a status change callback', () => {
      const unsub = vi.fn();
      mockAnnex.onStatusChanged.mockReturnValueOnce(unsub);

      const cleanup = initAnnexListener();

      expect(mockAnnex.onStatusChanged).toHaveBeenCalledTimes(1);
      expect(cleanup).toBe(unsub);
    });

    it('updates store state when status changes arrive', () => {
      let callback: ((status: AnnexStatus) => void) | undefined;
      mockAnnex.onStatusChanged.mockImplementationOnce((cb) => {
        callback = cb;
        return () => {};
      });

      initAnnexListener();

      const pushed: AnnexStatus = { advertising: true, port: 7070, pin: 'pushed', connectedCount: 5 };
      callback!(pushed);

      expect(getState().status).toEqual(pushed);
    });
  });

  // ---- reset ----
  describe('purgeServerConfig', () => {
    const purge = vi.fn<() => Promise<void>>();
    beforeEach(() => {
      Object.assign(mockAnnex, { purgeServerConfig: purge });
    });

    it('rejects and keeps what is shown when the reset fails', async () => {
      const saved = { ...DEFAULT_SETTINGS, enableServer: true };
      await getState().saveSettings(saved);
      mockAnnex.getSettings.mockResolvedValueOnce(saved);
      purge.mockRejectedValueOnce(new Error('no copy'));
      await expect(getState().purgeServerConfig()).rejects.toThrow('no copy');
      expect(getState().settings).toEqual(saved);
    });

    it.each([true, false])('clears a rejected optimistic save when the newer reset also fails (readback succeeds: %s)', async (readbackSucceeds) => {
      const failingSave = deferred();
      const failingReset = deferred();
      mockAnnex.saveSettings.mockReturnValueOnce(failingSave.promise);
      purge.mockReturnValueOnce(failingReset.promise);
      const saved = { ...DEFAULT_SETTINGS, alias: 'Persisted in main' };
      if (readbackSucceeds) mockAnnex.getSettings.mockResolvedValueOnce(saved);
      else mockAnnex.getSettings.mockRejectedValueOnce(new Error('read failed'));

      const saving = getState().saveSettings({ ...DEFAULT_SETTINGS, enableServer: true });
      expect(getState().settings.enableServer).toBe(true);
      const resetting = getState().purgeServerConfig();
      const resetError = new Error('no copy');
      const rejected = expect(resetting).rejects.toBe(resetError);
      await vi.waitFor(() => expect(purge).toHaveBeenCalledOnce());

      failingSave.reject(new Error('disk full'));
      await saving;
      failingReset.reject(resetError);
      await rejected;

      expect(getState().settings).toEqual(readbackSucceeds ? saved : DEFAULT_SETTINGS);
      expect(mockAnnex.getSettings).toHaveBeenCalledOnce();
    });

    it('resolves once the reset finished, even if reading the settings back fails', async () => {
      purge.mockResolvedValueOnce(undefined);
      mockAnnex.getSettings.mockRejectedValueOnce(new Error('fail'));
      await expect(getState().purgeServerConfig()).resolves.toBeUndefined();
    });

    it('keeps a newer successful save when the post-reset readback arrives late', async () => {
      const readback = deferred<AnnexSettings>();
      purge.mockResolvedValueOnce(undefined);
      mockAnnex.getSettings.mockReturnValueOnce(readback.promise);
      const resetting = getState().purgeServerConfig();
      await vi.waitFor(() => expect(mockAnnex.getSettings).toHaveBeenCalledOnce());

      const newer = { ...DEFAULT_SETTINGS, alias: 'Newer', enableClient: true };
      await getState().saveSettings(newer);
      readback.resolve(DEFAULT_SETTINGS);
      await resetting;

      expect(getState().settings).toEqual(newer);
    });

    it('uses the reset baseline when a later save and both readbacks fail', async () => {
      const before = { ...DEFAULT_SETTINGS, enableServer: true, color: 'red', alias: 'Saved name' };
      await getState().saveSettings(before);
      purge.mockResolvedValueOnce(undefined);
      mockAnnex.getSettings.mockRejectedValue(new Error('read failed'));
      await getState().purgeServerConfig();

      mockAnnex.saveSettings.mockRejectedValueOnce(new Error('disk full'));
      await getState().saveSettings({ ...before, enableClient: true });

      expect(getState().settings).toEqual({ ...DEFAULT_SETTINGS, alias: 'Saved name' });
    });
  });
});
