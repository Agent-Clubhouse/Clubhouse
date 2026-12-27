// The process boundary the webpack chunk guards run behind (#4725). Small
// stand-in CLIs; the real builds run in the guards' own tests.
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDir } from '../test/temp-dir';
import { runChunkGuardCli, runChunkGuardProcess } from './run-chunk-guard-cli';

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(removeTestTempDir)); });

/** A folder holding `guard.mjs` with these lines, to run as the CLI's cwd. */
function standIn(...lines: string[]): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'chunk-guard-cli-test-'));
  dirs.push(dir);
  writeFileSync(path.join(dir, 'guard.mjs'), [
    "import { spawn } from 'node:child_process';",
    "import { renameSync, writeFileSync } from 'node:fs';",
    "import { tmpdir } from 'node:os';",
    "import path from 'node:path';",
    ...lines,
  ].join('\n'));
  return dir;
}

// Stand-ins that are meant to be stopped still exit by themselves, so a broken
// stop fails the test without leaving processes behind. Longer than any wait here.
const LINGER = 'setTimeout(() => {}, 60_000)';
const IDLE = `['-e', '${LINGER}']`;

async function expectGone(pid: number): Promise<void> {
  await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 10_000 });
}

describe('runChunkGuardCli', () => {
  it('returns the report from an uninstrumented process with its own temp folder', async () => {
    const dir = standIn(
      "writeFileSync(path.join(tmpdir(), 'bundle.js'), '');",
      "console.log('a build notice');",
      'console.log(JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd(),',
      '  coverage: process.env.NODE_V8_COVERAGE ?? null, scratch: { dir: tmpdir() } }, null, 2));',
    );
    const report = await runChunkGuardCli<{ args: string[]; cwd: string; coverage: string | null; scratch: { dir: string } }>(
      'guard.mjs',
      { cwd: dir, env: { ...process.env, NODE_V8_COVERAGE: path.join(dir, 'coverage') } },
    );

    expect(report.args).toEqual(['--json']);
    expect(realpathSync.native(report.cwd)).toBe(realpathSync.native(dir));
    expect(report.coverage).toBeNull();
    expect(path.basename(report.scratch.dir)).toMatch(/^clubhouse-chunk-guard-/);
    expect(existsSync(report.scratch.dir)).toBe(false);
  });

  it('rejects a failing guard with its stderr, and removes its output', async () => {
    const dir = standIn(
      "writeFileSync('scratch.txt', tmpdir());",
      "console.log('{}');",
      "console.error('::error::planted violation');",
      'process.exitCode = 1;',
    );

    await expect(runChunkGuardCli('guard.mjs', { cwd: dir }))
      .rejects.toThrow(/guard\.mjs exited with code 1[\s\S]*::error::planted violation/);
    expect(existsSync(readFileSync(path.join(dir, 'scratch.txt'), 'utf8'))).toBe(false);
  });

  it.runIf(process.platform === 'darwin').each(['gone', 'present'])('requires ESRCH after a teardown EPERM (group %s)', async status => {
    const dir = standIn("writeFileSync('pid', String(process.pid));", 'console.log(JSON.stringify({ pid: process.pid }));');
    const kill = process.kill.bind(process);
    const file = path.join(dir, 'pid');
    let probes = 0;
    const probe = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (signal === 0 && existsSync(file) && pid === -Number(readFileSync(file, 'utf8'))) {
        if (++probes === 1) throw Object.assign(new Error('group still exiting'), { code: 'EPERM' });
        if (status === 'present') return true;
      }
      return kill(pid, signal);
    });
    try {
      const report = runChunkGuardCli<{ pid: number }>('guard.mjs', { cwd: dir });
      if (status === 'present') await expect(report).rejects.toThrow('group still exiting');
      else expect(await report).toEqual({ pid: Number(readFileSync(file, 'utf8')) });
      expect(probes).toBe(2);
    } finally {
      probe.mockRestore();
    }
  });

  it.skipIf(process.platform === 'win32')('retains the child diagnostic and removes scratch when the group join also fails', async () => {
    const dir = standIn(
      "writeFileSync('state.json', JSON.stringify({ pid: process.pid, scratch: tmpdir() }));",
      "console.error('planted compiler failure');",
      'process.exitCode = 1;',
    );
    const kill = process.kill.bind(process);
    const probe = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (signal === 0 && existsSync(path.join(dir, 'state.json'))) {
        const state = JSON.parse(readFileSync(path.join(dir, 'state.json'), 'utf8')) as { pid: number };
        if (pid === -state.pid) throw Object.assign(new Error('join permission denied'), { code: 'EPERM' });
      }
      return kill(pid, signal);
    });
    try {
      await expect(runChunkGuardCli('guard.mjs', { cwd: dir }))
        .rejects.toThrow(/join permission denied; child exit 1[\s\S]*planted compiler failure/);
      const state = JSON.parse(readFileSync(path.join(dir, 'state.json'), 'utf8')) as { scratch: string };
      expect(existsSync(state.scratch)).toBe(false);
    } finally {
      probe.mockRestore();
    }
  });

  it.each(['', "console.log('built');"])('rejects a zero exit without a report (%j)', async line => {
    await expect(runChunkGuardCli('guard.mjs', { cwd: standIn(line) })).rejects.toThrow(/printed no JSON report/);
  });

  it('stops a build that outlives its deadline', async () => {
    const dir = standIn(`${LINGER};`);

    await expect(runChunkGuardCli('guard.mjs', { cwd: dir, timeoutMs: 200 })).rejects.toThrow(/timed out after 200 ms/);
  });

  it('stops the whole process tree and removes its output when aborted', async () => {
    const dir = standIn(
      `const worker = spawn(process.execPath, ${IDLE}, { stdio: 'inherit' });`,
      "worker.once('spawn', () => {",
      "  writeFileSync(path.join(tmpdir(), 'bundle.js'), '');",
      "  writeFileSync('started.tmp', JSON.stringify({ pids: [process.pid, worker.pid], scratch: tmpdir() }));",
      "  renameSync('started.tmp', 'started.json');",
      '});',
      `${LINGER};`,
    );
    const started = path.join(dir, 'started.json');
    const abort = new AbortController();
    const rejected = expect(runChunkGuardCli('guard.mjs', { cwd: dir, signal: abort.signal })).rejects.toThrow(/was aborted/);
    try {
      await vi.waitFor(() => expect(existsSync(started)).toBe(true), { timeout: 20_000 });
    } finally {
      abort.abort(); // also stops the stand-in if it never reported
    }
    await rejected;
    const { pids, scratch } = JSON.parse(readFileSync(started, 'utf8')) as { pids: number[]; scratch: string };

    for (const pid of pids) await expectGone(pid);
    expect(existsSync(scratch)).toBe(false);
  }, 30_000); // two Node processes start before the abort, slow on a loaded Windows runner

  // Windows can't walk the tree of a CLI that has already exited.
  it.skipIf(process.platform === 'win32')('stops a worker left behind by a CLI that exited', async () => {
    const dir = standIn(
      `const worker = spawn(process.execPath, ${IDLE}, { stdio: 'inherit' });`,
      'worker.unref();',
      'console.log(JSON.stringify({ worker: worker.pid }, null, 2));',
    );

    const { worker } = await runChunkGuardCli<{ worker: number }>('guard.mjs', { cwd: dir });

    await expectGone(worker);
  });
});

