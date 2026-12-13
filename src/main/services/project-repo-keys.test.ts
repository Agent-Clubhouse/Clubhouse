import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cachedRepoKeys, repoKeysFor, _resetRepoKeysForTesting } from './project-repo-keys';

describe('project git remotes as keys (#3066)', () => {
  let fixture: { calls: string[]; peak: number; live: number; reads: Promise<unknown>[] };
  function tracked(reader: (cwd: string) => Promise<string | null>) {
    const owner = fixture;
    return (cwd: string) => {
      const reading = reader(cwd);
      owner.reads.push(reading);
      return reading;
    };
  }
  const urls: Record<string, string | null> = { '/a': 'https://me:token@github.com/Org/App.git', '/b': null, '/c': 'git@github.com:org/other.git' };
  beforeEach(() => {
    fixture = { calls: [], peak: 0, live: 0, reads: [] };
    const owner = fixture;
    _resetRepoKeysForTesting(tracked(async (cwd) => {
      owner.calls.push(cwd);
      owner.live++;
      owner.peak = Math.max(owner.peak, owner.live);
      try {
        // Stay pending through synchronous slot admission and duplicate requests.
        await Promise.resolve();
        return urls[cwd] ?? null;
      } finally { owner.live--; }
    }));
  });
  afterEach(async () => {
    const owner = fixture;
    let joined = 0;
    while (joined < owner.reads.length) {
      const batch = owner.reads.slice(joined);
      joined = owner.reads.length;
      // There are no held gates: the reader yields and releases itself. Join
      // every started fixture read even when a body assertion has failed.
      await Promise.allSettled(batch);
    }
  });

  it('gives keys, never URLs, for the projects with a remote, and reads each folder once a minute', async () => {
    const projects = [{ id: 'a', path: '/a' }, { id: 'b', path: '/b' }];
    expect(await repoKeysFor(projects, 1000)).toEqual({ a: 'github.com/org/app' });
    await repoKeysFor(projects, 30_000);
    expect(fixture.calls).toEqual(['/a', '/b']);
    await repoKeysFor(projects, 70_000);
    expect(fixture.calls).toHaveLength(4);
  });

  it('a snapshot never waits: it takes what is known and reads the rest for next time', async () => {
    const projects = [{ id: 'a', path: '/a' }];
    // The module calls this once the background read has published its key.
    const owner = fixture;
    let liveAtPublication: number | undefined;
    let published!: () => void;
    const publication = new Promise<void>((resolve) => {
      published = () => { liveAtPublication = owner.live; resolve(); };
    });
    expect(cachedRepoKeys(projects, 1000, published)).toEqual({});
    const pendingAtSnapshot = owner.live;
    await publication;
    expect(pendingAtSnapshot).toBe(1);
    expect(liveAtPublication).toBe(0);
    expect(cachedRepoKeys(projects, 2000)).toEqual({ a: 'github.com/org/app' });
    expect(fixture.calls).toEqual(['/a']);
  });

  it('reads a few folders at a time', async () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ id: `p${i}`, path: `/p${i}` }));
    const reading = repoKeysFor(many, 1000);
    const admitted = { calls: fixture.calls.length, live: fixture.live };
    await reading;
    expect(admitted).toEqual({ calls: 4, live: 4 });
    expect(fixture.calls).toHaveLength(12);
    expect(fixture.peak).toBeGreaterThan(1);
    expect(fixture.peak).toBeLessThanOrEqual(4);
    expect(fixture.live).toBe(0);
  });

  it('notifies once for a changed batch and reuses in-flight reads', async () => {
    const owner = fixture;
    let liveAtNotification: number | undefined;
    const changed = vi.fn(() => { liveAtNotification = owner.live; });
    const projects = [{ id: 'a', path: '/a' }, { id: 'same-folder', path: '/a' }, { id: 'b', path: '/b' }, { id: 'c', path: '/c' }];
    expect(cachedRepoKeys(projects, 1000, changed)).toEqual({});
    expect(cachedRepoKeys(projects, 1000)).toEqual({});
    const duringDuplicates = { calls: [...fixture.calls], live: fixture.live };
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
    expect(duringDuplicates).toEqual({ calls: ['/a', '/b', '/c'], live: 3 });
    expect(liveAtNotification).toBe(0);
    expect(fixture.calls).toEqual(['/a', '/b', '/c']);
    expect(cachedRepoKeys(projects, 2000, changed)).toEqual({
      a: 'github.com/org/app',
      'same-folder': 'github.com/org/app',
      c: 'github.com/org/other',
    });
    expect(changed).toHaveBeenCalledTimes(1);
  });

  it('does not request another snapshot for unchanged keys, including folders without a remote', async () => {
    const changed = vi.fn();
    const projects = [{ id: 'a', path: '/a' }, { id: 'b', path: '/b' }];
    await repoKeysFor(projects, 1000);
    cachedRepoKeys(projects, 70_000, changed);
    await repoKeysFor(projects, 70_000);
    await Promise.resolve();
    expect(fixture.calls).toHaveLength(4);
    expect(changed).not.toHaveBeenCalled();
  });

  it('notifies when a remote changes or is removed, but not when its normalized key stays the same', async () => {
    const projects = [{ id: 'a', path: '/a' }];
    const changed = vi.fn();
    const reader = vi.fn().mockResolvedValue('git@github.com:org/app');
    _resetRepoKeysForTesting(tracked(reader));
    await repoKeysFor(projects, 1000);
    reader.mockResolvedValue('https://github.com/Org/App.git');
    cachedRepoKeys(projects, 70_000, changed);
    await repoKeysFor(projects, 70_000);
    await Promise.resolve();
    expect(changed).not.toHaveBeenCalled();
    reader.mockResolvedValue('https://github.com/org/other.git');
    cachedRepoKeys(projects, 140_000, changed);
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
    reader.mockResolvedValue(null);
    cachedRepoKeys(projects, 210_000, changed);
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(2));
    expect(cachedRepoKeys(projects, 211_000)).toEqual({});
  });
});
