import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appLog } from './log-service';
import * as projectStore from './project-store';
import { deferred } from './timing';
import { registeredProjects, STALE, watchWires, WireSignatures, type WireWatch } from './wire-watch';

vi.mock('./project-store', () => ({ list: vi.fn() }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));

afterEach(() => {
  vi.resetAllMocks();
});

it('lists registered paths and prefers a nonempty display name', async () => {
  vi.mocked(projectStore.list).mockResolvedValue([
    { id: '1', path: 'one', name: 'dir1', displayName: 'First' },
    { id: '2', path: 'two', name: 'dir2', displayName: '' },
  ]);
  await expect(registeredProjects()).resolves.toEqual([{ path: 'one', name: 'First' }, { path: 'two', name: 'dir2' }]);
});

it('passes project listing failures to the source instead of reporting no projects', async () => {
  const failure = new Error('project list unavailable');
  vi.mocked(projectStore.list).mockRejectedValue(failure);
  await expect(registeredProjects()).rejects.toBe(failure);
});

it('commits only collected signatures, marks incomplete collections stale and clears both maps on reset', () => {
  const signatures = new WireSignatures();
  signatures.collected.set('a', 'v1').set('b', 'v2');
  signatures.afterRebuild(true);
  expect(signatures.committed).toEqual(new Map([['a', 'v1'], ['b', 'v2']]));
  signatures.collected.set('a', '');
  signatures.afterRebuild(false);
  // An empty signature means that the project's wires were removed.
  expect(STALE).not.toBe('');
  expect(signatures.committed).toEqual(new Map([['a', STALE], ['b', 'v2']]));
  expect(signatures.collected.size).toBe(0);
  signatures.collected.set('c', 'v3');
  signatures.clear();
  expect(signatures.committed.size).toBe(0);
  expect(signatures.collected.size).toBe(0);
});

describe('watchWires', () => {
  const retryDelays = [1_000, 5_000, 15_000, 60_000];
  const signatures = new WireSignatures();
  const source = {
    signatures,
    outOfDate: vi.fn<WireWatch['outOfDate']>(),
    rebuild: vi.fn<WireWatch['rebuild']>(),
    readAgain: vi.fn<WireWatch['readAgain']>(),
    rebuildFailed: 'Failed to rebuild',
    gaveUp: 'Retries exhausted',
    missedMeta: (missed: string[]) => ({ projects: missed }),
  };
  let watcher: ReturnType<typeof watchWires>;

  beforeEach(() => {
    vi.useFakeTimers();
    source.outOfDate.mockResolvedValue(new Map([['a', 'v1']]));
    watcher = watchWires(source);
  });

  afterEach(() => {
    watcher.stop();
    signatures.clear();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it('coalesces changes for 50 ms from the last write and skips an up-to-date rebuild', async () => {
    source.outOfDate.mockResolvedValue(new Map());
    watcher.changed();
    await vi.advanceTimersByTimeAsync(40);
    watcher.changed();
    await vi.advanceTimersByTimeAsync(49);
    expect(source.outOfDate).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(source.outOfDate).toHaveBeenCalledTimes(1);
    expect(source.rebuild).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('retries only signatures still missing after the rebuild and stops when committed', async () => {
    source.outOfDate
      .mockResolvedValueOnce(new Map([['a', 'v1'], ['b', 'v2'], ['c', '']]))
      .mockResolvedValueOnce(new Map([['a', 'v1'], ['c', '']]));
    source.rebuild.mockImplementationOnce(() => {
      signatures.collected.set('a', 'old').set('b', 'v2');
      signatures.afterRebuild(true);
    }).mockImplementationOnce(() => {
      signatures.collected.set('a', 'v1').set('c', '');
      signatures.afterRebuild(true);
    });
    watcher.changed();
    await vi.advanceTimersByTimeAsync(1_050);
    expect(source.rebuild).toHaveBeenCalledTimes(2);
    expect(source.readAgain).toHaveBeenCalledExactlyOnceWith(['a', 'c']);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('logs a rejected rebuild, backs off four times and reports the remaining misses once', async () => {
    source.rebuild.mockRejectedValueOnce(new Error('offline'));
    watcher.changed();
    await vi.advanceTimersByTimeAsync(50);
    expect(appLog).toHaveBeenCalledWith('core:mcp', 'warn', source.rebuildFailed, { meta: { error: 'offline' } });
    for (const [i, delay] of retryDelays.entries()) {
      await vi.advanceTimersByTimeAsync(delay - 1);
      expect(source.rebuild).toHaveBeenCalledTimes(i + 1);
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(source.rebuild).toHaveBeenCalledTimes(5);
    expect(source.readAgain).toHaveBeenCalledTimes(4);
    expect(appLog).toHaveBeenCalledTimes(2);
    expect(appLog).toHaveBeenLastCalledWith('core:mcp', 'warn', source.gaveUp, { meta: { projects: ['a'] } });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('lets a new change supersede a pending retry and start its own backoff', async () => {
    watcher.changed();
    await vi.advanceTimersByTimeAsync(1_050);
    watcher.changed();
    await vi.advanceTimersByTimeAsync(50);
    expect(source.rebuild).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(source.rebuild).toHaveBeenCalledTimes(4);
  });

  it('marks late misses for an already pending check without using up its first retry', async () => {
    const pending = deferred();
    source.rebuild.mockReturnValueOnce(pending.promise);
    watcher.changed();
    await vi.advanceTimersByTimeAsync(50);
    expect(source.readAgain).not.toHaveBeenCalled();
    watcher.changed();
    pending.resolve();
    await vi.advanceTimersByTimeAsync(49);
    expect(source.readAgain).toHaveBeenCalledExactlyOnceWith(['a']);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(source.outOfDate).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(source.outOfDate).toHaveBeenCalledTimes(3);
  });

  it.each(['no changes', 'a successful commit', 'exhausted retries'])(
    'gives a slower overlapping rebuild fresh backoff after %s',
    async (outcome) => {
      const older = deferred();
      source.outOfDate.mockResolvedValueOnce(new Map([['older', 'v1']]));
      source.rebuild.mockReturnValueOnce(older.promise);
      watcher.changed();
      await vi.advanceTimersByTimeAsync(50);

      // A second change misses once, then finishes its retry cycle first.
      watcher.changed();
      await vi.advanceTimersByTimeAsync(50);
      if (outcome === 'no changes') source.outOfDate.mockResolvedValueOnce(new Map());
      if (outcome === 'a successful commit') {
        source.rebuild.mockImplementationOnce(() => signatures.committed.set('a', 'v1'));
      }
      for (const delay of retryDelays) await vi.advanceTimersByTimeAsync(delay);

      source.outOfDate.mockClear().mockResolvedValueOnce(new Map());
      older.resolve();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(source.readAgain).toHaveBeenLastCalledWith(['older']);
      expect(source.outOfDate).toHaveBeenCalledTimes(1);
    },
  );

  it('does not mark misses or retry if stopped during a rebuild', async () => {
    const pending = deferred();
    source.rebuild.mockReturnValueOnce(pending.promise);
    watcher.changed();
    await vi.advanceTimersByTimeAsync(50);
    watcher.stop();
    pending.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(source.readAgain).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('cancels a pending retry and ignores changes after stop', async () => {
    watcher.changed();
    await vi.advanceTimersByTimeAsync(50);
    watcher.stop();
    watcher.changed();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(source.outOfDate).toHaveBeenCalledTimes(1);
  });
});
