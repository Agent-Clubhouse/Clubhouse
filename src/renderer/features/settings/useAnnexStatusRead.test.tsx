import { act, renderHook, waitFor } from '@testing-library/react';
import { useAnnexStatusRead } from './useAnnexStatusRead';
import { deferred, serveStatus, statusFixture } from './annexStatusFixtures.test-helper';

describe('read-only Annex status lifetimes', () => {
  it('ignores retired A replies after A → B → A, including their late failure/finally', async () => {
    const first = deferred<unknown>(), middle = deferred<unknown>(), current = deferred<unknown>();
    const port = serveStatus({ local: vi.fn(), peer: vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(middle.promise).mockReturnValueOnce(current.promise) });
    const view = renderHook(({ peer }) => useAnnexStatusRead(false, 'unchanged', peer), { initialProps: { peer: 'A' } });
    await waitFor(() => expect(port.peer).toHaveBeenCalledTimes(1));
    view.rerender({ peer: 'B' });
    await waitFor(() => expect(port.peer).toHaveBeenCalledTimes(2));
    view.rerender({ peer: 'A' });
    await waitFor(() => expect(port.peer).toHaveBeenCalledTimes(3));
    await act(async () => { first.resolve(statusFixture('Retired A')); middle.reject(new Error('private failure')); });
    expect(view.result.current.observation).toBeUndefined();
    expect(view.result.current.pending).toBe(true);
    expect(view.result.current.error).toBe(false);
    act(() => view.result.current.refresh());
    expect(port.peer).toHaveBeenCalledTimes(3);
    await act(async () => current.resolve(statusFixture('Current A')));
    expect(view.result.current.observation?.snapshot.machine.name).toBe('Current A');
    expect(view.result.current.pending).toBe(false);
    expect(port.local).not.toHaveBeenCalled();
  });

  it('retires a debug read immediately, never carrying its addresses into the basic observation', async () => {
    const old = deferred<unknown>(), basic = deferred<unknown>();
    const port = serveStatus({ local: vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(basic.promise), peer: vi.fn() });
    const view = renderHook(({ debug }) => useAnnexStatusRead(debug, 'g'), { initialProps: { debug: true } });
    await waitFor(() => expect(port.local).toHaveBeenCalledWith(true));
    view.rerender({ debug: false });
    await waitFor(() => expect(port.local).toHaveBeenCalledWith(false));
    await act(async () => old.resolve(statusFixture('Debug', true)));
    expect(view.result.current.observation).toBeUndefined();
    await act(async () => basic.resolve(statusFixture('Basic')));
    expect(view.result.current.observation?.snapshot.debugAllowed).toBe(false);
    expect(view.result.current.observation?.snapshot.links[0].endpoint).toBeUndefined();
  });

  it('retains an explicitly stale last observation on read failure without leaking errors or inventing offline', async () => {
    const port = serveStatus({ local: vi.fn().mockResolvedValueOnce(statusFixture()).mockRejectedValueOnce(new Error('https://private.example/secret')), peer: vi.fn() });
    const view = renderHook(() => useAnnexStatusRead(false, 'g'));
    await waitFor(() => expect(view.result.current.observation).toBeDefined());
    await act(async () => view.result.current.refresh());
    await waitFor(() => expect(view.result.current.error).toBe(true));
    expect(view.result.current.observation?.stale).toBe(true);
    expect(view.result.current.observation?.snapshot.peers[0].online).toBe(true);
    expect(JSON.stringify(view.result.current)).not.toContain('private.example');
    expect(port.local).toHaveBeenCalledTimes(2);
  });

  it('has no pairing-status fallback when the bridge returns the old PIN model', async () => {
    const port = serveStatus({ local: vi.fn().mockResolvedValue({ pin: '123456', advertising: true }), peer: vi.fn() });
    const view = renderHook(() => useAnnexStatusRead(false, 'g'));
    await waitFor(() => expect(view.result.current.error).toBe(true));
    expect(view.result.current.observation).toBeUndefined();
    expect(port.local).toHaveBeenCalledTimes(1);
    expect(port.peer).not.toHaveBeenCalled();
  });

  it('never polls a peer or starts simultaneous reads, and retires unmounted replies', async () => {
    vi.useFakeTimers();
    try {
      const pending = deferred<unknown>();
      const port = serveStatus({ local: vi.fn(), peer: vi.fn().mockReturnValue(pending.promise) });
      const view = renderHook(() => useAnnexStatusRead(false, 'g', 'A'));
      await act(async () => {});
      act(() => { view.result.current.refresh(); vi.advanceTimersByTime(60000); });
      expect(port.peer).toHaveBeenCalledExactlyOnceWith('A', false);
      view.unmount();
      await act(async () => pending.resolve(statusFixture()));
      expect(port.peer).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
  });

  describe('of this computer (#5470)', () => {
    let listeners: Array<() => void>;
    const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    const tell = () => act(async () => { for (const listener of listeners) listener(); await vi.advanceTimersByTimeAsync(0); });
    beforeEach(() => {
      vi.useFakeTimers();
      listeners = [];
      const subscribe = (heard: () => void) => {
        listeners.push(heard);
        return () => { listeners = listeners.filter((one) => one !== heard); };
      };
      const { annex } = window.clubhouse;
      vi.spyOn(annex, 'onStatusChanged').mockImplementation((listener) => subscribe(() => listener(undefined as never)));
      vi.spyOn(annex, 'onPeersChanged').mockImplementation((listener) => subscribe(() => listener(undefined as never)));
      vi.spyOn(annex, 'onDevicesChanged').mockImplementation((listener) => subscribe(() => listener(undefined as never)));
    });
    afterEach(() => { vi.useRealTimers(); });

    it('reads once, then once for each burst of changes, with no timer between', async () => {
      const port = serveStatus({ local: vi.fn().mockImplementation(async () => statusFixture()), peer: vi.fn() });
      const view = renderHook(() => useAnnexStatusRead(false, 'g'));
      await wait(0);
      expect(listeners).toHaveLength(3);
      await wait(10 * 60_000);
      expect(port.local).toHaveBeenCalledTimes(1);

      port.local.mockResolvedValue(statusFixture('Renamed'));
      await tell();
      await tell();
      expect(port.local).toHaveBeenCalledTimes(1);
      await wait(250);
      await wait(0);
      expect(port.local).toHaveBeenCalledTimes(2);
      expect(view.result.current.observation?.snapshot.machine.name).toBe('Renamed');
      await wait(10 * 60_000);
      expect(port.local).toHaveBeenCalledTimes(2);

      await tell();
      view.unmount();
      expect(listeners).toEqual([]);
      await wait(60_000);
      expect(port.local).toHaveBeenCalledTimes(2);
    });

    it('reads once more after a read that a change overtook, never two at once', async () => {
      const slow = deferred<unknown>();
      const port = serveStatus({ local: vi.fn().mockReturnValueOnce(slow.promise).mockImplementation(async () => statusFixture('Newest')), peer: vi.fn() });
      const view = renderHook(() => useAnnexStatusRead(false, 'g'));
      await wait(0);
      await tell();
      await wait(250);
      expect(port.local).toHaveBeenCalledTimes(1);
      await act(async () => { slow.resolve(statusFixture('Overtaken')); await vi.advanceTimersByTimeAsync(0); });
      await wait(0);
      expect(port.local).toHaveBeenCalledTimes(2);
      expect(view.result.current.observation?.snapshot.machine.name).toBe('Newest');
    });

    it('tries a failed read again after 5 seconds, and stops once one works', async () => {
      const port = serveStatus({ local: vi.fn().mockRejectedValueOnce(new Error('busy')).mockImplementation(async () => statusFixture()), peer: vi.fn() });
      const view = renderHook(() => useAnnexStatusRead(false, 'g'));
      await wait(0);
      expect(view.result.current.error).toBe(true);
      await wait(4_999);
      expect(port.local).toHaveBeenCalledTimes(1);
      await wait(1);
      await wait(0);
      expect(port.local).toHaveBeenCalledTimes(2);
      expect(view.result.current.error).toBe(false);
      await wait(60_000);
      expect(port.local).toHaveBeenCalledTimes(2);
    });

    it('polls every 5 seconds where the events aren\'t there', async () => {
      for (const name of ['onStatusChanged', 'onPeersChanged', 'onDevicesChanged']) Reflect.deleteProperty(window.clubhouse.annex, name);
      const port = serveStatus({ local: vi.fn().mockImplementation(async () => statusFixture()), peer: vi.fn() });
      renderHook(() => useAnnexStatusRead(false, 'g'));
      await wait(0);
      for (let reads = 1; reads <= 3; reads++) {
        expect(port.local).toHaveBeenCalledTimes(reads);
        await wait(5_000);
        await wait(0);
      }
    });

    it('pauses fallback polling and failure retries while document.hidden is true', async () => {
      for (const name of ['onStatusChanged', 'onPeersChanged', 'onDevicesChanged']) Reflect.deleteProperty(window.clubhouse.annex, name);
      const port = serveStatus({ local: vi.fn().mockImplementation(async () => statusFixture()), peer: vi.fn() });
      renderHook(() => useAnnexStatusRead(false, 'g'));
      await wait(0);
      expect(port.local).toHaveBeenCalledTimes(1);

      const hiddenDescriptor = Object.getOwnPropertyDescriptor(Document.prototype, 'hidden');
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      try {
        port.local.mockClear();
        await wait(15_000);
        await wait(0);
        expect(port.local).not.toHaveBeenCalled();

        Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
        act(() => { document.dispatchEvent(new Event('visibilitychange')); });
        await wait(0);
        expect(port.local).toHaveBeenCalledTimes(1);
      } finally {
        if (hiddenDescriptor) Object.defineProperty(document, 'hidden', hiddenDescriptor);
        else Reflect.deleteProperty(document, 'hidden');
      }
    });
  });

  it('keeps StrictMode cleanup from applying a retired read over the active observation', async () => {
    const old = deferred<unknown>(), current = deferred<unknown>();
    const port = serveStatus({ local: vi.fn().mockReturnValueOnce(old.promise).mockReturnValueOnce(current.promise), peer: vi.fn() });
    const view = renderHook(() => useAnnexStatusRead(false, 'g'), { reactStrictMode: true });
    await waitFor(() => expect(port.local).toHaveBeenCalledTimes(2));
    await act(async () => current.resolve(statusFixture('Active')));
    await act(async () => old.resolve(statusFixture('Retired')));
    expect(view.result.current.observation?.snapshot.machine.name).toBe('Active');
  });
});
