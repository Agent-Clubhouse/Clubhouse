import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  openPath: vi.fn(),
  overview: vi.fn(),
  stop: vi.fn(),
  switchScribes: vi.fn(),
  existingNotes: vi.fn(),
}));
vi.mock('electron', () => ({
  BrowserWindow: { fromWebContents: vi.fn(() => ({ isDestroyed: () => false })) },
  ipcMain: { handle: vi.fn() },
  shell: { openPath: mocks.openPath },
}));
vi.mock('../services/scribe/scribe-notes', () => ({ existingScribeNotes: mocks.existingNotes }));
vi.mock('../services/scribe/scribe-service', () => ({ scribeOverview: mocks.overview, stopScribe: mocks.stop, switchScribes: mocks.switchScribes }));

import { ipcMain } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { installTestHostEntryUrl, wrapTestHostHandler } from './__test-utils__/mock-host-event';
import { registerScribeHandlers } from './scribe-handlers';

type HandlerFn = Parameters<typeof ipcMain.handle>[1];
const handlers = new Map<string, HandlerFn>();
// Async, so an argument refused at once and a call that fails later look the same.
const call = async (channel: string, ...args: unknown[]) => (handlers.get(channel) as (...all: unknown[]) => unknown)({}, ...args);

beforeEach(() => {
  vi.clearAllMocks();
  installTestHostEntryUrl();
  handlers.clear();
  vi.mocked(ipcMain.handle).mockImplementation((channel, handler) => { handlers.set(channel, wrapTestHostHandler(handler)); });
  mocks.openPath.mockResolvedValue('');
  mocks.stop.mockResolvedValue({ removed: true });
  registerScribeHandlers();
});

describe('Scribe settings', () => {
  it('shows the running Scribes, turns them on or off and stops one', async () => {
    mocks.overview.mockResolvedValue({ enabled: true, scribes: [] });
    expect(await call(IPC.SCRIBE.GET_OVERVIEW)).toEqual({ enabled: true, scribes: [] });
    await call(IPC.SCRIBE.SET_ENABLED, false);
    expect(mocks.switchScribes).toHaveBeenCalledWith(false);
    expect(await call(IPC.SCRIBE.STOP, 's1')).toBeUndefined();
    expect(mocks.stop).toHaveBeenCalledWith('s1');
  });

  it('refuses arguments of the wrong kind', async () => {
    await expect(call(IPC.SCRIBE.SET_ENABLED, 'yes')).rejects.toThrow();
    await expect(call(IPC.SCRIBE.STOP, '')).rejects.toThrow();
    await expect(call(IPC.SCRIBE.OPEN_NOTES, { path: '/etc/passwd' })).rejects.toThrow();
    for (const fn of [mocks.switchScribes, mocks.stop, mocks.existingNotes]) expect(fn).not.toHaveBeenCalled();
  });

  it('opens the file main finds for a Scribe, and says when it can\'t', async () => {
    mocks.existingNotes.mockResolvedValue('/base/scribe/s1.md');
    await call(IPC.SCRIBE.OPEN_NOTES, 's1');
    expect(mocks.existingNotes).toHaveBeenCalledWith('s1');
    expect(mocks.openPath).toHaveBeenCalledWith('/base/scribe/s1.md');
    mocks.openPath.mockResolvedValue('No app can open it');
    await expect(call(IPC.SCRIBE.OPEN_NOTES, 's1')).rejects.toThrow('No app can open it');
    mocks.openPath.mockClear();
    mocks.existingNotes.mockResolvedValue(null);
    await expect(call(IPC.SCRIBE.OPEN_NOTES, 's1')).rejects.toThrow('no notes yet');
    expect(mocks.openPath).not.toHaveBeenCalled();
  });
});
