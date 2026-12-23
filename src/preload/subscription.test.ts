import { ipcRenderer } from 'electron';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ ipcRenderer: { on: vi.fn(), removeListener: vi.fn() } }));

import { checkedSubscription, subscription } from './subscription';

/** What main's message does: call the listener that was registered last. */
const send = (...args: unknown[]) => (vi.mocked(ipcRenderer.on).mock.lastCall![1] as (...all: unknown[]) => void)({ sender: 'main' }, ...args);

beforeEach(() => { vi.clearAllMocks(); });

describe('subscription', () => {
  it('passes the arguments on without the event', () => {
    const callback = vi.fn();
    subscription<[id: string, count: number]>('some:channel')(callback);
    send('a', 2);
    expect(ipcRenderer.on).toHaveBeenCalledWith('some:channel', expect.any(Function));
    expect(callback.mock.calls).toEqual([['a', 2]]);
  });

  it('removes exactly its own listener, also when one callback listens twice', () => {
    const callback = vi.fn();
    const listen = subscription('some:channel');
    const stopFirst = listen(callback);
    listen(callback);
    const [first, second] = vi.mocked(ipcRenderer.on).mock.calls.map((call) => call[1]);
    expect(first).not.toBe(second);
    expect(stopFirst()).toBeUndefined();
    expect(vi.mocked(ipcRenderer.removeListener).mock.calls).toEqual([['some:channel', first]]);
  });
});

describe('checkedSubscription', () => {
  it('passes on what the check returns, false included, and drops undefined', () => {
    const callback = vi.fn();
    const stop = checkedSubscription('some:channel', (value) => (typeof value === 'boolean' ? value : undefined))(callback);
    send(false);
    send('yes');
    send(true);
    expect(callback.mock.calls).toEqual([[false], [true]]);
    stop();
    expect(ipcRenderer.removeListener).toHaveBeenCalledWith('some:channel', vi.mocked(ipcRenderer.on).mock.lastCall![1]);
  });
});
