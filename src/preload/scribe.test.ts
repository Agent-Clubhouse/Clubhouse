import { beforeEach, describe, expect, it, vi } from 'vitest';

const { invoke, on, removeListener } = vi.hoisted(() => ({
  invoke: vi.fn(),
  on: vi.fn(),
  removeListener: vi.fn(),
}));

vi.mock('electron', () => ({
  ipcRenderer: { invoke, on, removeListener },
}));

import { IPC } from '../shared/ipc-channels';
import { scribe } from './scribe';

describe('preload scribe bridge (#4756)', () => {
  beforeEach(() => {
    invoke.mockReset();
    on.mockReset();
    removeListener.mockReset();
    invoke.mockResolvedValue({});
  });

  it('invokes the typed IPC channel for every scribe operation', async () => {
    await scribe.scribe.getOverview();
    expect(invoke).toHaveBeenLastCalledWith(IPC.SCRIBE.GET_OVERVIEW);

    await scribe.scribe.updateSettings({ enabled: false, rawMaxBytes: 100 * 1024 * 1024 });
    expect(invoke).toHaveBeenLastCalledWith(IPC.SCRIBE.UPDATE_SETTINGS, { enabled: false, rawMaxBytes: 100 * 1024 * 1024 });

    await scribe.scribe.pruneStorage({ tier: 'both' });
    expect(invoke).toHaveBeenLastCalledWith(IPC.SCRIBE.PRUNE_STORAGE, { tier: 'both' });

    await scribe.scribe.clearStorage({ raw: true, episodes: false, confirmDeleteOpenFindings: false });
    expect(invoke).toHaveBeenLastCalledWith(IPC.SCRIBE.CLEAR_STORAGE, {
      raw: true,
      episodes: false,
      confirmDeleteOpenFindings: false,
    });

    const startInput = {
      title: 'Night watch',
      brief: 'Watch agents for stalls',
      targets: [{ kind: 'all_readable' as const }],
      expiresAt: '2026-12-06T08:00:00.000Z',
    };
    await scribe.scribe.start(startInput);
    expect(invoke).toHaveBeenLastCalledWith(IPC.SCRIBE.START, startInput);

    await scribe.scribe.update('s1', { brief: 'Updated brief' });
    expect(invoke).toHaveBeenLastCalledWith(IPC.SCRIBE.UPDATE, 's1', { brief: 'Updated brief' });

    await scribe.scribe.extend('s1', { addMinutes: 120 });
    expect(invoke).toHaveBeenLastCalledWith(IPC.SCRIBE.EXTEND, 's1', { addMinutes: 120 });

    await scribe.scribe.stop('s1');
    expect(invoke).toHaveBeenLastCalledWith(IPC.SCRIBE.STOP, 's1');

    await scribe.scribe.updateFinding('f1', { status: 'closed' });
    expect(invoke).toHaveBeenLastCalledWith(IPC.SCRIBE.UPDATE_FINDING, 'f1', { status: 'closed' });

    await scribe.scribe.createBrief({ title: 'T', brief: 'B' });
    expect(invoke).toHaveBeenLastCalledWith(IPC.SCRIBE.CREATE_BRIEF, { title: 'T', brief: 'B' });

    await scribe.scribe.updateBrief('b1', { title: 'T2' });
    expect(invoke).toHaveBeenLastCalledWith(IPC.SCRIBE.UPDATE_BRIEF, 'b1', { title: 'T2' });

    await scribe.scribe.duplicateBrief('b1', 'Copy');
    expect(invoke).toHaveBeenLastCalledWith(IPC.SCRIBE.DUPLICATE_BRIEF, 'b1', 'Copy');

    await scribe.scribe.deleteBrief('b1');
    expect(invoke).toHaveBeenLastCalledWith(IPC.SCRIBE.DELETE_BRIEF, 'b1');

    await scribe.scribe.resetBriefs();
    expect(invoke).toHaveBeenLastCalledWith(IPC.SCRIBE.RESET_BRIEFS);
  });

  it('subscribes and unsubscribes onChanged listeners', () => {
    const cb = vi.fn();
    const unsub = scribe.scribe.onChanged(cb);
    expect(on).toHaveBeenCalledWith(IPC.SCRIBE.CHANGED, expect.any(Function));
    const listener = on.mock.calls[0][1] as () => void;
    listener();
    expect(cb).toHaveBeenCalledTimes(1);
    unsub();
    expect(removeListener).toHaveBeenCalledWith(IPC.SCRIBE.CHANGED, listener);
  });
});
