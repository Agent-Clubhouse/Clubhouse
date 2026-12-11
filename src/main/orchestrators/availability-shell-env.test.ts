/**
 * #5511: the CLI availability checks read the login-shell environment without
 * blocking the main process. A slow login shell (a script that sleeps) stands
 * in for a real one, and fake CLIs answer `--version`, so no real CLI runs. It
 * also answers the `which` lookup for a CLI that isn't installed.
 * While the checks run, a timer must keep firing: on a blocked main process,
 * IPC replies stall the same way.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('../services/log-service', () => ({ appLog: vi.fn() }));

// Long enough that a blocked main stands out from a loaded CI runner's own pauses (bound: half of it).
const SHELL_DELAY_MS = 1000;
let dir: string;
let saved: { shell?: string; binaries?: string };

function script(name: string, body: string): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return file;
}

/** The longest gap between ticks of a 10 ms timer while `work` runs. */
async function longestStall<T>(work: () => Promise<T>): Promise<{ result: T; stallMs: number }> {
  let last = Date.now();
  let stallMs = 0;
  const timer = setInterval(() => {
    const now = Date.now();
    stallMs = Math.max(stallMs, now - last);
    last = now;
  }, 10);
  try {
    const result = await work();
    stallMs = Math.max(stallMs, Date.now() - last);
    return { result, stallMs };
  } finally {
    clearInterval(timer);
  }
}

describe.skipIf(process.platform === 'win32')('availability checks read the login shell without blocking main (#5511)', () => {
  beforeEach(() => {
    vi.resetModules();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ch-5511-'));
    saved = { shell: process.env.SHELL, binaries: process.env.CLUBHOUSE_TEST_CLI_BINARIES };
    // Each read of the login shell is counted, then answers after a delay with a marker variable.
    process.env.SHELL = script('slow-shell', `echo read >> "${path.join(dir, 'reads')}"\nsleep ${SHELL_DELAY_MS / 1000}\necho SLOW_SHELL_MARK=1\nexec /usr/bin/env`);
    process.env.CLUBHOUSE_TEST_CLI_BINARIES = JSON.stringify({
      'codex-cli': script('codex', 'echo "codex-cli 0.0.1"'),
      'antigravity-cli': script('agy', 'echo "1.0.0"'),
      'claude-code': script('claude', 'echo "1.0.0"'),
    });
  });

  afterEach(() => {
    if (saved.shell === undefined) delete process.env.SHELL; else process.env.SHELL = saved.shell;
    if (saved.binaries === undefined) delete process.env.CLUBHOUSE_TEST_CLI_BINARIES; else process.env.CLUBHOUSE_TEST_CLI_BINARIES = saved.binaries;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const reads = () => (fs.existsSync(path.join(dir, 'reads')) ? fs.readFileSync(path.join(dir, 'reads'), 'utf8').trim().split('\n').length : 0);

  it('Codex and Antigravity checks at start-up keep main responsive and share one shell read', async () => {
    const shell = await import('../util/shell');
    const { CodexCliProvider } = await import('./codex-cli-provider');
    const { AntigravityCliProvider } = await import('./antigravity-cli-provider');
    // Start-up: the pre-warm is still reading when the checks run.
    shell.preWarmShellEnvironment();

    const { result, stallMs } = await longestStall(() => Promise.all([
      new CodexCliProvider().checkAvailability(),
      new AntigravityCliProvider().checkAvailability(),
    ]));

    expect(result.map((r) => r.available)).toEqual([true, true]);
    expect(stallMs).toBeLessThan(SHELL_DELAY_MS / 2);
    // The pre-warm and both checks' refreshes are one read.
    expect(reads()).toBe(1);
    expect(shell.getShellEnvironment().SLOW_SHELL_MARK).toBe('1');
  });

  it('a check picks up a variable added after launch, and a start waiting on it gets the new environment', async () => {
    const shell = await import('../util/shell');
    const { CodexCliProvider } = await import('./codex-cli-provider');
    shell.preWarmShellEnvironment();
    await shell.loadShellEnvironment();
    const before = shell.getShellEnvironment();
    expect(reads()).toBe(1);

    // The profile changes after launch.
    fs.writeFileSync(process.env.SHELL!, `#!/bin/sh\nsleep ${SHELL_DELAY_MS / 1000}\necho ADDED_LATER=yes\nexec /usr/bin/env\n`, { mode: 0o755 });
    const check = new CodexCliProvider().checkAvailability();
    // While the check reads, the old, complete environment stays in use: nothing sees a partial one.
    expect(shell.getShellEnvironment()).toBe(before);
    // An agent start waits for the read instead of taking the old environment or blocking.
    const waiting = shell.waitForShellEnvironment();
    expect(waiting).not.toBeNull();
    const { stallMs } = await longestStall(async () => { await waiting; await check; });

    expect(stallMs).toBeLessThan(SHELL_DELAY_MS / 2);
    expect(shell.getShellEnvironment().ADDED_LATER).toBe('yes');
  });

  it('a base provider check waits for the pre-warm, so its binary lookup never runs the shell itself', async () => {
    const shell = await import('../util/shell');
    const { ClaudeCodeProvider } = await import('./claude-code-provider');
    shell.preWarmShellEnvironment();

    const { result, stallMs } = await longestStall(() => new ClaudeCodeProvider().checkAvailability());

    expect(result.available).toBe(true);
    expect(stallMs).toBeLessThan(SHELL_DELAY_MS / 2);
    // The lookup ran with the environment loaded, from the pre-warm's one read.
    expect(shell.isShellEnvironmentCached()).toBe(true);
    expect(reads()).toBe(1);
  });

  it('a CLI that is not installed is looked up with a slow login-shell `which` without stalling main', async () => {
    const shell = await import('../util/shell');
    const { ClaudeCodeProvider } = await import('./claude-code-provider');
    // Not on a well-known path or PATH, and no test override: the lookup falls through to `which`.
    class MissingCliProvider extends ClaudeCodeProvider {
      protected readonly binaryNames = ['ch-5511-not-installed-cli'];
      protected getExtraBinaryPaths(): string[] { return []; }
    }
    delete process.env.CLUBHOUSE_TEST_CLI_BINARIES;
    shell.preWarmShellEnvironment();
    await shell.loadShellEnvironment();
    expect(reads()).toBe(1);

    const { result, stallMs } = await longestStall(() => new MissingCliProvider().checkAvailability());

    expect(result).toMatchObject({ available: false, error: expect.stringMatching(/Could not find any of \[ch-5511-not-installed-cli\]/) });
    // The slow shell answered `which` (a second read), and main kept running meanwhile.
    expect(reads()).toBe(2);
    expect(stallMs).toBeLessThan(SHELL_DELAY_MS / 2);
  });
});
