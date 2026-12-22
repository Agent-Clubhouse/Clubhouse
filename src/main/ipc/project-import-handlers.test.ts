import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() }, BrowserWindow: { getAllWindows: () => [], fromWebContents: vi.fn() } }));
vi.mock('../services/log-service', () => ({ appLog: vi.fn() }));
vi.mock('../services/project-store', () => ({ onProjectsChanged: vi.fn((): (() => void) => (): undefined => undefined) }));
vi.mock('../services/project-import/user-operations', () => ({
  listProjectImportsForUser: vi.fn(), cancelProjectImportForUser: vi.fn(),
  reviewProjectImportRetirementForUser: vi.fn(), retireProjectImportForUser: vi.fn(),
}));
vi.mock('../util/ipc-broadcast', () => ({ broadcastToAllWindows: vi.fn() }));

import { IPC } from '../../shared/ipc-channels';
import { markImportsChanged, resetImportsChangeSignalForTests } from '../services/project-import/change-signal';
import { onProjectsChanged } from '../services/project-store';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { registerProjectImportHandlers } from './project-import-handlers';

afterEach(() => { resetImportsChangeSignalForTests(); vi.useRealTimers(); });

describe('repository import change broadcast (#5470)', () => {
  it('tells windows when an import or the project list changes, a burst at a time', () => {
    vi.useFakeTimers();
    registerProjectImportHandlers();
    markImportsChanged(); markImportsChanged();
    vi.advanceTimersByTime(100);
    expect(vi.mocked(broadcastToAllWindows).mock.calls).toEqual([[IPC.PROJECT.IMPORTS_CHANGED]]);

    vi.mocked(onProjectsChanged).mock.calls[0][0]();
    vi.advanceTimersByTime(1_000);
    expect(broadcastToAllWindows).toHaveBeenCalledTimes(2);
  });
});
