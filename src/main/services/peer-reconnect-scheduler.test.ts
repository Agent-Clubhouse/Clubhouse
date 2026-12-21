import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createPeerReconnectScheduler } from './peer-reconnect-scheduler';

function fixture() {
  let connected: ((machine: string) => void) | undefined;
  const offConnected = vi.fn(() => { connected = undefined; });
  const onConnected = vi.fn((listener: (machine: string) => void) => {
    connected = listener;
    return offConnected;
  });
  return {
    scheduler: createPeerReconnectScheduler(onConnected),
    emit: (machine: string) => connected?.(machine),
    onConnected,
    offConnected,
  };
}

describe('peer reconnect scheduler', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it('subscribes to the transport once and fans out in registration order despite a throw', () => {
    const { scheduler, emit, onConnected } = fixture();
    const seen: string[] = [];
    for (const feature of ['agent calls', 'replica', 'group projects']) {
      scheduler.subscribe({
        onReachable(machine) {
          seen.push(`${feature}: ${machine}`);
          if (feature === 'replica') throw new Error('feature failed');
        },
      });
    }
    emit('AA:BB');
    expect(onConnected).toHaveBeenCalledTimes(1);
    expect(seen).toEqual(['agent calls: aa:bb', 'replica: aa:bb', 'group projects: aa:bb']);
    scheduler.stop();
  });

  it('keeps the earlier deadline when requested and removes the timer before invoking onRetry', () => {
    const { scheduler } = fixture();
    const onReachable = vi.fn();
    const seen: Array<[string, boolean]> = [];
    const subscription = scheduler.subscribe({
      onReachable,
      onRetry(machine) { seen.push([machine, subscription.hasRetry(machine)]); },
    });
    subscription.scheduleRetry('AA', 100);
    vi.advanceTimersByTime(10);
    subscription.scheduleRetry('aa', 150, { keepEarlier: true });
    subscription.scheduleRetry('BB', 150);
    subscription.scheduleRetry('bb', 80, { keepEarlier: true });
    expect(subscription.hasRetry('Aa')).toBe(true);
    vi.advanceTimersByTime(79);
    expect(seen).toEqual([]);
    vi.advanceTimersByTime(11);
    expect(seen).toEqual([['bb', false], ['aa', false]]);
    expect(onReachable).not.toHaveBeenCalled();
    scheduler.stop();
  });

  it('replaces a pending deadline by default and falls back to onReachable when it fires', () => {
    const { scheduler } = fixture();
    const onReachable = vi.fn();
    const subscription = scheduler.subscribe({ onReachable });
    subscription.scheduleRetry('AA', 10);
    subscription.scheduleRetry('aa', 20);
    vi.advanceTimersByTime(10);
    expect(onReachable).not.toHaveBeenCalled();
    vi.advanceTimersByTime(10);
    expect(onReachable).toHaveBeenCalledExactlyOnceWith('aa');
    expect(subscription.hasRetry('AA')).toBe(false);
    scheduler.stop();
  });

  it('clears every retry for the reconnected machine before notifying any feature', () => {
    const { scheduler, emit } = fixture();
    let retryWasPending: boolean | undefined;
    const first = vi.fn(() => {
      retryWasPending = secondSubscription.hasRetry('AA');
      // The first callback can schedule fresh work for another subscriber.
      secondSubscription.scheduleRetry('AA', 100);
    });
    const second = vi.fn();
    const onRetry = vi.fn();
    const firstSubscription = scheduler.subscribe({ onReachable: first, onRetry });
    const secondSubscription = scheduler.subscribe({ onReachable: second, onRetry });
    for (const subscription of [firstSubscription, secondSubscription]) {
      subscription.scheduleRetry('aa', 10);
      subscription.scheduleRetry('bb', 20);
    }
    emit('AA');
    expect(retryWasPending).toBe(false);
    expect(first).toHaveBeenCalledExactlyOnceWith('aa');
    expect(second).toHaveBeenCalledExactlyOnceWith('aa');
    vi.advanceTimersByTime(20);
    expect(onRetry.mock.calls).toEqual([['bb'], ['bb']]);
    vi.advanceTimersByTime(80);
    expect(onRetry.mock.calls).toEqual([['bb'], ['bb'], ['aa']]);
    scheduler.stop();
  });

  it('cancels retries per machine, per feature, and across the scheduler at stop', () => {
    const { scheduler, emit, offConnected } = fixture();
    const first = vi.fn(), second = vi.fn();
    const firstSubscription = scheduler.subscribe({ onReachable: first });
    const secondSubscription = scheduler.subscribe({ onReachable: second });
    for (const subscription of [firstSubscription, secondSubscription]) {
      subscription.scheduleRetry('aa', 100);
      subscription.scheduleRetry('bb', 100);
    }
    firstSubscription.cancelRetry('AA');
    expect(firstSubscription.hasRetry('aa')).toBe(false);
    expect(secondSubscription.hasRetry('aa')).toBe(true);
    firstSubscription.cancelAllRetries();
    expect(firstSubscription.hasRetry('bb')).toBe(false);
    firstSubscription.scheduleRetry('cc', 100);
    firstSubscription.unsubscribe();
    expect(firstSubscription.hasRetry('cc')).toBe(false);
    firstSubscription.scheduleRetry('cc', 100);
    emit('CC');
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledExactlyOnceWith('cc');
    scheduler.stop();
    scheduler.stop();
    secondSubscription.scheduleRetry('dd', 100);
    scheduler.subscribe({ onReachable: first }).scheduleRetry('ee', 100);
    emit('DD');
    expect(offConnected).toHaveBeenCalledTimes(1);
    expect(secondSubscription.hasRetry('aa')).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    expect(second).toHaveBeenCalledTimes(1);
  });
});
