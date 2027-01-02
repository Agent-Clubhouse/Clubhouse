import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const execFileMock = vi.hoisted(() => vi.fn());
vi.mock('child_process', () => ({ execFile: execFileMock }));

import { cachedRepoKeys, repoKeysFor, _resetRepoKeysForTesting } from './project-repo-keys';

describe('project git remotes as keys (#3066)', () => {
  let calls: string[] = [];
  let peak = 0;
  let live = 0;
  const urls: Record<string, string | null> = { '/a': 'https://me:token@github.com/Org/App.git', '/b': null, '/c': 'git@github.com:org/other.git' };
  beforeEach(() => {
    calls = [];
    peak = 0;
    live = 0;
    _resetRepoKeysForTesting(async (cwd) => {
      calls.push(cwd);
      live++;
      peak = Math.max(peak, live);
      await Promise.resolve();
      live--;
      return urls[cwd] ?? null;
    });
  });

  it('gives keys, never URLs, for the projects with a remote, and reads each folder once a minute', async () => {
    const projects = [{ id: 'a', path: '/a' }, { id: 'b', path: '/b' }];
    expect(await repoKeysFor(projects, 1000)).toEqual({ a: 'github.com/org/app' });
    await repoKeysFor(projects, 30_000);
    expect(calls).toEqual(['/a', '/b']);
    await repoKeysFor(projects, 70_000);
    expect(calls).toHaveLength(4);
  });

  it('a snapshot never waits: it takes what is known and reads the rest for next time', async () => {
    const projects = [{ id: 'a', path: '/a' }];
    // The module calls this once the background read has published its key.
    let published!: () => void;
    const publication = new Promise<void>((resolve) => { published = resolve; });
    expect(cachedRepoKeys(projects, 1000, published)).toEqual({});
    await publication;
    expect(cachedRepoKeys(projects, 2000)).toEqual({ a: 'github.com/org/app' });
    expect(calls).toEqual(['/a']);
  });

  it('reads a few folders at a time', async () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ id: `p${i}`, path: `/p${i}` }));
    const reads = many.map(() => {
      let release!: () => void;
      let markStarted!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const started = new Promise<void>((resolve) => { markStarted = resolve; });
      return { gate, started, release, markStarted };
    });
    _resetRepoKeysForTesting(async (cwd) => {
      const read = reads[calls.length];
      calls.push(cwd);
      live++;
      peak = Math.max(peak, live);
      read.markStarted();
      await read.gate;
      live--;
      return null;
    });

    const pending = repoKeysFor(many, 1000);
    try {
      await Promise.resolve();
      await Promise.resolve();
      expect(calls).toHaveLength(4);
      expect(live).toBe(4);

      for (const [index, read] of reads.entries()) {
        await Promise.race([read.started, pending]);
        expect(calls.length).toBeGreaterThan(index);
        read.release();
      }
      await pending;
      expect(calls).toHaveLength(12);
      expect(live).toBe(0);
      expect(peak).toBe(4);
    } finally {
      for (const read of reads) read.release();
    }
  });

  it('notifies once for a changed batch and reuses in-flight reads', async () => {
    const changed = vi.fn();
    const projects = [{ id: 'a', path: '/a' }, { id: 'same-folder', path: '/a' }, { id: 'b', path: '/b' }, { id: 'c', path: '/c' }];
    expect(cachedRepoKeys(projects, 1000, changed)).toEqual({});
    expect(cachedRepoKeys(projects, 1000)).toEqual({});
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
    expect(calls).toEqual(['/a', '/b', '/c']);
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
    expect(calls).toHaveLength(4);
    expect(changed).not.toHaveBeenCalled();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    execFileMock.mockReset();
  });

  it('spawns git with windowsHide, C locale, and GIT_TERMINAL_PROMPT=0 in the default reader', async () => {
    vi.stubEnv('LC_ALL', 'fr_FR.UTF-8');
    vi.stubEnv('LANGUAGE', 'de');
    vi.stubEnv('GIT_TERMINAL_PROMPT', '1');
    _resetRepoKeysForTesting();
    execFileMock.mockImplementationOnce((_file: string, _args: string[], _opts: unknown, cb: (err: Error | null, stdout: string) => void) => {
      cb(null, 'https://github.com/Org/App.git\n');
    });
    expect(await repoKeysFor([{ id: 'a', path: '/a' }], 1000)).toEqual({ a: 'github.com/org/app' });
    expect(execFileMock).toHaveBeenCalledWith(
      'git',
      ['config', '--get', 'remote.origin.url'],
      expect.objectContaining({
        cwd: '/a',
        timeout: 3000,
        windowsHide: true,
        env: expect.objectContaining({
          LC_ALL: 'C',
          LANGUAGE: 'C',
          GIT_TERMINAL_PROMPT: '0',
        }),
      }),
      expect.any(Function),
    );
  });

  it('notifies when a remote changes or is removed, but not when its normalized key stays the same', async () => {
    const projects = [{ id: 'a', path: '/a' }];
    const changed = vi.fn();
    const reader = vi.fn().mockResolvedValue('git@github.com:org/app');
    _resetRepoKeysForTesting(reader);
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
