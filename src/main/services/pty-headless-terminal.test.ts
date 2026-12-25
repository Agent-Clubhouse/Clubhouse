import { describe, it, expect, beforeEach, vi } from 'vitest';

const mockSerialize = vi.fn().mockReturnValue('');
const mockTerminalDispose = vi.fn();
const mockSerializerDispose = vi.fn();
const mockWrite = vi.fn();
const mockResize = vi.fn();
const mockLoadAddon = vi.fn();
const mockTerminalCtor = vi.fn();
const mockDetectWindowsPty = vi.fn();

vi.mock('@xterm/headless', () => {
  return {
    Terminal: class MockTerminal {
      constructor(opts: unknown) { mockTerminalCtor(opts); }
      write = mockWrite;
      resize = mockResize;
      loadAddon = mockLoadAddon;
      dispose = mockTerminalDispose;
    },
  };
});

vi.mock('@xterm/addon-serialize', () => {
  return {
    SerializeAddon: class MockSerializeAddon {
      serialize = mockSerialize;
      dispose = mockSerializerDispose;
    },
  };
});

vi.mock('../util/windows-pty', () => ({
  detectWindowsPty: () => mockDetectWindowsPty(),
}));

import {
  ensure,
  feedData,
  feedSnapshot,
  getSize,
  resize,
  reset,
  snapshot,
  dispose,
  disposeAll,
  preloadHeadlessXterm,
  _resetXtermLoaderForTesting,
} from './pty-headless-terminal';