// Real POSIX processes, not command shims. The worker acknowledges readiness
// only after installing its TERM handler; cancellation happens after that ack.
describe.skipIf(process.platform === 'win32')('shared preparation process group', () => {
  it.each(['exit-first', 'abort', 'timeout', 'escalate'] as const)('joins a TERM-ignoring descendant after %s before removing scratch', async mode => {
    const worker = `
      process.on('SIGTERM', () => {});
      process.send('ready');
      setTimeout(() => process.exit(0), 25_000);
    `;
    const dir = standIn(
      ...(mode === 'escalate' ? ["process.on('SIGTERM', () => {});"] : []),
      `const worker = spawn(process.execPath, ['-e', ${JSON.stringify(worker)}], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });`,
      "worker.once('message', () => {",
      "  writeFileSync(path.join(tmpdir(), 'bundle.js'), 'owned output');",
      "  writeFileSync('ready.tmp', JSON.stringify({ pids: [process.pid, worker.pid], scratch: tmpdir() }));",
      "  renameSync('ready.tmp', 'ready.json');",
      ...(mode === 'exit-first' ? ['  process.exit(0);'] : []),
      '});',
      LINGER,
    );
    const abort = new AbortController();
    // Give both Node processes time to start before the real deadline. Only
    // this case waits for it; the abort case is driven by the readiness barrier.
    const result = runChunkGuardProcess('guard.mjs', [], { cwd: dir, signal: abort.signal, timeoutMs: 10_000 });
    const outcome = mode === 'exit-first'
      ? expect(result).resolves.toHaveProperty('stdout')
      : expect(result).rejects.toThrow(mode !== 'timeout' ? 'was aborted' : 'timed out after 10000 ms');
    let state: { pids: number[]; scratch: string } | undefined;
    try {
      await vi.waitFor(() => {
        state = JSON.parse(readFileSync(path.join(dir, 'ready.json'), 'utf8'));
        expect(state?.pids).toHaveLength(2);
      }, { timeout: 8_000 });
      if (mode === 'abort' || mode === 'escalate') abort.abort();
      await outcome;
      // No eventual-wait assertion here: the supervisor must already have
      // joined the group before resolving/rejecting and deleting its scratch.
      for (const pid of state!.pids) expect(() => process.kill(pid, 0)).toThrow();
      expect(existsSync(state!.scratch)).toBe(false);
    } finally {
      abort.abort();
      await result.catch(() => {});
    }
  }, 30_000); // real 10 s deadline, readiness barrier and bounded group join on a loaded runner
});
