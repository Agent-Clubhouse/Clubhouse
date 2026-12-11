/**
 * A PTY spawned before the startup shell environment read has answered waits
 * for it, up to a bound, instead of running the blocking read (#1638). The
 * shell module is real; only child_process under it is faked.
 */
import { execFile, execSync } from 'child_process';
import * as pty from 'node-pty';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('child_process')>(),
  execSync: vi.fn(),
  execFile: vi.fn(),
}));
vi.mock('node-pty', () => ({
  spawn: vi.fn(() => ({ pid: 4242, onData: vi.fn(), onExit: vi.fn(), write: vi.fn(), resize: vi.fn(), kill: vi.fn() })),
}));
vi.mock('../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {}, broadcastToAllWindows: vi.fn(), flushPendingFor: vi.fn(), setChannelPolicy: vi.fn() }));
vi.mock('./annex-event-bus', () => ({ emitPtyExit: vi.fn(), emitPtyData: vi.fn(), isActive: vi.fn(() => false), onActiveChange: vi.fn(() => vi.fn()) }));
vi.mock('./pty-headless-terminal', () => ({ feedData: vi.fn(), resize: vi.fn(), serialize: vi.fn(() => ''), dispose: vi.fn(), disposeAll: vi.fn() }));
vi.mock('fs/promises', () => ({
  realpath: (p: string) => Promise.resolve(p),
  stat: () => Promise.resolve({ isDirectory: () => true }),
}));
vi.mock('./log-settings', () => ({
  getSettings: vi.fn(() => ({ enabled: false, namespaces: {}, retention: 'medium', minLogLevel: 'info' })),
}));

import { getShellEnvironment, invalidateShellEnvironmentCache, isShellEnvironmentCached, preWarmShellEnvironment, SHELL_ENV_WAIT_MS } from '../util/shell';
import { spawn, spawnShell } from './pty-manager';

type Answer = (err: Error | null, stdout: string) => void;

const realPlatform = process.platform;
let answer: Answer;
let nextId = 0;

const spawnedEnv = () => vi.mocked(pty.spawn).mock.calls[0]![2].env as Record<string, string>;

beforeEach(() => {
  // The pre-warm reads no shell on Windows, so the wait only exists elsewhere.
  Object.defineProperty(process, 'platform', { value: 'darwin' });
  vi.stubEnv('OWN_VAR', 'own');
  vi.mocked(execFile).mockImplementation(((_file: string, _args: string[], _opts: unknown, done: Answer) => {
    answer = done;
  }) as unknown as typeof execFile);
  invalidateShellEnvironmentCache();
  preWarmShellEnvironment();
});

afterEach(() => {
  answer(null, ''); // leave no read pending for the next test
  vi.useRealTimers();
  vi.unstubAllEnvs();
  Object.defineProperty(process, 'platform', { value: realPlatform });
});

describe.each([
  ['an agent PTY', (id: string) => spawn(id, '/test', 'claude', [], { EXTRA_VAR: 'extra' })],
  ['a shell PTY', (id: string) => spawnShell(id, '/test')],
])('%s spawned before the shell environment has loaded', (_name, start) => {
  it('waits for that read and gets its environment, without a blocking one', async () => {
    const spawning = start(`early-${++nextId}`);
    await new Promise((resolve) => setImmediate(resolve));
    expect(pty.spawn).not.toHaveBeenCalled();
    expect(execSync).not.toHaveBeenCalled();

    answer(null, 'SHELL_VAR=from-shell\n');
    await spawning;

    expect(spawnedEnv()).toMatchObject({ SHELL_VAR: 'from-shell', OWN_VAR: 'own' });
    expect(execSync).not.toHaveBeenCalled();
  });

  it('stops waiting at the bound, uses Clubhouse’s own environment and caches nothing', async () => {
    vi.useFakeTimers();
    const spawning = start(`slow-${++nextId}`);
    await vi.advanceTimersByTimeAsync(SHELL_ENV_WAIT_MS - 1);
    expect(pty.spawn).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await spawning;

    expect(spawnedEnv()).toMatchObject({ OWN_VAR: 'own' });
    expect(execSync).not.toHaveBeenCalled();
    expect(isShellEnvironmentCached()).toBe(false);

    // The late answer still becomes the environment everything else gets.
    answer(null, 'SHELL_VAR=from-shell\n');
    expect(getShellEnvironment().SHELL_VAR).toBe('from-shell');
    expect(execSync).not.toHaveBeenCalled();
  });
});
