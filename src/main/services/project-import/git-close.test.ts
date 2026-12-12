/**
 * The Git boundary settles even when a process the command started outlives it
 * and keeps its pipes open (#5436). Uses real processes: /bin/sh stands in for
 * Git and /bin/sleep for its helper, with no repository or network. It needs a
 * POSIX shell, so it is skipped on Windows.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const fake = vi.hoisted(() => ({ script: '', pidFile: '' }));
vi.mock('../log-service', () => ({ appLog: vi.fn() }));
vi.mock('child_process', async (original) => {
  const actual = await original<typeof import('child_process')>();
  return {
    ...actual,
    // The credential reads find nothing; the import's own command runs the case's script.
    spawn: (_command: string, args: string[], options: import('child_process').SpawnOptions) =>
      actual.spawn('/bin/sh', ['-c', args[0] === 'config' ? 'exit 1' : fake.script, 'sh', fake.pidFile], options),
  };
});

import { createImportGit } from './git';

// Taken before any test fakes the timers: these waits are for the real processes.
const realSetTimeout = globalThis.setTimeout;
const pause = (ms: number) => new Promise<void>((resolve) => { realSetTimeout(resolve, ms); });
const COMMAND_LIMIT_MS = 10 * 60_000;
const KILL_GRACE_MS = 2_000;

const alive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

const RUNNING = '/bin/sleep 60 & echo $! > "$1"; wait';
const EXITED = '/bin/sleep 60 & echo $! > "$1"';

describe.skipIf(process.platform === 'win32')('a Git command whose helper keeps its pipes open', () => {
  let folder = '';
  let helper = 0;

  afterEach(() => {
    vi.useRealTimers();
    if (helper && alive(helper)) process.kill(helper, 'SIGKILL');
    helper = 0;
    fs.rmSync(folder, { recursive: true, force: true });
  });

  /** Start the command and wait, in real time, until its helper is running. */
  const start = async (script: string) => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'import-git-close-'));
    fake.pidFile = path.join(folder, 'helper.pid');
    fake.script = script;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const cancel = new AbortController();
    const outcome = createImportGit(() => ({ PATH: process.env.PATH }))
      .run(['fetch'], { cwd: folder, signal: cancel.signal })
      .then(() => 'resolved', (error: { reason?: string }) => error.reason ?? 'rejected');
    for (let tries = 0; tries < 500 && !helper; tries++) {
      await pause(10);
      if (fs.existsSync(fake.pidFile)) helper = Number(fs.readFileSync(fake.pidFile, 'utf8').trim());
    }
    expect(helper).toBeGreaterThan(0);
    // Wrapped: an async function would otherwise wait for the outcome itself.
    return { outcome, cancel };
  };

  /** The outcome once the kill grace has passed, without waiting for the helper to end. */
  const afterKillGrace = async (outcome: Promise<string>) => {
    await vi.advanceTimersByTimeAsync(KILL_GRACE_MS);
    const result = await Promise.race([outcome, pause(5_000).then(() => 'still pending')]);
    // It settled while the helper still held the pipes, not because the helper ended.
    expect(alive(helper)).toBe(true);
    return result;
  };

  it.each([['is still running', RUNNING], ['has already exited', EXITED]])(
    'settles at the time limit plus the kill grace when the command %s',
    async (_name, script) => {
      const { outcome } = await start(script);
      await vi.advanceTimersByTimeAsync(COMMAND_LIMIT_MS);
      expect(await afterKillGrace(outcome)).toBe('git_timeout');
    },
  );

  it.each([['is still running', RUNNING], ['has already exited', EXITED]])(
    'settles within the kill grace of a cancellation when the command %s',
    async (_name, script) => {
      const { outcome, cancel } = await start(script);
      cancel.abort();
      expect(await afterKillGrace(outcome)).toBe('cancelled');
    },
  );
});
