import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { fork, type ChildProcess } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startDisableAudit } from './run-disable-audit';

vi.mock('node:child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:child_process')>(), fork: vi.fn(),
}));

class ProcessControl extends EventEmitter {
  pid = 12345;
  connected = true;
  exitCode: number | null = null;
  stderr = new PassThrough();
  kill = vi.fn(() => true);
  disconnect() { this.connected = false; }
  send(_message: unknown, callback: (error: Error | null) => void) { callback(null); }
  close(code: number | null) {
    this.exitCode = code;
    this.connected = false;
    this.stderr.end();
    this.emit('close', code, code === null ? 'SIGKILL' : null);
  }
  asChild() { return this as unknown as ChildProcess; }
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('Windows directive audit cleanup ordering', () => {
  it('retains the specific taskkill exit-1 failure after root close, before any deadline', async () => {
    const root = new ProcessControl();
    const killer = new ProcessControl();
    vi.mocked(fork).mockReturnValue(root.asChild());
    const abort = new AbortController();
    const run = startDisableAudit([], {
      signal: abort.signal, platform: 'win32',
      spawnTreeKiller: (pid) => {
        expect(pid).toBe(root.pid);
        root.kill('SIGKILL');
        return killer.asChild();
      },
    });
    try {
      abort.abort();
      await expect(run.result).rejects.toThrow(/interrupted/);
      expect(root.kill).toHaveBeenCalledWith('SIGKILL');
      // Simulate taskkill terminating the root, then reporting failure.
      // Fake time never advances before this assertion: a timeout cannot pass it.
      root.close(null);
      killer.close(1);
      await expect(run.stop()).rejects.toThrow(/taskkill exited 1; tree termination is unverified/);
      await vi.advanceTimersByTimeAsync(1_001);
      await expect(run.stop()).rejects.toThrow(/taskkill exited 1; tree termination is unverified/);
      expect(run.diagnostic()).toContain('complete=0 cleanup=unverified');
    } finally {
      root.close(null);
      killer.close(1);
      await run.stop().catch(() => {});
    }
  });

  it('requires the timeout outcome when the root closes but the killer never exits', async () => {
    const root = new ProcessControl();
    const killer = new ProcessControl();
    vi.mocked(fork).mockReturnValue(root.asChild());
    const abort = new AbortController();
    const run = startDisableAudit([], {
      signal: abort.signal, platform: 'win32', spawnTreeKiller: () => killer.asChild(),
    });
    try {
      abort.abort();
      await expect(run.result).rejects.toThrow(/interrupted/);
      root.close(null);
      const stopped = run.stop();
      const rejected = expect(stopped).rejects.toThrow(/tree termination\/reap deadline exceeded/);
      await vi.advanceTimersByTimeAsync(1_000);
      await rejected;
      expect(killer.kill).toHaveBeenCalledWith('SIGKILL');
      expect(run.diagnostic()).toContain('complete=0 cleanup=unverified');
      // A delayed killer close must not erase the already recorded timeout.
      killer.close(0);
      await expect(run.stop()).rejects.toThrow(/tree termination\/reap deadline exceeded/);
    } finally {
      root.close(null);
      killer.close(0);
      await run.stop().catch(() => {});
    }
  });
});
