import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDir } from '../../test/temp-dir';
import { createAuditReport } from './audit-disable-descriptions.mjs';
import { startDisableAudit } from './run-disable-audit';

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(removeTestTempDir)); });
function fixture(body: string) {
  const cwd = mkdtempSync(path.join(tmpdir(), 'disable-audit-process-'));
  dirs.push(cwd);
  const script = path.join(cwd, 'audit.mjs');
  writeFileSync(script, body);
  return { cwd, script };
}

describe('directive audit process boundary', () => {
  it('accepts a complete report only after child exit', async ({ signal, onTestFinished }) => {
    const report = { ...createAuditReport(), spent: { ...createAuditReport().spent, complete: 1 }, timing: { phase: 'done', candidateIndex: 0, elapsedMs: 0 } };
    const options = fixture(`process.once('message', () => {
      process.send({ type: 'result', report: ${JSON.stringify(report)} }, () => process.disconnect());
    });`);
    const run = startDisableAudit([], { ...options, signal });
    onTestFinished(() => run.stop());
    try {
      await expect(run.result).resolves.toEqual(report);
      expect(run.diagnostic()).toContain('complete=1');
    } finally { await run.stop(); }
  });

  for (const report of [{}, createAuditReport()]) {
    it(`rejects a parseable but incomplete report (${JSON.stringify(report)})`, async ({ signal, onTestFinished }) => {
      const options = fixture(`process.once('message', () => {
        process.send({ type: 'result', report: ${JSON.stringify(report)} }, () => process.disconnect());
      });`);
      const run = startDisableAudit([], { ...options, signal });
      onTestFinished(() => run.stop());
      try {
        await expect(run.result).rejects.toThrow();
        expect(run.diagnostic()).toContain('complete=0');
      } finally { await run.stop(); }
    });
  }

  it('reaps an aborted tree and retains only completed aggregate progress', async ({ signal, onTestFinished }) => {
    const options = fixture(`import { writeFileSync } from 'node:fs';
      import { spawn } from 'node:child_process';
      process.once('message', () => {
        const worker = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
        worker.once('spawn', () => {
          writeFileSync('pids.json', JSON.stringify([process.pid, worker.pid]));
          process.send({ type: 'progress', candidateCount: 1, auditedCount: 1, totalBytes: 10,
            spent: { ...${JSON.stringify(createAuditReport().spent)}, configCalls: 1, configMs: 2, verifyCalls: 1, verifyMs: 3, complete: 0 },
            timing: { phase: 'finalize', candidateIndex: 1, elapsedMs: 5 } });
        });
        setInterval(() => {}, 1000);
      });`);
    const abort = new AbortController();
    const run = startDisableAudit(['probe.js'], { ...options, signal: AbortSignal.any([signal, abort.signal]) });
    onTestFinished(() => run.stop());
    try {
      await vi.waitFor(() => expect(run.diagnostic()).toContain('verify_calls=1'), { timeout: 10_000 });
      abort.abort();
      await expect(run.result).rejects.toThrow(/interrupted/);
    } finally { await run.stop(); }
    expect(run.diagnostic()).toContain('verify_ms=3 complete=0');
    expect(run.diagnostic()).toContain(`cleanup=${process.platform === 'win32' ? 'tree_command_succeeded' : 'group_signal_sent'}`);
    const pidFile = path.join(options.cwd, 'pids.json');
    expect(existsSync(pidFile)).toBe(true);
    const pids = JSON.parse(readFileSync(pidFile, 'utf8')) as number[];
    for (const pid of pids) {
      await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 10_000 });
    }
  });

  it('rejects a valid result when the child subsequently exits 1', async ({ signal, onTestFinished }) => {
    const report = { ...createAuditReport(), spent: { ...createAuditReport().spent, complete: 1 }, timing: { phase: 'done', candidateIndex: 0, elapsedMs: 0 } };
    const options = fixture(`process.once('message', () => {
      process.send({ type: 'result', report: ${JSON.stringify(report)} }, () => {
        process.exitCode = 1;
        process.disconnect();
      });
    });`);
    const run = startDisableAudit([], { ...options, signal });
    onTestFinished(() => run.stop());
    try {
      await expect(run.result).rejects.toThrow(/exited 1/);
      expect(run.diagnostic()).toContain('complete=0');
    } finally { await run.stop(); }
  });

  it('rejects a valid result followed by progress when the live child is aborted', async ({ signal, onTestFinished }) => {
    const report = {
      ...createAuditReport(), candidateCount: 1, auditedCount: 1, totalBytes: 10,
      spent: { ...createAuditReport().spent, configCalls: 1, configMs: 2, verifyCalls: 1, verifyMs: 3, complete: 1 },
      timing: { phase: 'done', candidateIndex: 1, elapsedMs: 5 },
    };
    const options = fixture(`
      process.once('message', () => {
        process.send({ type: 'result', report: ${JSON.stringify(report)} }, () => {
          process.send({ type: 'progress', candidateCount: 1, auditedCount: 1, totalBytes: 10,
            spent: { ...${JSON.stringify(createAuditReport().spent)}, configCalls: 1, configMs: 2, verifyCalls: 1, verifyMs: 3, complete: 0 },
            timing: { phase: 'finalize', candidateIndex: 1, elapsedMs: 5 } });
        });
        setInterval(() => {}, 1000);
      });`);
    const abort = new AbortController();
    const run = startDisableAudit(['probe.js'], { ...options, signal: AbortSignal.any([signal, abort.signal]) });
    onTestFinished(() => run.stop());
    let settled = false;
    void run.result.then(() => { settled = true; }, () => { settled = true; });
    try {
      // IPC preserves send order: this progress follows the complete result.
      await vi.waitFor(() => expect(run.diagnostic()).toContain('verify_calls=1'), { timeout: 10_000 });
      expect(settled).toBe(false);
      abort.abort();
      await expect(run.result).rejects.toThrow(/interrupted/);
    } finally { await run.stop(); }
    expect(run.diagnostic()).toContain(`complete=0 cleanup=${process.platform === 'win32' ? 'tree_command_succeeded' : 'group_signal_sent'}`);
  });
});
