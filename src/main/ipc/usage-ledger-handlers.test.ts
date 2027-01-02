import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { IPC } from '../../shared/ipc-channels';
import { HOST_SENDER_REFUSED_ERROR, setHostEntryUrl } from './host-sender';
import { registerUsageLedgerHandler } from './usage-ledger-handlers';

const ledger = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  appEvents: new Map<string, Array<() => void>>(),
  progressListeners: [] as Array<(progress: unknown) => void>,
  broadcast: vi.fn(),
  read: vi.fn(async () => ({})), clear: vi.fn(), retention: vi.fn(),
  export: vi.fn(), backfill: vi.fn(), cancelBackfill: vi.fn(() => true),
  withUsageLedger: vi.fn(<T>(operation: () => Promise<T>) => operation()),
  choose: vi.fn(),
  window: {},
}));
vi.mock('electron', async (original) => ({
  ...await original<typeof import('electron')>(),
  app: {
    ...(await original<typeof import('electron')>()).app,
    on: (event: string, listener: () => void) => {
      const list = ledger.appEvents.get(event) ?? [];
      list.push(listener);
      ledger.appEvents.set(event, list);
    },
  },
  ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => unknown) => ledger.handlers.set(channel, handler) },
  BrowserWindow: { fromWebContents: () => ledger.window },
  dialog: { showSaveDialog: ledger.choose },
}));
vi.mock('../services/usage-ledger-controls', () => ({
  readUsageDashboard: ledger.read,
  clearLocalUsageHistory: ledger.clear,
  updateUsageRetention: ledger.retention,
  exportUsageLedger: ledger.export,
  runManagedUsageBackfill: ledger.backfill,
  cancelUsageBackfill: ledger.cancelBackfill,
  onUsageBackfillProgress: (cb: (progress: unknown) => void) => {
    ledger.progressListeners.push(cb);
    return () => {};
  },
  withUsageLedger: <T>(operation: () => Promise<T>) => ledger.withUsageLedger(operation),
}));
vi.mock('../util/ipc-broadcast', () => ({ broadcastToAllWindows: ledger.broadcast }));
vi.mock('../services/log-service', () => ({ appLog: vi.fn() }));

const entry = 'file:///clubhouse-test/main-window.html';
beforeEach(() => {
  ledger.handlers.clear();
  ledger.withUsageLedger.mockImplementation(<T>(operation: () => Promise<T>) => operation());
  ledger.cancelBackfill.mockReturnValue(true);
  setHostEntryUrl(entry);
  registerUsageLedgerHandler();
});
afterEach(() => setHostEntryUrl(null));

const request = (command: unknown, trusted = true): unknown => {
  const mainFrame = { url: entry };
  const sender = { isDestroyed: () => false, getType: () => 'window', mainFrame };
  return ledger.handlers.get(IPC.APP.USAGE_LEDGER)!({ sender, senderFrame: trusted ? mainFrame : { url: entry } }, command);
};

it('routes closed reads and confirmed local maintenance commands', async () => {
  await request({ operation: 'read', query: { timeframe: '90d', projectId: 'project-1' } });
  expect(ledger.read).toHaveBeenCalledWith({ timeframe: '90d', projectId: 'project-1' });
  await request({ operation: 'retention', retentionDays: 365 });
  expect(ledger.retention).toHaveBeenCalledWith(365);
  await request({ operation: 'clear', confirm: 'clear_usage_history' });
  expect(ledger.clear).toHaveBeenCalledTimes(1);
  const backfill = { finishedAt: '2026-12-31T12:00:00.000Z', providers: [] };
  ledger.backfill.mockResolvedValue(backfill);
  await expect(request({ operation: 'backfill' })).resolves.toEqual({ saved: true, backfill });
});

it('cancels an active backfill immediately without queueing behind withUsageLedger and aborts on will-quit without persisting cancelled state', async () => {
  let releaseBackfill!: (value: unknown) => void;
  ledger.backfill.mockImplementationOnce(() => new Promise((resolve) => { releaseBackfill = resolve; }));
  const inFlight = request({ operation: 'backfill' }) as Promise<unknown>;

  // cancel_backfill resolves immediately while backfill is in flight and never waits on withUsageLedger.
  await expect(request({ operation: 'cancel_backfill' })).resolves.toEqual({ saved: true });
  expect(ledger.cancelBackfill).toHaveBeenCalledTimes(1);
  expect(ledger.cancelBackfill).toHaveBeenCalledWith();
  expect(ledger.withUsageLedger).not.toHaveBeenCalled();

  const state = { finishedAt: '2026-12-31T12:00:00.000Z', providers: [] };
  releaseBackfill(state);
  await expect(inFlight).resolves.toEqual({ saved: true, backfill: state });

  // before-quit (which can be cancelled by shutdown-guard) must NOT abort backfill; will-quit does without persisting cancelled state.
  expect(ledger.appEvents.get('before-quit')).toBeUndefined();
  ledger.cancelBackfill.mockClear();
  for (const listener of ledger.appEvents.get('will-quit') ?? []) listener();
  expect(ledger.cancelBackfill).toHaveBeenCalledWith({ persistCancelled: false });

  // Backfill progress forwards to all app windows on IPC.APP.USAGE_BACKFILL_PROGRESS.
  ledger.broadcast.mockClear();
  const sample = { running: true, phase: 'scanning', provider: 'claude-code', filesScanned: 3, bytesScanned: 1024, turnsImported: 5, skipped: 0 };
  for (const listener of ledger.progressListeners) listener(sample);
  expect(ledger.broadcast).toHaveBeenCalledWith(IPC.APP.USAGE_BACKFILL_PROGRESS, sample);
});

it('refuses foreign senders and unconfirmed or unsafe arguments before dispatch', () => {
  expect(() => request({ operation: 'read', query: {} }, false)).toThrow(HOST_SENDER_REFUSED_ERROR);
  for (const invalid of [
    { operation: 'clear' }, { operation: 'retention', retentionDays: 7 },
    { operation: 'read', query: { projectId: '/private/folder' } },
    { operation: 'export', format: 'csv', query: {}, file: 'arbitrary.csv' },
    { operation: 'cancel_backfill', extra: true },
  ]) expect(() => request(invalid)).toThrow('Invalid usage ledger request.');
  expect(ledger.clear).not.toHaveBeenCalled();
  expect(ledger.retention).not.toHaveBeenCalled();
  expect(ledger.read).not.toHaveBeenCalled();
  expect(ledger.choose).not.toHaveBeenCalled();
  expect(ledger.cancelBackfill).not.toHaveBeenCalled();
});

it('exports only to the location selected in the native dialog', async () => {
  const query = { timeframe: 'today' };
  ledger.choose.mockResolvedValueOnce({ canceled: true }).mockResolvedValueOnce({ canceled: false, filePath: '/chosen/usage.csv' });
  await expect(request({ operation: 'export', format: 'csv', query })).resolves.toEqual({ saved: false });
  expect(ledger.export).not.toHaveBeenCalled();
  await expect(request({ operation: 'export', format: 'csv', query })).resolves.toEqual({ saved: true });
  expect(ledger.export).toHaveBeenCalledWith('/chosen/usage.csv', 'csv', query);
});
