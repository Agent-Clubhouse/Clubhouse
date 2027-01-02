import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_SESSION_CONFIG_BYTES } from './clubhouse-session-config';
import {
  branchInFlight, extractGitError, gitExec, gitOp, invalidateGitQueryCache, opRun, readBlobBytes,
  run, runResultDetailed, tryGitExec,
} from './git-exec';

type Callback = (error: Error | null, output: string | Buffer, stderr?: string | Buffer) => void;
const host = vi.hoisted(() => ({
  exec: vi.fn<(_file: string, _args: string[], _options: object, done: Callback) => void>(),
  log: vi.fn(), count: vi.fn(), classify: vi.fn(), set: vi.fn(),
  event: (_event: { type: string }) => {},
  fileChange: () => {},
}));

vi.mock('child_process', () => ({ execFile: host.exec }));
vi.mock('./log-service', () => ({ appLog: host.log }));
vi.mock('./app-event-bus', () => ({ onAppEvent: (fn: typeof host.event) => { host.event = fn; } }));
vi.mock('./file-watch-service', () => ({ onWatchedFileChange: (fn: typeof host.fileChange) => { host.fileChange = fn; } }));
vi.mock('../telemetry/facade', () => ({
  isTelemetryActive: () => true,
  tel: {
    count: host.count,
    flow: async (_name: string, _opts: unknown, fn: (span: object) => Promise<unknown>, extra: { classify(): unknown }) => {
      const result = await fn({ set: host.set });
      host.classify(extra.classify());
      return result;
    },
  },
}));

