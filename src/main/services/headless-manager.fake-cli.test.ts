import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// Real child processes, real files, real headless-manager (#2813). Only the
// sweep and kill timers are faked, so each case doesn't wait 30 seconds.
// This proves how the app responds to each CLI behaviour, not what a real CLI does.

const hoisted = vi.hoisted(() => ({
  userData: { dir: '' },
  sent: [] as Array<{ channel: string; args: unknown[] }>,
}));

vi.mock('electron', () => ({
  app: { getPath: () => hoisted.userData.dir },
  BrowserWindow: {
    getAllWindows: () => [{
      isDestroyed: () => false,
      webContents: { send: (channel: string, ...args: unknown[]) => hoisted.sent.push({ channel, args }) },
    }],
  },
}));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./annex-event-bus', () => ({ emitHookEvent: vi.fn(), emitPtyExit: vi.fn() }));
vi.mock('./pty-manager', () => ({ validateSpawnCwd: vi.fn(async () => undefined) }));
vi.mock('../telemetry/agent-telemetry', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../telemetry/agent-telemetry')>()),
  agentKillStage: vi.fn(),
}));

import { createAntigravityHeadlessNormalizer } from '../orchestrators/antigravity/headless';
import { BACKGROUND_TREE_CLEANUP_ERROR } from '../orchestrators/adapters/structured-spawn';
import { IPC } from '../../shared/ipc-channels';
import { summarizeHeadlessTranscript } from '../../shared/headless-transcript';
import { TimelineBuilder } from '../../renderer/features/agents/states/timeline';
import { agentKillStage } from '../telemetry/agent-telemetry';
import { appLog } from './log-service';
import { onAppEvent, resetAppEventBus, type AppEvent } from './app-event-bus';
import { _internal, isHeadless, kill, readTranscript, spawnHeadless, startStaleSweep, stopStaleSweep } from './headless-manager';

const FAKE_CLI = path.join(__dirname, '__fixtures__', 'fake-headless-cli.mjs');
const AGENT = 'fake-cli-agent';
const SWEEP_MS = 30_000;
const KILL_ESCALATION_MS = 5_000;
const POLL_MS = 10;
const WAIT_POLLS = 400;

const realSetTimeout = globalThis.setTimeout;
const realSleep = (ms: number) => new Promise((resolve) => realSetTimeout(resolve, ms));

