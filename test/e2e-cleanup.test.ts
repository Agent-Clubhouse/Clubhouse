/**
 * Tests for the local-only E2E orphan sweep (`e2e/e2e-cleanup.ts`).
 *
 * The sweep kills processes and deletes directories, so the safety properties
 * matter more than the happy path: it must never kill a process that is not a
 * repo-local Electron instance, and never delete a directory outside the temp
 * root. Both are exercised here against real processes and real directories.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawn, type ChildProcess } from 'child_process';
import { once } from 'node:events';
import { withTestPhaseDiagnostic } from './test-phase-diagnostic';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createProcessTableReader, type ProcessTableResult } from '../e2e/cleanup-process-table';

import {
  isLocalRun,
  recordElectronApp,
  sweepE2EProcesses,
  removeTempDir,
  trackOpenApp,
  untrackOpenApp,
  ELECTRON_DIST_DIR,
  type CleanupPaths,
} from '../e2e/e2e-cleanup';

// The sweep enumerates processes via PowerShell/Get-CimInstance on Windows,
// which alone can take several seconds on a cold CI runner; each test also
// waits up to ~3s for its probe process to appear. The 5s default has been
// flaking on windows-latest.
vi.setConfig({ testTimeout: 30_000 });

// The real Windows CIM query takes ~5s cold and ~1.6s warm, but under runner
// contention it has run past 10s and past 20s. The kill-safety tests assert a
// complete snapshot, so they get a larger owned deadline on win32 with a test
// budget that outlasts it. A retry would not fit: one slow window outlasted 20s.
// The product default (PROCESS_TABLE_DEADLINE_MS) is unchanged.
const SAFETY_QUERY_DEADLINE_MS = process.platform === 'win32' ? 40_000 : undefined;
const SAFETY_TEST_TIMEOUT_MS = process.platform === 'win32' ? 60_000 : 30_000;
const safetyQuery = () => createProcessTableReader({ deadlineMs: SAFETY_QUERY_DEADLINE_MS });

/** Sandbox for state + temp roots, so tests never touch the real ones. */
let sandbox: string;
let paths: CleanupPaths;
const spawned: ChildProcess[] = [];

/**
 * Script every probe process runs: announce on stdout that node has booted and
 * reached user code, then idle. The marker only reaches argv (after `--`).
 */
const READY_SCRIPT = "process.stdout.write('ready\\n'); setTimeout(() => {}, 60000)";

/** Resolves when a probe has printed its ready line; rejects if it exits or fails to spawn first. */
const probeReady = new WeakMap<ChildProcess, Promise<void>>();

/**
 * A long-lived process whose command line contains `marker`.
 *
 * The `--` terminates node's own option parsing, so a marker that looks like a
 * flag (`--user-data-dir=…`) lands in argv instead of making node exit.
 */