beforeEach(() => {
  host.exec.mockImplementation((_file, _args, _opts, done) => {
    const number = host.exec.mock.calls.length;
    queueMicrotask(() => done(null, String(number)));
  });
});
afterEach(() => {
  invalidateGitQueryCache();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('git subprocess contract', () => {
  it('passes untrusted path bytes as one argument with a scoped literal environment and caller limits', async () => {
    const args = ['ls-files', '--', ':(glob)* ; $(echo file)'];
    vi.stubEnv('GIT_LITERAL_PATHSPECS', '0');
    vi.stubEnv('GIT_TEST_INHERITED', 'yes');
    vi.stubEnv('LC_ALL', 'fr_FR.UTF-8');
    vi.stubEnv('LANGUAGE', 'de');
    vi.stubEnv('GIT_TERMINAL_PROMPT', '1');
    await gitExec(args, 'repo dir', 37, 'diff', 4096, true);
    const [file, argv, options] = host.exec.mock.calls[0];
    const { env, ...limits } = options as { env: NodeJS.ProcessEnv };
    expect([file, argv]).toEqual(['git', args]);
    expect(limits).toEqual({
      cwd: 'repo dir', timeout: 37, encoding: 'utf-8', maxBuffer: 4096, windowsHide: true,
    });
    expect(env.GIT_TEST_INHERITED).toBe('yes');
    expect(env.GIT_LITERAL_PATHSPECS).toBe('1');
    expect(env.LC_ALL).toBe('C');
    expect(env.LANGUAGE).toBe('C');
    expect(env.GIT_TERMINAL_PROMPT).toBe('0');
    expect(process.env.GIT_LITERAL_PATHSPECS).toBe('0');
    await gitExec(['status'], 'repo');
    expect(host.exec).toHaveBeenLastCalledWith('git', ['status'], {
      cwd: 'repo',
      encoding: 'utf-8',
      timeout: 10000,
      windowsHide: true,
      env: expect.objectContaining({
        GIT_TEST_INHERITED: 'yes',
        GIT_LITERAL_PATHSPECS: '0',
        LC_ALL: 'C',
        LANGUAGE: 'C',
        GIT_TERMINAL_PROMPT: '0',
      }),
    }, expect.any(Function));
    await gitExec(['status'], 'repo', 10000, 'status', undefined, false, false, { CUSTOM_VAR: '1', LC_ALL: 'es_ES.UTF-8' });
    const [, , customOpts] = host.exec.mock.calls.at(-1)!;
    expect((customOpts as { env: NodeJS.ProcessEnv }).env).toEqual({
      CUSTOM_VAR: '1',
      LC_ALL: 'C',
      LANGUAGE: 'C',
      GIT_TERMINAL_PROMPT: '0',
    });
  });

  it('reads binary blobs with limited headroom and propagates a buffer overflow', async () => {
    const bytes = Buffer.from([0, 255, 10]);
    const overflow = Object.assign(new Error('limit'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
    vi.stubEnv('LC_ALL', 'fr_FR.UTF-8');
    vi.stubEnv('LANGUAGE', 'fr');
    vi.stubEnv('GIT_TERMINAL_PROMPT', '1');
    host.exec.mockImplementationOnce((_, _args, _opts, done) => done(null, bytes))
      .mockImplementationOnce((_, _args, _opts, done) => done(overflow, bytes));
    expect(await readBlobBytes('repo', 'oid')).toEqual(bytes);
    expect(host.exec).toHaveBeenCalledWith('git', ['cat-file', 'blob', 'oid'], {
      cwd: 'repo',
      encoding: 'buffer',
      timeout: 10000,
      maxBuffer: MAX_SESSION_CONFIG_BYTES + 1024,
      windowsHide: true,
      env: expect.objectContaining({
        LC_ALL: 'C',
        LANGUAGE: 'C',
        GIT_TERMINAL_PROMPT: '0',
      }),
    }, expect.any(Function));
    await expect(readBlobBytes('repo', 'oid')).rejects.toBe(overflow);
  });

  it('keeps requested whitespace and trims ordinary output', async () => {
    host.exec.mockImplementation((_, _args, _opts, done) => done(null, '  body\r\n'));
    expect(await runResultDetailed(['show'], 'repo', undefined, 'diff', true, 800, true))
      .toEqual({ value: { ok: true, message: '  body\r\n' } });
    expect(host.exec.mock.calls[0][2]).toMatchObject({ timeout: 30000, maxBuffer: 800, env: { GIT_LITERAL_PATHSPECS: '1' } });
    expect(await run(['show'], 'repo')).toBe('body');
    expect(await tryGitExec(['show'], 'repo', 'diff')).toBe('body');
  });

  it.each([
    [{ killed: true, signal: 'SIGTERM' }, 'timeout'],
    [{ code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }, 'max_buffer'],
    [{ code: 128 }, 'auth'],
  ])('keeps stderr local and sends only a failure category and numeric flags to telemetry (%s)', async (details, type) => {
    const failure = Object.assign(new Error('spawn failed'), details);
    const stderr = ' fatal: Authentication failed for private-repo\n';
    host.exec.mockImplementation((_, _args, _opts, done) => done(failure, 'partial', stderr));
    expect(await opRun('diff', ['diff', '--', 'private-file'], 'repo')).toEqual({ ok: false, message: stderr.trim() });
    expect(host.log.mock.calls[0][3].meta.cmd).toBe('git diff --');
    expect(host.classify).toHaveBeenCalledWith({ error: type });
    expect(host.set).toHaveBeenCalledWith({ key: 'clubhouse.git.timed_out', kind: 'bool', value: type === 'timeout' });
    if (type === 'auth') expect(host.set).toHaveBeenCalledWith({ key: 'process.exit.code', kind: 'int', value: 128 });
    expect(JSON.stringify([host.set.mock.calls, host.count.mock.calls, host.classify.mock.calls])).not.toContain('private');
  });

  it('distinguishes absent probes and failed commands and handles binary or missing stderr', async () => {
    host.exec.mockImplementation((_, _args, _opts, done) => done(new Error('failure'), 'partial'));
    expect(await tryGitExec(['status'], 'repo', 'status')).toBeNull();
    expect(host.log).not.toHaveBeenCalled();
    expect(await run(['status'], 'repo')).toBe('');
    expect(extractGitError({ stderr: Buffer.from(' details\n'), message: 'wrapper' })).toBe('details');
    expect(extractGitError(null)).toBe('Unknown error');
  });

  it('classifies validation failures and rethrows the original object after the span', async () => {
    const error = new Error('Invalid file path');
    await expect(gitOp('diff', async () => { throw error; })).rejects.toBe(error);
    expect(host.classify).toHaveBeenCalledWith({ error: 'validation' });
  });
});

const read = (cwd = 'repo', literal = false, timeout = 10) =>
  gitExec(['status'], cwd, timeout, 'status', undefined, literal, true);

describe('fresh git reads', () => {
  it('shares one fresh follow-up after failure, then forgets settled output', async () => {
    host.exec.mockImplementationOnce((_, _args, _opts, done) => done(new Error('busy'), ''));
    const first = read().catch((error: Error) => error.message);
    const queued = [read(), read()];
    expect(host.exec).toHaveBeenCalledTimes(1);
    expect(await Promise.all([first, ...queued])).toEqual(['busy', '2', '2']);
    expect(await read()).toBe('3');
  });

  it('separates cwd, options and independent callers', async () => {
    const calls = [read(), read('other'), read('repo', true), read('repo', false, 11), gitExec(['status'], 'repo', 10)];
    const started = host.exec.mock.calls.length;
    await Promise.all(calls);
    expect(started).toBe(5);
  });

  it('invalidates shared branch data both when a config write starts and when it fails', async () => {
    const snapshot = Promise.resolve({ available: true, files: [] });
    branchInFlight.set('repo', snapshot);
    host.exec.mockImplementationOnce((_, _args, _opts, done) => done(new Error('locked'), ''));
    const write = gitExec(['config', 'remote.origin.url', 'new'], 'other');
    const atStart = branchInFlight.size;
    branchInFlight.set('linked', snapshot);
    await expect(write).rejects.toThrow('locked');
    expect(atStart).toBe(0);
    expect(branchInFlight.size).toBe(0);
  });

  it('tracks an active follow-up so later reads must wait for their own fresh observation', async () => {
    const first = read();
    const followUp = read();
    // Keep the follow-up in flight beyond the first promise's reactions.
    host.exec.mockImplementationOnce((_, _args, _opts, done) => { setImmediate(() => done(null, 'second')); });
    await first;
    const later = read();
    const started = host.exec.mock.calls.length;
    expect(await Promise.all([followUp, later])).toEqual(['second', '3']);
    expect(started).toBe(2);
  });

  it('does not let a queued pre-change retry replace a newer observation', async () => {
    const first = read();
    const stale = read();
    invalidateGitQueryCache();
    const newer = read();
    host.exec.mockImplementationOnce((_, _args, _opts, done) => { setImmediate(() => done(null, 'stale')); });
    await first;
    await newer;
    const fresh = read();
    const started = host.exec.mock.calls.length;
    expect(await Promise.all([stale, fresh])).toEqual(['stale', '4']);
    expect(started).toBe(4);
  });

  it('fences concurrent reads globally while a write in another worktree is pending', async () => {
    const pending = [read(), gitExec(['branch', '-D', 'old'], 'linked'), read(), read(), read()];
    expect(host.exec).toHaveBeenCalledTimes(5);
    await Promise.all(pending);
    expect(await Promise.all([read(), read(), read()])).toEqual(['6', '7', '7']);
  });

  it.each(['git.commit', 'git.branch_switched', 'git.remote_updated', 'watch'])(
    'drops both caches at %s without losing the new generation', async type => {
      const first = read();
      branchInFlight.set('repo', Promise.resolve({ available: true, files: [] }));
      if (type === 'watch') host.fileChange();
      else host.event({ type });
      expect(branchInFlight.size).toBe(0);
      const next = [read(), read(), read()];
      expect(host.exec).toHaveBeenCalledTimes(2);
      expect(await Promise.all([first, ...next])).toEqual(['1', '2', '3', '3']);
    },
  );
});