describe('pty-headless-terminal', () => {
  beforeEach(async () => {
    mockSerialize.mockClear().mockReturnValue('');
    mockTerminalDispose.mockClear();
    mockSerializerDispose.mockClear();
    mockWrite.mockClear();
    mockResize.mockClear();
    mockLoadAddon.mockClear();
    mockTerminalCtor.mockClear();
    mockDetectWindowsPty.mockReset();
    // Clean up any sessions from previous tests and ensure the chunk is preloaded
    disposeAll();
    await preloadHeadlessXterm();
  });

  describe('feedData', () => {
    it('creates a headless terminal on first data feed', () => {
      feedData('agent-1', 'hello');
      expect(mockLoadAddon).toHaveBeenCalled();
      expect(mockWrite).toHaveBeenCalledWith('hello');
    });

    it('tells the mirror the Windows pty backend so it resizes like the live xterm', () => {
      ensure('agent-1', { windowsPty: { backend: 'conpty', buildNumber: 22631 } });
      feedData('agent-1', 'hello');
      expect(mockTerminalCtor.mock.calls[0][0]).toMatchObject({ windowsPty: { backend: 'conpty', buildNumber: 22631 } });
    });

    it("does not give a mirror this machine's backend unless asked (remote caches, #2352)", () => {
      mockDetectWindowsPty.mockReturnValue({ backend: 'conpty', buildNumber: 22631 });
      feedData('agent-1', 'hello');
      expect(mockTerminalCtor.mock.calls[0][0]).not.toHaveProperty('windowsPty');
    });

    it('reuses existing terminal on subsequent feeds', () => {
      feedData('agent-1', 'a');
      feedData('agent-1', 'b');
      // loadAddon called only once (on creation)
      expect(mockLoadAddon).toHaveBeenCalledTimes(1);
      expect(mockWrite).toHaveBeenCalledTimes(2);
    });
  });

  describe('resize', () => {
    it('resizes existing terminal once what was written before it is parsed (#2381)', () => {
      feedData('agent-r', 'data');
      resize('agent-r', 100, 50);
      expect(mockResize).not.toHaveBeenCalled();
      const [data, parsed] = mockWrite.mock.calls.at(-1)!;
      expect(data).toBe('');
      parsed();
      expect(mockResize).toHaveBeenCalledWith(100, 50);
    });

    it('does nothing for unknown agent', () => {
      resize('unknown', 100, 50);
      expect(mockResize).not.toHaveBeenCalled();
    });
  });

  describe('dispose', () => {
    it('disposes terminal and serializer and removes session', () => {
      feedData('agent-d', 'data');
      dispose('agent-d');
      expect(mockTerminalDispose).toHaveBeenCalled();
      expect(mockSerializerDispose).toHaveBeenCalled();
      expect(getSize('agent-d')).toBeUndefined();
    });

    it('does nothing for unknown agent', () => {
      dispose('unknown');
      expect(mockTerminalDispose).not.toHaveBeenCalled();
    });
  });

  describe('lazy xterm loading', () => {
    it('queues writes, resizes, and snapshots in FIFO order while the xterm chunk loads', async () => {
      _resetXtermLoaderForTesting();
      mockWrite.mockImplementation((_data: string, cb?: () => void) => { cb?.(); });
      mockSerialize.mockReturnValue('rendered-screen');

      ensure('agent-lazy', { cols: 90, rows: 25, windowsPty: { backend: 'conpty', buildNumber: 22631 } });
      expect(getSize('agent-lazy')).toEqual({ cols: 90, rows: 25 });
      feedData('agent-lazy', 'chunk-1', 1);
      resize('agent-lazy', 110, 40);
      expect(getSize('agent-lazy')).toEqual({ cols: 110, rows: 40 });
      const snapPromise = snapshot('agent-lazy');
      feedData('agent-lazy', 'chunk-2', 2);

      // Nothing constructed yet before the dynamic import resolves
      expect(mockTerminalCtor).not.toHaveBeenCalled();

      const snap = await snapPromise;
      expect(snap).toEqual({ data: 'rendered-screen', seq: 1 });
      expect(mockTerminalCtor).toHaveBeenCalledWith(expect.objectContaining({
        cols: 90,
        rows: 25,
        windowsPty: { backend: 'conpty', buildNumber: 22631 },
      }));
      expect(mockWrite.mock.calls.map((c) => c[0])).toEqual(['chunk-1', '', '', 'chunk-2']);
      expect(mockResize).toHaveBeenCalledWith(110, 40);
    });

    it('drops a session disposed before the xterm chunk finishes loading and resolves pending snapshots to null', async () => {
      _resetXtermLoaderForTesting();
      ensure('agent-gone', { cols: 80, rows: 24 });
      feedData('agent-gone', 'hello', 1);
      const snapPromise = snapshot('agent-gone');
      dispose('agent-gone');

      await expect(snapPromise).resolves.toBeNull();
      await preloadHeadlessXterm();
      expect(mockTerminalCtor).not.toHaveBeenCalled();
    });

    it('preserves size and windowsPty across reset() before the xterm chunk loads', async () => {
      _resetXtermLoaderForTesting();
      mockWrite.mockImplementation((_data: string, cb?: () => void) => { cb?.(); });
      mockSerialize.mockReturnValue('fresh');

      ensure('agent-reset', { cols: 100, rows: 30, windowsPty: { backend: 'conpty', buildNumber: 22631 } });
      const snapPromise = snapshot('agent-reset');
      reset('agent-reset');
      feedData('agent-reset', 'after-reset', 5);

      const snap = await snapPromise;
      expect(snap).toEqual({ data: 'fresh', seq: 5 });
      expect(mockTerminalCtor).toHaveBeenCalledTimes(1);
      expect(mockTerminalCtor).toHaveBeenCalledWith(expect.objectContaining({
        cols: 100,
        rows: 30,
        windowsPty: { backend: 'conpty', buildNumber: 22631 },
      }));
    });

    it('settles pending snapshots to null and cleans up if terminal attachment throws', async () => {
      _resetXtermLoaderForTesting();
      mockTerminalDispose.mockClear();
      mockSerializerDispose.mockClear();
      mockLoadAddon.mockImplementationOnce(() => { throw new Error('addon boom'); });

      ensure('agent-fail', { cols: 80, rows: 24 });
      const snapPromise = snapshot('agent-fail');

      await expect(snapPromise).resolves.toBeNull();
      expect(getSize('agent-fail')).toBeUndefined();
      expect(mockTerminalDispose).toHaveBeenCalledTimes(1);
      expect(mockSerializerDispose).toHaveBeenCalledTimes(1);

      // Subsequent session succeeds once the chunk is cached.
      mockWrite.mockImplementation((_data: string, cb?: () => void) => { cb?.(); });
      mockSerialize.mockReturnValue('recovered');
      feedData('agent-ok', 'hello', 1);
      await expect(snapshot('agent-ok')).resolves.toEqual({ data: 'recovered', seq: 1 });
    });

    it('queues feedSnapshot segments and suppresses onScreen if disposed before load completes', async () => {
      _resetXtermLoaderForTesting();
      const onScreen = vi.fn();

      feedSnapshot(
        'agent-snap-drop',
        { seq: 9, data: 'hello', segments: [{ cols: 95, rows: 28, data: 'hello' }] },
        { cols: 95, rows: 28, onScreen },
      );
      expect(getSize('agent-snap-drop')).toEqual({ cols: 95, rows: 28 });
      dispose('agent-snap-drop');

      await preloadHeadlessXterm();
      expect(onScreen).not.toHaveBeenCalled();
      expect(mockTerminalCtor).not.toHaveBeenCalled();
    });
  });
});