function spawnMarked(marker: string): ChildProcess {
  const child = spawn(process.execPath, ['-e', READY_SCRIPT, '--', marker], {
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  spawned.push(child);
  const ready = new Promise<void>((resolve, reject) => {
    child.stdout!.once('data', () => resolve());
    child.once('error', reject);
    child.once('exit', (code, signal) => reject(new Error(`probe exited before it was ready (code ${code}, signal ${signal})`)));
  });
  // Not every test awaits readiness; a later rejection must not surface as unhandled.
  ready.catch(() => undefined);
  probeReady.set(child, ready);
  return child;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** Poll until `predicate` holds or the deadline passes; resolves to whether it held (never throws on timeout). */
async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<boolean> {
  try {
    await vi.waitFor(() => {
      if (!predicate()) throw new Error('condition not met yet');
    }, { timeout: timeoutMs, interval: 50 });
    return true;
  } catch {
    return predicate();
  }
}

/** Assert a process is running, so one that exited on its own cannot look like one the sweep spared. */
function expectRunning(pid: number): void {
  expect(isAlive(pid), `probe process ${pid} exited before the sweep ran`).toBe(true);
}

/**
 * Wait for a probe made by `spawnMarked` to boot node and reach its script (it
 * prints a ready line only then, with its marker already in argv), and assert
 * it is still running — otherwise a process that exited on its own would look
 * identical to one the sweep correctly spared.
 */
async function waitUntilVisible(child: ChildProcess): Promise<void> {
  await probeReady.get(child);
  expectRunning(child.pid!);
}

beforeEach(() => {
  delete process.env.CI;
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-cleanup-test-'));
  paths = {
    stateDir: path.join(sandbox, 'state'),
    tmpDir: path.join(sandbox, 'tmp'),
  };
  fs.mkdirSync(paths.tmpDir!, { recursive: true });
});

afterEach(async () => {
  delete process.env.E2E_LIVE_ORCHESTRATOR;
  vi.restoreAllMocks();
  vi.useRealTimers();
  await Promise.all(spawned.splice(0).map(async (child) => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    child.kill('SIGKILL');
    await exited;
  }));
  fs.rmSync(sandbox, { recursive: true, force: true });
});

describe('post-signal exit proof', () => {
  const pid = 424242;
  const query = async (): Promise<ProcessTableResult> => ({
    ok: true, elapsedMs: 0,
    processes: [{ pid, ppid: 1, command: path.join(ELECTRON_DIST_DIR, 'Electron') }],
  });

  async function fixture() {
    const profile = path.join(paths.tmpDir!, 'clubhouse-e2e-recorded');
    const stray = path.join(paths.tmpDir!, 'clubhouse-e2e-stray');
    fs.mkdirSync(profile);
    fs.mkdirSync(stray);
    recordElectronApp(pid, profile, paths);
    const registry = path.join(paths.stateDir!, 'electron-pids.jsonl');
    return { profile, stray, registry, bytes: await fs.promises.readFile(registry) };
  }

  it.each(['unfinished', 'refused', 'unknown'] as const)('retains all directories and state when termination is %s', async (mode) => {
    vi.useFakeTimers();
    const state = await fixture();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    let signalled = false;
    vi.spyOn(process, 'kill').mockImplementation((target, signal) => {
      if (target !== pid) throw new Error('Unexpected mocked process target');
      if (signal === 0) {
        if (signalled && mode === 'unknown') throw Object.assign(new Error('synthetic unknown liveness'), { code: 'EPERM' });
        return true;
      }
      signalled = true;
      if (mode === 'refused') throw Object.assign(new Error('synthetic signal refusal'), { code: 'EPERM' });
      return true;
    });

    const pending = sweepE2EProcesses(paths, query);
    await vi.runAllTimersAsync();
    const result = await pending;
    const expected = mode === 'unknown' ? 'unknown' : 'live';
    expect(result).toMatchObject({ killed: mode === 'refused' ? 0 : 1, tempDirsRemoved: 0, processExit: expected });
    expect(fs.existsSync(state.profile)).toBe(true);
    expect(fs.existsSync(state.stray)).toBe(true);
    expect(await fs.promises.readFile(state.registry)).toEqual(state.bytes);
    expect(warn).toHaveBeenCalledWith('[e2e cleanup] process exit unconfirmed; sweep/state retained', { state: expected });
  });

  it('retains all directories and state when initial liveness is unknown without querying or signalling', async () => {
    const state = await fixture();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const queryMock = vi.fn(query);
    const signal = vi.spyOn(process, 'kill').mockImplementation((target, requested) => {
      if (target !== pid || requested !== 0) throw new Error('Unexpected mocked process request');
      throw Object.assign(new Error('synthetic unknown liveness'), { code: 'EPERM' });
    });

    expect(await sweepE2EProcesses(paths, queryMock)).toMatchObject({ killed: 0, tempDirsRemoved: 0, processExit: 'unknown' });
    expect(queryMock).not.toHaveBeenCalled();
    expect(signal).toHaveBeenCalledOnce();
    expect(signal).toHaveBeenCalledWith(pid, 0);
    expect(warn).toHaveBeenCalled();
    expect(fs.existsSync(state.profile)).toBe(true);
    expect(fs.existsSync(state.stray)).toBe(true);
    expect(await fs.promises.readFile(state.registry)).toEqual(state.bytes);
  });

  it('waits for observed exit after accepted signals before deleting directories and state', async () => {
    vi.useFakeTimers();
    const state = await fixture();
    let gone = false;
    vi.spyOn(process, 'kill').mockImplementation((target, signal) => {
      if (target !== pid) throw new Error('Unexpected mocked process target');
      if (signal === 0 && gone) throw Object.assign(new Error('synthetic observed exit'), { code: 'ESRCH' });
      return true;
    });

    const pending = sweepE2EProcesses(paths, query);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(fs.existsSync(state.profile)).toBe(true);
      expect(await fs.promises.readFile(state.registry)).toEqual(state.bytes);
      gone = true;
      await vi.runAllTimersAsync();
      expect((await pending).processExit).toBeUndefined();
      expect(fs.existsSync(state.profile)).toBe(false);
      expect(fs.existsSync(state.stray)).toBe(false);
      expect(fs.existsSync(state.registry)).toBe(false);
    } finally {
      gone = true;
      await vi.runAllTimersAsync();
      await pending;
    }
  });

  it('revalidates the exact launch snapshot after waiting for process exit', async () => {
    vi.useFakeTimers();
    const state = await fixture();
    const signal = vi.spyOn(process, 'kill').mockImplementation((target) => {
      if (target !== pid) throw new Error('Unexpected mocked process target');
      return true;
    });
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const pending = sweepE2EProcesses(paths, query);
    await vi.advanceTimersByTimeAsync(0);
    recordElectronApp(pid + 1, undefined, paths);
    const appended = await fs.promises.readFile(state.registry);
    await vi.runAllTimersAsync();
    expect(await pending).toMatchObject({ recordState: 'changed', tempDirsRemoved: 0 });
    expect(fs.existsSync(state.profile)).toBe(true);
    expect(fs.existsSync(state.stray)).toBe(true);
    expect(await fs.promises.readFile(state.registry)).toEqual(appended);
    expect(signal.mock.calls.every(([target]) => target === pid)).toBe(true);
  });
});

// ── The safety gate ──────────────────────────────────────────────────────

describe('kill safety', () => {
  it('does NOT kill a recorded process that is not a repo-local Electron', withTestPhaseDiagnostic('cleanup-safety', async (diagnostic) => {
    // Simulates a stale PID file entry whose PID has been recycled by an
    // unrelated program. Killing it would be the worst-case bug.
    const victim = spawnMarked('/Applications/Clubhouse.app/Contents/MacOS/Clubhouse');
    await diagnostic.step('cleanup.probe-visible', async () => {
      await once(victim, 'spawn');
      expect(isAlive(victim.pid!)).toBe(true);
    });
    await diagnostic.step('cleanup.record', () => recordElectronApp(victim.pid, undefined, paths));

    // Keep a bounded owned query and require a complete real snapshot.
    const query = safetyQuery();
    const result = await diagnostic.step('cleanup.process-table-and-sweep', () => sweepE2EProcesses(paths, query));
    expect(result.processTable).toBe('complete');

    expect(result.killed).toBe(0);
    expect(isAlive(victim.pid!)).toBe(true);
  }), SAFETY_TEST_TIMEOUT_MS);

  it('does NOT kill a process merely because its command line mentions .webpack', async () => {
    // A developer's installed Clubhouse.app runs from app.asar.unpacked/.webpack.
    const victim = spawnMarked('/Applications/Clubhouse.app/Contents/Resources/app.asar.unpacked/.webpack/main/index.js');
    await waitUntilVisible(victim);
    recordElectronApp(victim.pid, undefined, paths);

    const result = await sweepE2EProcesses(paths, safetyQuery());
    expect(result.processTable).toBe('complete');

    expect(isAlive(victim.pid!)).toBe(true);
  }, SAFETY_TEST_TIMEOUT_MS);

  it('does NOT kill a process carrying a --user-data-dir switch', async () => {
    // On a dev machine the only processes with this switch are real apps.
    const victim = spawnMarked('--user-data-dir=/Users/dev/Library/Application Support/Code');
    await waitUntilVisible(victim);
    recordElectronApp(victim.pid, undefined, paths);

    const result = await sweepE2EProcesses(paths, safetyQuery());
    expect(result.processTable).toBe('complete');

    expect(isAlive(victim.pid!)).toBe(true);
  }, SAFETY_TEST_TIMEOUT_MS);

  it('kills a recorded process running from this repo\'s Electron dist', async () => {
    const target = spawnMarked(path.join(ELECTRON_DIST_DIR, 'Electron.app/Contents/MacOS/Electron'));
    await waitUntilVisible(target);
    recordElectronApp(target.pid, undefined, paths);

    const result = await sweepE2EProcesses(paths);

    expect(result.killed).toBeGreaterThan(0);
    expect(await waitFor(() => !isAlive(target.pid!))).toBe(true);
  });

  it('never kills a repo-local Electron that was not recorded', async () => {
    // A developer's own `npm start` uses the same binary. It is not in the
    // recorded set, and nothing is discovered by scanning, so it must survive.
    const devInstance = spawnMarked(path.join(ELECTRON_DIST_DIR, 'Electron.app/Contents/MacOS/Electron'));
    await waitUntilVisible(devInstance);
    // Deliberately not recorded.

    const result = await sweepE2EProcesses(paths);

    expect(result.killed).toBe(0);
    expect(isAlive(devInstance.pid!)).toBe(true);
  });

  it('kills recorded descendants, so Electron helper processes are reaped', async () => {
    // The Electron main process spawns helper children. Only the main process
    // PID is recorded, so the sweep must walk down to the helpers — killing
    // just the root is what left ~300-500MB orphans behind.
    const helperMarker = path.join(ELECTRON_DIST_DIR, 'Electron.app/Contents/Frameworks/Electron Helper.app/Contents/MacOS/Electron Helper');
    // The parent reports the helper's pid only after the helper printed its ready line,
    // so receiving it proves both processes booted and reached user code.
    const parentScript = `
      const { spawn } = require('child_process');
      const child = spawn(process.execPath, ['-e', ${JSON.stringify(READY_SCRIPT)}, '--', ${JSON.stringify(helperMarker)}], { stdio: ['ignore', 'pipe', 'ignore'] });
      child.stdout.once('data', () => console.log(child.pid));
      setTimeout(() => {}, 60000);
    `;
    const parent = spawn(
      process.execPath,
      ['-e', parentScript, '--', path.join(ELECTRON_DIST_DIR, 'Electron.app/Contents/MacOS/Electron')],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    spawned.push(parent);

    const helperPid = await new Promise<number>((resolve, reject) => {
      parent.stdout!.on('data', (chunk) => resolve(Number(String(chunk).trim())));
      parent.on('error', reject);
      setTimeout(() => reject(new Error('helper pid never reported')), 5_000);
    });
    expectRunning(parent.pid!);
    expectRunning(helperPid);

    // Only the parent is recorded — the helper must be found by descent.
    recordElectronApp(parent.pid, undefined, paths);

    await sweepE2EProcesses(paths);

    expect(await waitFor(() => !isAlive(parent.pid!)), 'parent survived').toBe(true);
    expect(await waitFor(() => !isAlive(helperPid)), 'helper survived').toBe(true);
  });

  it('tolerates a recorded PID that is already gone', async () => {
    const child = spawnMarked(path.join(ELECTRON_DIST_DIR, 'Electron.app/Contents/MacOS/Electron'));
    const pid = child.pid!;
    await waitUntilVisible(child);
    process.kill(pid, 'SIGKILL');
    await waitFor(() => !isAlive(pid));
    recordElectronApp(pid, undefined, paths);

    await expect(sweepE2EProcesses(paths)).resolves.toMatchObject({ killed: 0, tempDirsRemoved: 0 });
  });
});

// ── Temp directory safety ────────────────────────────────────────────────

describe('temp directory safety', () => {
  it('removes a clubhouse-e2e-* dir in the temp root', () => {
    const dir = path.join(paths.tmpDir!, 'clubhouse-e2e-abc123');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'Cache'), 'x');

    expect(removeTempDir(dir, paths)).toBe(true);
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('refuses a directory without the clubhouse-e2e- prefix', () => {
    const dir = path.join(paths.tmpDir!, 'important-work');
    fs.mkdirSync(dir, { recursive: true });

    expect(removeTempDir(dir, paths)).toBe(false);
    expect(fs.existsSync(dir)).toBe(true);
  });

  it('refuses a correctly-prefixed directory outside the temp root', () => {
    const outside = path.join(sandbox, 'elsewhere', 'clubhouse-e2e-evil');
    fs.mkdirSync(outside, { recursive: true });

    expect(removeTempDir(outside, paths)).toBe(false);
    expect(fs.existsSync(outside)).toBe(true);
  });

  it('refuses a path that escapes the temp root via ..', () => {
    const escapeTarget = path.join(sandbox, 'clubhouse-e2e-escape');
    fs.mkdirSync(escapeTarget, { recursive: true });
    const traversal = path.join(paths.tmpDir!, '..', 'clubhouse-e2e-escape');

    expect(removeTempDir(traversal, paths)).toBe(false);
    expect(fs.existsSync(escapeTarget)).toBe(true);
  });

  it('sweeps every stray clubhouse-e2e-* dir and reports the count', async () => {
    for (const name of ['clubhouse-e2e-assistant-a', 'clubhouse-e2e-builder-project-b', 'clubhouse-e2e-c']) {
      fs.mkdirSync(path.join(paths.tmpDir!, name), { recursive: true });
    }
    const keep = path.join(paths.tmpDir!, 'unrelated-dir');
    fs.mkdirSync(keep, { recursive: true });

    const result = await sweepE2EProcesses(paths);

    expect(result.tempDirsRemoved).toBe(3);
    expect(fs.existsSync(keep)).toBe(true);
  });
});

// ── CI must be untouched ─────────────────────────────────────────────────

describe('CI is never affected', () => {
  it('reports a non-local run when CI is set', () => {
    process.env.CI = '1';
    expect(isLocalRun()).toBe(false);
  });

  it('records nothing when CI is set', () => {
    process.env.CI = '1';
    recordElectronApp(12345, '/tmp/clubhouse-e2e-x', paths);

    expect(fs.existsSync(path.join(paths.stateDir!, 'electron-pids.jsonl'))).toBe(false);
  });

  it('sweeps nothing when CI is set', async () => {
    const target = spawnMarked(path.join(ELECTRON_DIST_DIR, 'Electron.app/Contents/MacOS/Electron'));
    await waitUntilVisible(target);
    recordElectronApp(target.pid, undefined, paths);
    const strayDir = path.join(paths.tmpDir!, 'clubhouse-e2e-stray');
    fs.mkdirSync(strayDir, { recursive: true });

    process.env.CI = '1';
    const result = await sweepE2EProcesses(paths);

    expect(result).toEqual({ killed: 0, tempDirsRemoved: 0 });
    expect(isAlive(target.pid!)).toBe(true);
    expect(fs.existsSync(strayDir)).toBe(true);
  });

  it('does not track app handles when CI is set', () => {
    process.env.CI = '1';
    let closed = false;
    const app = { close: async () => { closed = true; } };
    trackOpenApp(app);
    untrackOpenApp(app);
    expect(closed).toBe(false);
  });
});

// ── Recording ────────────────────────────────────────────────────────────

describe('PID recording', () => {
  it('carries a launch across process boundaries, so teardown can reap it', async () => {
    // A worker records; global teardown (a different process) reaps. Recording
    // must therefore survive in the state file, not just in memory.
    const target = spawnMarked(path.join(ELECTRON_DIST_DIR, 'Electron.app/Contents/MacOS/Electron'));
    const dir = path.join(paths.tmpDir!, 'clubhouse-e2e-crossproc');
    fs.mkdirSync(dir, { recursive: true });
    await waitUntilVisible(target);

    recordElectronApp(target.pid, dir, paths);
    const result = await sweepE2EProcesses(paths);

    expect(result.killed).toBeGreaterThan(0);
    expect(await waitFor(() => !isAlive(target.pid!))).toBe(true);
    expect(fs.existsSync(dir)).toBe(false);
  });

  it('reaps every launch of a run, not just the most recent', async () => {
    // beforeAll runs once per file, so a full run records many instances.
    const first = spawnMarked(path.join(ELECTRON_DIST_DIR, 'Electron.app/Contents/MacOS/Electron'));
    const second = spawnMarked(path.join(ELECTRON_DIST_DIR, 'Electron.app/Contents/MacOS/Electron'));
    await waitUntilVisible(first);
    await waitUntilVisible(second);

    recordElectronApp(first.pid, undefined, paths);
    recordElectronApp(second.pid, undefined, paths);
    await sweepE2EProcesses(paths);

    expect(await waitFor(() => !isAlive(first.pid!)), 'first survived').toBe(true);
    expect(await waitFor(() => !isAlive(second.pid!)), 'second survived').toBe(true);
  });

  it('ignores an undefined pid', () => {
    recordElectronApp(undefined, '/tmp/clubhouse-e2e-a', paths);
    expect(fs.existsSync(path.join(paths.stateDir!, 'electron-pids.jsonl'))).toBe(false);
  });

  it('clears the state file after a sweep, so the next run starts clean', async () => {
    recordElectronApp(999999, undefined, paths);
    await sweepE2EProcesses(paths);
    expect(fs.existsSync(path.join(paths.stateDir!, 'electron-pids.jsonl'))).toBe(false);
  });

  it('removes the userDataDir recorded for a launch', async () => {
    const dir = path.join(paths.tmpDir!, 'clubhouse-e2e-recorded');
    fs.mkdirSync(dir, { recursive: true });
    recordElectronApp(999999, dir, paths);

    await sweepE2EProcesses(paths);

    expect(fs.existsSync(dir)).toBe(false);
  });

  it('survives a corrupt state file', async () => {
    fs.mkdirSync(paths.stateDir!, { recursive: true });
    fs.writeFileSync(path.join(paths.stateDir!, 'electron-pids.jsonl'), 'not json\n{"pid":\n', 'utf-8');

    await expect(sweepE2EProcesses(paths)).resolves.toMatchObject({ killed: 0, tempDirsRemoved: 0 });
  });

  it('returns zeroes when there is nothing to clean', async () => {
    expect(await sweepE2EProcesses(paths)).toEqual({ killed: 0, tempDirsRemoved: 0 });
  });
});