async function until(condition: () => boolean, what: string): Promise<void> {
  for (let polls = 0; !condition(); polls++) {
    if (polls >= WAIT_POLLS) throw new Error(`Timed out waiting for ${what}`);
    await realSleep(POLL_MS);
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function exits(): unknown[][] {
  return hoisted.sent.filter((m) => m.channel === IPC.PTY.EXIT).map((m) => m.args);
}

function hookKinds(): string[] {
  return hoisted.sent
    .filter((m) => m.channel === IPC.AGENT.HOOK_EVENT)
    .map((m) => (m.args[1] as { kind: string }).kind);
}

function logLines(message: string): Array<Record<string, unknown>> {
  return vi.mocked(appLog).mock.calls
    .filter((call) => call[0] === 'core:headless' && call[2] === message)
    .map((call) => (call[3]?.meta ?? {}) as Record<string, unknown>);
}

function cliPid(): number {
  return logLines('Process spawned')[0].pid as number;
}

/** The run's transcript as the renderer reads it after the exit broadcast, to build the summary. */
async function transcriptEvents(): Promise<unknown[]> {
  return ((await readTranscript(AGENT)) ?? '').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

describe('headless-manager with a fake CLI (#2813)', () => {
  let holderPidFile: string;
  const spawnedPids: number[] = [];
  const onExit = vi.fn();
  let appEvents: AppEvent[];

  const start = (mode: string) => spawnHeadless(
    AGENT, hoisted.userData.dir, process.execPath, [FAKE_CLI, mode, holderPidFile], undefined, 'stream-json', onExit,
  );
  const holderPid = () => Number(fs.readFileSync(holderPidFile, 'utf-8'));
  const holderStarted = () => fs.existsSync(holderPidFile) && fs.readFileSync(holderPidFile, 'utf-8') !== '';

  beforeEach(() => {
    resetAppEventBus();
    appEvents = [];
    onAppEvent((event) => appEvents.push(event));
    hoisted.userData.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'clubhouse-fake-cli-'));
    hoisted.sent.length = 0;
    holderPidFile = path.join(hoisted.userData.dir, 'holder.pid');
    vi.mocked(appLog).mockClear();
    onExit.mockClear();
    vi.mocked(agentKillStage).mockClear();
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'Date'] });
    startStaleSweep();
  });

  afterEach(async () => {
    stopStaleSweep();
    if (holderStarted()) spawnedPids.push(holderPid());
    if (logLines('Process spawned').length) spawnedPids.push(cliPid());
    for (const pid of spawnedPids.splice(0)) {
      try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
    }
    // Everything is dead now, so close fires and ends the session.
    await until(() => !isHeadless(AGENT), 'the session to end');
    vi.useRealTimers();
    resetAppEventBus();
    fs.rmSync(hoisted.userData.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  const startAgy = (mode: string) => spawnHeadless(
    AGENT, hoisted.userData.dir, process.execPath, [FAKE_CLI, mode, holderPidFile], undefined, 'stream-json', onExit,
    undefined, createAntigravityHeadlessNormalizer, undefined, undefined,
    { provider: 'antigravity-cli', processGroup: true, requireSuccessfulResult: true },
  );

  it.each([
    ['agy-exit', 'completed'], ['agy-error', 'failed'], ['agy-nonzero', 'failed'], ['agy-soft-deny', 'failed'], ['agy-no-result', 'failed'],
  ])('maps %s into the existing run outcome %s', async (mode, outcome) => {
    await startAgy(mode);
    await until(() => exits().length === 1, 'agy exit');
    expect(appEvents.filter((event) => event.type === 'turn.ended')).toMatchObject([{ outcome }]);
    const events = await transcriptEvents();
    expect(events.some((event) => (event as { type?: string }).type === 'result')).toBe(true);
  });

  it.runIf(process.platform !== 'win32')('cancellation kills agy and its child even when the child ignores SIGTERM', async () => {
    await startAgy('agy-tree');
    await until(holderStarted, 'agy descendant ready');
    const parent = cliPid();
    const descendant = holderPid();
    expect(isAlive(parent)).toBe(true);
    expect(isAlive(descendant)).toBe(true);
    kill(AGENT);
    await until(() => !isAlive(parent) && !isAlive(descendant), 'the whole agy process group to stop');
    await until(() => exits().length === 1, 'the cancelled run to close');
    expect(appEvents.filter((event) => event.type === 'turn.ended')).toMatchObject([{ outcome: 'interrupted' }]);
  });

  it.runIf(process.platform === 'win32')('Windows cleans a live descendant after the agy root exits with inherited pipes open', async () => {
    // Real Windows process timestamps are required for the PID-reuse fence.
    stopStaleSweep();
    vi.useRealTimers();
    await startAgy('agy-exit-tree');
    await expect.poll(holderStarted, { timeout: 15_000 }).toBe(true);
    const parent = cliPid();
    const descendant = holderPid();
    await expect.poll(() => isAlive(parent), { timeout: 15_000 }).toBe(false);
    await expect.poll(() => isAlive(descendant), { timeout: 20_000 }).toBe(false);
    await expect.poll(() => exits().length, { timeout: 15_000 }).toBe(1);
    expect(appEvents.filter((event) => event.type === 'turn.ended')).toMatchObject([{ outcome: 'completed' }]);
    expect(logLines('Process error')).toEqual([]);
  }, 60_000); // real fake agy CLI and descendant on Windows; the polls alone allow 15s, 15s, 20s and 15s

  it.runIf(process.platform === 'win32')('Windows never silently succeeds with an unlinked grandchild after its intermediary exits', async () => {
    stopStaleSweep();
    vi.useRealTimers();
    await startAgy('agy-orphan-grandchild');
    await expect.poll(holderStarted, { timeout: 15_000 }).toBe(true);
    const descendant = holderPid();
    await expect.poll(() => exits().length, { timeout: 20_000 }).toBe(1);
    if (isAlive(descendant)) {
      expect(appEvents.filter((event) => event.type === 'turn.ended')).toMatchObject([{ outcome: 'failed' }]);
      expect(logLines('Process error')).toMatchObject([{ error: BACKGROUND_TREE_CLEANUP_ERROR }]);
    }
  }, 60_000); // real fake agy CLI and grandchild on Windows; the polls alone allow 15s and 20s

  it('a normal exit reports at once, with the summary', async () => {
    await start('exit');
    await until(() => exits().length === 1, 'the exit broadcast');

    expect(exits()[0].slice(0, 2)).toEqual([AGENT, 0]);
    expect(isHeadless(AGENT)).toBe(false);
    expect(hookKinds()).toContain('stop');
    // Read straight after the exit, as the renderer does: the transcript is complete.
    const events = await transcriptEvents();
    expect(events).toHaveLength(2);
    expect(summarizeHeadlessTranscript(events).summary).toBe('all done');
    expect(appEvents.filter((event) => event.type === 'turn.ended')).toMatchObject([{ via: 'headless', outcome: 'completed' }]);
  });

  it('a summary read straight after a fast exit waits for the transcript to be written (#4086)', async () => {
    // Hold every transcript write, so the run exits before its file is complete.
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const proto = fs.WriteStream.prototype as unknown as Record<'_write' | '_writev', (...args: unknown[]) => void>;
    for (const method of ['_write', '_writev'] as const) {
      const real = proto[method];
      if (typeof real !== 'function') continue;
      vi.spyOn(proto, method).mockImplementation(function (this: unknown, ...args: unknown[]) { void held.then(() => real.apply(this, args)); });
    }
    try {
      await start('exit');
      await until(() => exits().length === 1, 'the exit broadcast');
      let settled = false;
      const reading = transcriptEvents().finally(() => { settled = true; });
      for (let i = 0; i < 20 && !settled; i++) await new Promise((resolve) => setImmediate(resolve));
      expect(settled).toBe(false);
      release();
      const events = await reading;
      expect(events).toHaveLength(2);
      expect(summarizeHeadlessTranscript(events).summary).toBe('all done');
    } finally {
      release();
      vi.mocked(proto._write).mockRestore?.();
      if (vi.isMockFunction(proto._writev)) vi.mocked(proto._writev).mockRestore();
    }
  });

  // Case (a). What the app does today; whether to act on a `result` is an open choice, see #2813.
  it('a result followed by a live process stays a live run until it is stopped', async () => {
    await start('result-then-linger');
    await until(() => hookKinds().includes('stop'), 'the stop hook');

    vi.advanceTimersByTime(SWEEP_MS * 4);

    expect(isHeadless(AGENT)).toBe(true);
    expect(exits()).toEqual([]);
    expect(onExit).not.toHaveBeenCalled();
    expect(appEvents.filter((event) => event.type === 'turn.ended')).toHaveLength(0);
    expect(isAlive(cliPid())).toBe(true);
    expect(logLines('Headless run still live and quiet').at(-1)).toMatchObject({
      pid: cliPid(),
      resultSeen: true,
      rawEventTypes: { assistant: 1, result: 1 },
    });

    kill(AGENT);
    await until(() => exits().length === 1, 'the exit broadcast');
    expect(exits()[0][1]).toBe(128 + os.constants.signals.SIGTERM);
    expect(appEvents.filter((event) => event.type === 'turn.ended')).toMatchObject([{ outcome: 'interrupted' }]);
  });

  // Case (c).
  it('Copilot-shaped events: the exit reports at once, but nothing is understood', async () => {
    await start('copilot-exit');
    await until(() => exits().length === 1, 'the exit broadcast');

    expect(exits()[0].slice(0, 2)).toEqual([AGENT, 0]);
    expect(hookKinds()).toEqual([]);

    const events = await transcriptEvents();
    expect(events).toHaveLength(7);
    const summary = summarizeHeadlessTranscript(events);
    expect(summary.summary).toBeNull();
    expect(summary.toolCalls).toBe(0);
    expect(summary.filesModified).toEqual([]);

    const timeline = new TimelineBuilder();
    timeline.push(events as never);
    expect(timeline.steps).toEqual([]);
    expect(timeline.totals.summary).toBeNull();
    expect(timeline.eventCount).toBe(7);

    expect(logLines('Process exited')[0]).toMatchObject({
      resultSeen: false,
      rawEventTypes: { 'assistant.message': 1, 'session.shutdown': 1 },
    });
  });

  // Real processes, Windows only: a `.cmd` shim that isn't an npm node shim runs
  // under cmd.exe, and stopping the run must stop the CLI under it too (#3160).
  describe.runIf(process.platform === 'win32')('a CLI behind a .cmd shim', () => {
    it('a stop ends the CLI under cmd.exe, not just cmd.exe, and reports a stop', async () => {
      const dir = hoisted.userData.dir;
      const pidFile = path.join(dir, 'shim-cli.pid');
      const cli = path.join(dir, 'shim-cli.js');
      fs.writeFileSync(cli, `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000);`);
      // An absolute node path and no %*: resolveNodeShim can't read it, so it runs through cmd.exe.
      const shim = path.join(dir, 'shim-cli.cmd');
      fs.writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${cli}"\r\n`);

      await spawnHeadless(AGENT, dir, shim, [], undefined, 'stream-json', onExit);
      // The file exists a moment before the pid is in it.
      const shimCliPid = () => { try { return Number(fs.readFileSync(pidFile, 'utf-8')) || 0; } catch { return 0; } };
      await until(() => shimCliPid() > 0, 'the CLI under cmd.exe');
      const pid = shimCliPid();
      // Cleaned up even if the stop below fails, so the run can end.
      spawnedPids.push(pid);
      expect(pid).not.toBe(cliPid()); // the CLI is cmd.exe's child, not ours

      kill(AGENT);
      await until(() => !isAlive(pid), 'the CLI under cmd.exe to die');
      await until(() => exits().length === 1, 'the exit broadcast');
      expect(exits()[0][1]).toBe(128 + os.constants.signals.SIGTERM);
    });
  });

  // The children below hold an inherited pipe open; Windows handle inheritance differs.
  describe.skipIf(process.platform === 'win32')('a child holds stdout open', () => {
    // Case (b).
    it('an exit is missed by close and recovered by the next sweep, once', async () => {
      await start('exit-child-holds-stdout');
      const proc = _internal.sessions.get(AGENT)!.process;
      const exited = vi.fn();
      const closed = vi.fn();
      proc.on('exit', exited);
      proc.on('close', closed);
      await until(holderStarted, 'the holder');
      await until(() => exited.mock.calls.length === 1, 'Node to observe the CLI exit');
      expect(exited).toHaveBeenCalledExactlyOnceWith(0, null);
      expect(proc.exitCode).toBe(0);

      expect(isHeadless(AGENT)).toBe(true);
      expect(exits()).toEqual([]);
      expect(closed).not.toHaveBeenCalled();

      vi.advanceTimersByTime(SWEEP_MS - 1);
      expect(isHeadless(AGENT)).toBe(true);
      expect(exits()).toEqual([]);
      expect(onExit).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(isHeadless(AGENT)).toBe(false);
      expect(exits().map((e) => e[1])).toEqual([0]);
      expect(onExit).toHaveBeenCalledTimes(1);

      // The holder ends, so close finally fires. The run has already been reported.
      process.kill(holderPid(), 'SIGKILL');
      await until(() => closed.mock.calls.length === 1, 'the late child close event');
      expect(closed).toHaveBeenCalledExactlyOnceWith(0, null);
      expect(exits()).toHaveLength(1);
      expect(onExit).toHaveBeenCalledTimes(1);
      expect(appEvents.filter((event) => event.type === 'turn.ended')).toHaveLength(1);
    });

    it('a CLI killed by a signal is recovered by the sweep too', async () => {
      await start('linger-child-holds-stdout');
      await until(holderStarted, 'the holder');

      kill(AGENT);
      await until(() => !isAlive(cliPid()), 'the CLI to die');
      await realSleep(100);
      expect(exits()).toEqual([]);

      // The kill timer fires on a process that is already gone: nothing to escalate.
      vi.advanceTimersByTime(KILL_ESCALATION_MS);
      expect(logLines('Failed to kill headless process')).toEqual([]);
      expect(agentKillStage).not.toHaveBeenCalledWith(AGENT, 'sigkill');

      vi.advanceTimersByTime(SWEEP_MS);
      expect(isHeadless(AGENT)).toBe(false);
      expect(exits().map((e) => e[1])).toEqual([128 + os.constants.signals.SIGTERM]);
    });

    it('a CLI that needed SIGKILL still reports its exit', async () => {
      await start('ignore-sigterm-child-holds-stdout');
      const proc = _internal.sessions.get(AGENT)!.process;
      const startedAt = Date.now();
      const exited = vi.fn(() => Date.now());
      const closed = vi.fn();
      proc.on('exit', exited);
      proc.on('close', closed);
      await until(holderStarted, 'the holder');

      kill(AGENT);
      await realSleep(100);
      expect(isAlive(cliPid())).toBe(true);

      vi.advanceTimersByTime(KILL_ESCALATION_MS);
      expect(agentKillStage).toHaveBeenCalledWith(AGENT, 'sigkill');
      await until(() => exited.mock.calls.length === 1, 'Node to observe the SIGKILL exit');
      expect(exited).toHaveBeenCalledExactlyOnceWith(null, 'SIGKILL');
      expect(exited.mock.results[0].value).toBe(startedAt + KILL_ESCALATION_MS);
      expect(proc.signalCode).toBe('SIGKILL');
      expect(proc.exitCode).toBeNull();
      expect(closed).not.toHaveBeenCalled();

      // SIGKILL's real exit is observed at fake T=5s. The sweep at T=30s
      // sees only 25s of grace and must leave the session tracked.
      vi.advanceTimersByTime(SWEEP_MS - KILL_ESCALATION_MS);
      expect(exits()).toEqual([]);
      expect(onExit).not.toHaveBeenCalled();
      expect(isHeadless(AGENT)).toBe(true);
      expect(closed).not.toHaveBeenCalled();

      // T=60s is the next sweep, after a full drain grace. A held pipe
      // cannot postpone exit reporting beyond that eligible sweep.
      vi.advanceTimersByTime(SWEEP_MS);
      expect(exits().map((e) => e[1])).toEqual([128 + os.constants.signals.SIGKILL]);
      expect(isHeadless(AGENT)).toBe(false);
      expect(onExit).toHaveBeenCalledTimes(1);
      process.kill(holderPid(), 'SIGKILL');
      await until(() => closed.mock.calls.length === 1, 'the late SIGKILL child close event');
      expect(closed).toHaveBeenCalledExactlyOnceWith(null, 'SIGKILL');
      expect(exits()).toHaveLength(1);
      expect(onExit).toHaveBeenCalledTimes(1);
    });
  });
});
