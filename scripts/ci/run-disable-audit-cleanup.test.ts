import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { fork, type ChildProcess } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startDisableAudit } from './run-disable-audit';
import { createAuditReport } from './audit-disable-descriptions.mjs';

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

let now = 0;
beforeEach(() => {
  vi.useFakeTimers();
  now = 0;
  vi.spyOn(performance, 'now').mockImplementation(() => now);
});

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });
async function advance(ms: number) {
  now += ms;
  await vi.advanceTimersByTimeAsync(ms);
}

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

  it('captures bounded taskkill stderr and exit 255, waiting for root close without erasing the failure', async () => {
    const root = new ProcessControl();
    const killer = new ProcessControl();
    vi.mocked(fork).mockReturnValue(root.asChild());
    const abort = new AbortController();
    const run = startDisableAudit([], {
      signal: abort.signal, platform: 'win32', spawnTreeKiller: () => killer.asChild(),
    });
    abort.abort();
    await expect(run.result).rejects.toThrow(/interrupted/);
    const stopped = run.stop();
    let settled = false;
    void stopped.then(() => { settled = true; }, () => { settled = true; });
    const rejected = expect(stopped).rejects.toThrow(/taskkill exited 255; tree termination is unverified/);
    try {
      await advance(100);
      killer.stderr.write(Buffer.alloc(8_192, 'x'));
      killer.stderr.write('failure\r\n"quoted"');
      killer.close(255);
      await advance(0);
      expect(root.kill).toHaveBeenCalledWith('SIGKILL');
      expect(settled).toBe(false);
      const pending = run.diagnostic();
      expect(pending).toContain('teardown_state=pending');
      expect(pending).toContain('taskkill_exit=255');
      expect(pending).toContain('taskkill_stderr_truncated=1');
      const captured = JSON.parse(pending.match(/taskkill_stderr=(.*)$/)![1]) as string;
      expect(Buffer.byteLength(captured)).toBe(4_096);
      expect(captured.endsWith('failure\r\n"quoted"')).toBe(true);
      expect(pending).not.toContain('\n');
      await advance(200);
      root.close(null);
      await rejected;
      expect(run.diagnostic()).toContain('teardown_ms=300 teardown_state=settled teardown_root_close_ms=300 root_closed=1');
      expect(run.diagnostic()).toContain('tree_verification=unverified cleanup_reason=taskkill_exit cleanup_deadline=0 direct_kill=1');
      await advance(1_000);
      await expect(run.stop()).rejects.toThrow(/taskkill exited 255/);
      expect(run.diagnostic()).toContain('cleanup_deadline=0');
    } finally {
      root.close(null);
      await stopped.catch(() => {});
    }
  });

  it('bounds the root-close wait after taskkill failure by the original 1000 ms', async () => {
    const root = new ProcessControl();
    const killer = new ProcessControl();
    vi.mocked(fork).mockReturnValue(root.asChild());
    const abort = new AbortController();
    const run = startDisableAudit([], {
      signal: abort.signal, platform: 'win32', spawnTreeKiller: () => killer.asChild(),
    });
    abort.abort();
    await expect(run.result).rejects.toThrow(/interrupted/);
    const stopped = run.stop();
    const rejected = expect(stopped).rejects.toThrow(/taskkill exited 255; tree termination is unverified; tree termination\/reap deadline exceeded/);
    let settled = false;
    void stopped.then(() => { settled = true; }, () => { settled = true; });
    try {
      await advance(900);
      killer.close(255);
      await advance(99);
      expect(settled).toBe(false);
      await advance(1);
      await rejected;
      expect(run.diagnostic()).toContain('teardown_ms=1000 teardown_state=settled teardown_root_close_ms=na root_closed=0');
      expect(run.diagnostic()).toContain('tree_verification=unverified cleanup_reason=taskkill_exit cleanup_deadline=1');
      root.close(null);
      await expect(run.stop()).rejects.toThrow(/taskkill exited 255/);
      expect(run.diagnostic()).toContain('cleanup=unverified');
    } finally {
      root.close(null);
      await stopped.catch(() => {});
    }
  });

  it('records taskkill spawn errors separately from numeric exit and cleanup deadline', async () => {
    const root = new ProcessControl();
    const killer = new ProcessControl();
    vi.mocked(fork).mockReturnValue(root.asChild());
    const abort = new AbortController();
    const run = startDisableAudit([], {
      signal: abort.signal, platform: 'win32', spawnTreeKiller: () => killer.asChild(),
    });
    abort.abort();
    await expect(run.result).rejects.toThrow(/interrupted/);
    const stopped = run.stop();
    const rejected = expect(stopped).rejects.toThrow(/spawn taskkill ENOENT/);
    try {
      killer.emit('error', new Error('spawn taskkill ENOENT'));
      await advance(10);
      root.close(null);
      await rejected;
      expect(run.diagnostic()).toContain('cleanup_reason=tree_command_error cleanup_deadline=0 direct_kill=1');
      expect(run.diagnostic()).toContain('taskkill_exit=na taskkill_signal=na taskkill_error="Error: spawn taskkill ENOENT"');
    } finally {
      root.close(null);
      killer.close(null);
      await stopped.catch(() => {});
    }
  });

  it('records command success plus root close as evidence, without claiming a process census', async () => {
    const root = new ProcessControl();
    const killer = new ProcessControl();
    vi.mocked(fork).mockReturnValue(root.asChild());
    const abort = new AbortController();
    const run = startDisableAudit([], {
      signal: abort.signal, platform: 'win32', spawnTreeKiller: () => killer.asChild(),
    });
    abort.abort();
    await expect(run.result).rejects.toThrow(/interrupted/);
    const stopped = run.stop();
    try {
      await advance(100);
      killer.close(0);
      await advance(100);
      expect(run.diagnostic()).toContain('cleanup=unverified');
      expect(run.diagnostic()).toContain('teardown_state=pending');
      root.close(null);
      await stopped;
      expect(run.diagnostic()).toContain('cleanup=tree_command_succeeded');
      expect(run.diagnostic()).toContain('tree_verification=command_and_root_close');
      expect(run.diagnostic()).toContain('teardown_ms=200');
    } finally {
      root.close(null);
      killer.close(0);
      await stopped.catch(() => {});
    }
  });

  it('keeps config-ahead-of-verify partial progress distinct from a live final report and measures IPC close', async () => {
    const root = new ProcessControl();
    vi.mocked(fork).mockReturnValue(root.asChild());
    const run = startDisableAudit(['probe.js'], { signal: new AbortController().signal });
    const report = createAuditReport();
    report.candidateCount = 1;
    report.spent.configCalls = 1;
    report.spent.configMs = 7;
    report.timing = { phase: 'verify', candidateIndex: 1, elapsedMs: 9 };
    now = 10;
    root.emit('spawn');
    now = 20;
    root.emit('message', { type: 'ready' });
    now = 30;
    root.emit('message', { type: 'progress', ...report });
    // A malformed progress envelope must not replace the last bounded snapshot.
    root.emit('message', { type: 'progress', ...report, timing: { ...report.timing, phase: 'unknown' } });
    root.emit('message', { type: 'progress', ...report, spent: { ...report.spent, readMs: NaN } });
    const final = {
      ...report, auditedCount: 1,
      spent: { ...report.spent, verifyCalls: 1, verifyMs: 50, complete: 1 },
      timing: { phase: 'done', candidateIndex: 1, elapsedMs: 70 },
    };
    now = 100;
    root.emit('message', { type: 'result', report: final });
    expect(run.diagnostic()).toContain('verify_calls=0 verify_ms=0 complete=0');
    expect(run.diagnostic()).toContain('report_source=partial partial_phase=verify partial_candidate=1 partial_elapsed_ms=9 progress_age_ms=70');
    expect(run.diagnostic()).toContain('final_received=1 final_valid=1');
    expect(run.diagnostic()).toContain('final_verify_calls=1 final_verify_ms=50');
    expect(run.diagnostic()).toContain('result_to_close_ms=na');
    now = 110;
    root.emit('disconnect');
    now = 120;
    root.emit('exit', 0, null);
    now = 130;
    root.close(0);
    await expect(run.result).resolves.toEqual(final);
    expect(run.diagnostic()).toContain('verify_calls=1 verify_ms=50 complete=1');
    expect(run.diagnostic()).toContain('report_source=accepted_final partial_phase=verify');
    expect(run.diagnostic()).toContain('spawn_ms=10 startup_ready_ms=20 result_to_disconnect_ms=10 result_to_exit_ms=20 result_to_close_ms=30');
    expect(run.diagnostic()).toContain('teardown_ms=na teardown_state=not_needed');
  });
});

describe('POSIX directive audit cleanup evidence', () => {
  it('reports an already absent group on ESRCH while still waiting for root close', async () => {
    const root = new ProcessControl();
    vi.mocked(fork).mockReturnValue(root.asChild());
    const signalGroup = vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('No such process group'), { code: 'ESRCH' });
    });
    const abort = new AbortController();
    const run = startDisableAudit([], { signal: abort.signal, platform: 'linux' });
    abort.abort();
    await expect(run.result).rejects.toThrow(/interrupted/);
    const stopped = run.stop();
    let settled = false;
    void stopped.then(() => { settled = true; }, () => { settled = true; });
    try {
      await advance(20);
      expect(signalGroup).toHaveBeenCalledTimes(1);
      expect(signalGroup).toHaveBeenCalledWith(-root.pid, 'SIGKILL');
      expect(settled).toBe(false);
      expect(run.diagnostic()).toContain('cleanup=unverified');
      root.close(null);
      await stopped;
      expect(root.kill).not.toHaveBeenCalled();
      expect(run.diagnostic()).toContain('complete=0 cleanup=group_already_absent');
      expect(run.diagnostic()).toContain('tree_verification=group_absent_esrch_and_root_close');
      expect(run.diagnostic()).not.toContain('command_and_root_close');
      expect(run.diagnostic()).not.toContain('group_signal_sent');
      expect(run.diagnostic()).toContain('cleanup_deadline=0');
    } finally {
      root.close(null);
      await stopped.catch(() => {});
    }
  });
});

describe('completed verify measurement boundaries', () => {
  it('separates last/max completed files from the in-flight candidate and final measurements', async () => {
    const root = new ProcessControl();
    vi.mocked(fork).mockReturnValue(root.asChild());
    const run = startDisableAudit(['a.js', 'b.js', 'c.js'], { signal: new AbortController().signal });
    const report = {
      ...createAuditReport(), candidateCount: 3, auditedCount: 2, totalBytes: 60,
      spent: {
        ...createAuditReport().spent, configCalls: 3, verifyCalls: 2, verifyMs: 50,
        verifyLastMs: 10, verifyLastIndex: 2, verifyLastBytes: 20,
        verifyMaxMs: 40, verifyMaxIndex: 1, verifyMaxBytes: 10, verifiedBytes: 30,
      },
      timing: { phase: 'verify', candidateIndex: 3, elapsedMs: 65 },
    };
    try {
      root.emit('message', { type: 'progress', ...report });
      expect(run.diagnostic()).toContain('complete=0');
      expect(run.diagnostic()).toContain('partial_phase=verify partial_candidate=3');
      expect(run.diagnostic()).toContain('partial_verify_completed_bytes=30 partial_verify_last_ms=10 partial_verify_last_candidate=2 partial_verify_last_bytes=20 partial_verify_max_ms=40 partial_verify_max_candidate=1 partial_verify_max_bytes=10');
      // Ignore malformed diagnostic scalars without changing core progress handling.
      root.emit('message', { type: 'progress', ...report, spent: { ...report.spent, verifyMaxIndex: 4 } });
      expect(run.diagnostic()).toContain('partial_verify_completed_bytes=na');
      expect(run.diagnostic()).toContain('verify_calls=2 verify_ms=50 complete=0');
      for (const [index, value] of [{ toString: null }, '30', true].entries()) {
        expect(() => root.emit('message', {
          type: 'progress', ...report,
          spent: { ...report.spent, verifiedBytes: value },
          timing: { ...report.timing, elapsedMs: 66 + index },
        })).not.toThrow();
        expect(run.diagnostic()).toContain(`partial_elapsed_ms=${66 + index}`);
        expect(run.diagnostic()).toContain('verify_calls=2 verify_ms=50 complete=0');
        expect(run.diagnostic()).toContain('partial_verify_completed_bytes=na');
        expect(run.diagnostic()).toContain('partial_verify_last_ms=na');
        expect(run.diagnostic()).toContain('partial_verify_max_ms=na');
      }
      root.emit('message', { type: 'progress', ...report });
      const final = {
        ...report, auditedCount: 3,
        spent: { ...report.spent, verifyCalls: 3, verifyMs: 75, verifyLastMs: 25, verifyLastIndex: 3, verifyLastBytes: 30, verifiedBytes: 60, complete: 1 },
        timing: { phase: 'done', candidateIndex: 3, elapsedMs: 80 },
      };
      root.emit('message', { type: 'result', report: final });
      expect(run.diagnostic()).toContain('complete=0');
      expect(run.diagnostic()).toContain('partial_verify_completed_bytes=30');
      expect(run.diagnostic()).toContain('final_verify_completed_bytes=60 final_verify_last_ms=25 final_verify_last_candidate=3 final_verify_last_bytes=30 final_verify_max_ms=40 final_verify_max_candidate=1 final_verify_max_bytes=10');
      root.close(0);
      await expect(run.result).resolves.toEqual(final);
      expect(run.diagnostic()).toContain('complete=1');
      expect(run.diagnostic()).toContain('partial_verify_last_candidate=2');
      expect(run.diagnostic()).toContain('final_verify_last_candidate=3');
    } finally {
      root.close(null);
      await run.stop().catch(() => {});
    }
  });

  it('does not make malformed diagnostic scalars change final acceptance', async () => {
    const root = new ProcessControl();
    vi.mocked(fork).mockReturnValue(root.asChild());
    const run = startDisableAudit([], { signal: new AbortController().signal });
    const report = {
      ...createAuditReport(), spent: { ...createAuditReport().spent, complete: 1, verifyMaxMs: NaN },
      timing: { phase: 'done', candidateIndex: 0, elapsedMs: 0 },
    };
    try {
      root.emit('message', { type: 'result', report });
      expect(run.diagnostic()).toContain('final_received=1 final_valid=1');
      expect(run.diagnostic()).toContain('final_verify_completed_bytes=na');
      expect(run.diagnostic()).toContain('complete=0');
      root.close(0);
      await expect(run.result).resolves.toEqual(report);
      expect(run.diagnostic()).toContain('complete=1');
    } finally {
      root.close(null);
      await run.stop().catch(() => {});
    }
  });

  it('does not let measurement progress reset the 15000 ms case or 1000 ms reap deadline', async () => {
    const root = new ProcessControl();
    const killer = new ProcessControl();
    vi.mocked(fork).mockReturnValue(root.asChild());
    const abort = new AbortController();
    const run = startDisableAudit(['a.js', 'b.js'], {
      signal: abort.signal, platform: 'win32', spawnTreeKiller: () => killer.asChild(),
    });
    // The test owns the case deadline; progress must not change either budget.
    const caseDeadline = setTimeout(() => abort.abort(), 15_000);
    const interrupted = expect(run.result).rejects.toThrow(/interrupted/);
    const progress = {
      ...createAuditReport(), candidateCount: 2, auditedCount: 1, totalBytes: 20,
      spent: {
        ...createAuditReport().spent, configCalls: 2, verifyCalls: 1, verifyMs: 40,
        verifyLastMs: 40, verifyLastIndex: 1, verifyLastBytes: 10,
        verifyMaxMs: 40, verifyMaxIndex: 1, verifyMaxBytes: 10, verifiedBytes: 10,
      },
      timing: { phase: 'verify', candidateIndex: 2, elapsedMs: 100 },
    };
    try {
      await advance(14_000);
      root.emit('message', { type: 'progress', ...progress });
      await advance(999);
      root.emit('message', { type: 'progress', ...progress });
      expect(abort.signal.aborted).toBe(false);
      expect(run.diagnostic()).toContain('partial_verify_completed_bytes=10');
      await advance(1);
      await interrupted;
      expect(now).toBe(15_000);
      const stopped = run.stop();
      const rejected = expect(stopped).rejects.toThrow(/tree termination\/reap deadline exceeded/);
      let settled = false;
      void stopped.then(() => { settled = true; }, () => { settled = true; });
      await advance(500);
      root.emit('message', { type: 'progress', ...progress });
      expect(run.diagnostic()).toContain('complete=0 cleanup=unverified');
      await advance(499);
      expect(settled).toBe(false);
      await advance(1);
      await rejected;
      expect(now).toBe(16_000);
      expect(run.diagnostic()).toContain('teardown_ms=1000');
      expect(run.diagnostic()).toContain('cleanup_deadline=1');
      expect(run.diagnostic()).toContain('final_received=0');
    } finally {
      clearTimeout(caseDeadline);
      root.close(null);
      killer.close(null);
      await run.stop().catch(() => {});
    }
  });
});
