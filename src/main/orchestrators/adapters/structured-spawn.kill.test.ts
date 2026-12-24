import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';

vi.mock('child_process', () => ({
  spawn: vi.fn(),
  execFile: vi.fn(),
}));

import { execFile, spawn } from 'child_process';
import { BACKGROUND_TREE_CLEANUP_ERROR, killStructuredChild, ownStructuredChildTree, TASKKILL_TIMEOUT_MS, WINDOWS_TREE_DISCOVERY_TIMEOUT_MS, WINDOWS_TREE_CLEANUP_TIMEOUT_MS, WindowsTreeCleanupError, treeCleanupDiagnostics, structuredTreeCleanupError } from './structured-spawn';
import { CodexAppServerClient } from './codex-app-server-client';

const mockExecFile = vi.mocked(execFile);
const realPlatform = process.platform;

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: platform });
}

/** `pid: null` stands for a child whose spawn failed (Node leaves pid undefined). */
function fakeChild(pid: number | null = 4242) {
  return Object.assign(new EventEmitter(), {
    pid: pid ?? undefined,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    stdin: { end: vi.fn() },
    stdout: Object.assign(new EventEmitter(), { setEncoding: vi.fn(), readableEnded: true, destroyed: false }),
    stderr: Object.assign(new EventEmitter(), { setEncoding: vi.fn(), readableEnded: true, destroyed: false }),
    kill: vi.fn(() => true),
  });
}
type FakeChild = ReturnType<typeof fakeChild>;
const asChild = (c: FakeChild) => c as unknown as Parameters<typeof killStructuredChild>[0];

/** Make the next taskkill call finish with `err`. */
function taskkillFinishes(err: Error | null): void {
  mockExecFile.mockImplementationOnce(((_file: string, _args: string[], _opts: unknown, cb: (e: Error | null) => void) => {
    cb(err);
    return {} as ReturnType<typeof execFile>;
  }) as unknown as typeof execFile);
}

function metadataFinishes(rows: Array<{ ProcessId: number; ParentProcessId: number; CreationDate: string }>): void {
  mockExecFile.mockImplementationOnce(((_f: string, _a: string[], _o: unknown, cb: (e: Error | null, out: string) => void) => cb(null, JSON.stringify(rows))) as unknown as typeof execFile);
}

beforeEach(() => {
  mockExecFile.mockReset();
});

afterEach(() => {
  setPlatform(realPlatform);
});

describe('killStructuredChild', () => {
  it.each([
    ["can't start", () => { mockExecFile.mockImplementationOnce(() => { throw new Error('spawn taskkill ENOENT'); }); }],
    ['fails', () => taskkillFinishes(new Error('access denied'))],
  ])('on win32 kills the child itself at once when taskkill %s', async (_case, arrange) => {
    setPlatform('win32');
    arrange();
    const child = fakeChild();
    const stopping = killStructuredChild(asChild(child));
    // Before any await: a caller that is quitting doesn't wait for the promise.
    expect(child.kill.mock.calls).toEqual([['SIGTERM']]);
    await stopping;
    expect(child.kill).toHaveBeenCalledTimes(1);
  });

  it('on POSIX kills the owned group and finishes descendant cleanup on parent exit', async () => {
    setPlatform('darwin');
    const signal = vi.spyOn(process, 'kill').mockReturnValue(true);
    const child = fakeChild();
    try {
      const stopping = killStructuredChild(asChild(child), { processGroup: true });
      expect(signal).toHaveBeenCalledWith(-4242, 'SIGTERM');
      child.exitCode = 0;
      child.emit('exit', 0, null);
      await stopping;
      expect(signal).toHaveBeenCalledWith(-4242, 'SIGKILL');
      expect(child.kill).not.toHaveBeenCalled();
    } finally { signal.mockRestore(); }
  });

  it('on POSIX escalates an owned group even when the parent ignores SIGTERM', async () => {
    setPlatform('darwin');
    vi.useFakeTimers();
    const signal = vi.spyOn(process, 'kill').mockReturnValue(true);
    try {
      const stopping = killStructuredChild(asChild(fakeChild()), { processGroup: true });
      await vi.advanceTimersByTimeAsync(5000);
      await stopping;
      expect(signal.mock.calls).toEqual([[-4242, 'SIGTERM'], [-4242, 'SIGKILL']]);
    } finally { signal.mockRestore(); vi.useRealTimers(); }
  });

  it('preserves Windows taskkill /T /F when process-group cleanup is requested', async () => {
    setPlatform('win32');
    taskkillFinishes(null);
    const child = asChild(fakeChild());
    ownStructuredChildTree(child, Date.now());
    await killStructuredChild(child, { processGroup: true });
    expect(mockExecFile).toHaveBeenCalledWith('taskkill', ['/PID', '4242', '/T', '/F'], expect.anything(), expect.any(Function));
  });

  it('on Windows kills a verified live descendant after its owned root exits', async () => {
    setPlatform('win32');
    const child = fakeChild();
    child.on('error', () => {});
    ownStructuredChildTree(asChild(child), Date.now() - 1000);
    const descendant = { ProcessId: 5150, ParentProcessId: 4242, CreationDate: new Date(Date.now() - 500).toISOString() };
    metadataFinishes([descendant]);
    metadataFinishes([descendant]);
    taskkillFinishes(null);
    child.exitCode = 0;
    child.emit('exit', 0, null);
    await killStructuredChild(asChild(child), { processGroup: true });
    expect(mockExecFile).toHaveBeenCalledWith('taskkill', ['/PID', '5150', '/T', '/F'], expect.anything(), expect.any(Function));
    const query = mockExecFile.mock.calls[0];
    expect(query[0]).toBe('powershell.exe');
    expect(query[1]?.join(' ')).toContain('SELECT ProcessId,ParentProcessId,CreationDate FROM Win32_Process WHERE ProcessId = 4242 OR ParentProcessId = 4242');
    expect(query[1]?.join(' ')).toContain('[wmisearcher]');
    expect(query[1]?.join(' ')).not.toMatch(/Get-CimInstance|ConvertTo-Json|CommandLine|environment/i);
  });

  it.each([3000, 5500])('gives each Windows discovery call its bounded budget with %ims cold queries', async (queryMs) => {
    setPlatform('win32');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    try {
      const child = fakeChild();
      child.on('error', () => {});
      const now = Date.now();
      ownStructuredChildTree(asChild(child), now - 1000);
      const descendant = { ProcessId: 5150, ParentProcessId: 4242, CreationDate: new Date(now - 500).toISOString() };
      mockExecFile.mockImplementation(((_file: string, _args: string[], opts: { timeout: number }, cb: (e: Error | null, out?: string) => void) => {
        const duration = _file === 'powershell.exe' ? queryMs : 1;
        setTimeout(() => duration > opts.timeout ? cb(Object.assign(new Error('synthetic timeout'), { killed: true })) : cb(null, JSON.stringify([descendant])), Math.min(duration, opts.timeout));
      }) as unknown as typeof execFile);
      child.exitCode = 0;
      child.emit('exit', 0, null);
      const completion = killStructuredChild(asChild(child), { processGroup: true }).then(() => ({ ok: true }), (error: unknown) => ({ ok: false, error }));
      await vi.advanceTimersByTimeAsync(queryMs * 2 + 10);
      expect(await completion).toEqual({ ok: true });
      expect(mockExecFile.mock.calls.filter(([file]) => file === 'powershell.exe').map(([, , opts]) => (opts as { timeout: number }).timeout)).toEqual([WINDOWS_TREE_DISCOVERY_TIMEOUT_MS, WINDOWS_TREE_DISCOVERY_TIMEOUT_MS]);
      expect(mockExecFile).toHaveBeenCalledWith('taskkill', ['/PID', '5150', '/T', '/F'], expect.anything(), expect.any(Function));
    } finally { vi.useRealTimers(); }
  });

  it('on Windows rejects reused-root children and processes outside its recorded lifetime', async () => {
    setPlatform('win32');
    const child = fakeChild();
    child.on('error', () => {});
    const now = Date.now();
    ownStructuredChildTree(asChild(child), now - 1000);
    mockExecFile.mockImplementationOnce(((_f: string, _a: string[], _o: unknown, cb: (e: Error | null, out: string) => void) => {
      cb(null, JSON.stringify([
        { ProcessId: 4242, ParentProcessId: 1, CreationDate: new Date(now + 1000).toISOString() },
        { ProcessId: 5150, ParentProcessId: 4242, CreationDate: new Date(now + 1500).toISOString() },
        { ProcessId: 5151, ParentProcessId: 4242, CreationDate: new Date(now - 1500).toISOString() },
        { ProcessId: 5152, ParentProcessId: 7777, CreationDate: new Date(now - 500).toISOString() },
      ]));
    }) as unknown as typeof execFile);
    child.exitCode = 0;
    child.emit('exit', 0, null);
    await killStructuredChild(asChild(child), { processGroup: true });
    expect(mockExecFile.mock.calls.map(([file]) => file)).toEqual(['powershell.exe']);
  });

  it('reports incomplete Windows cleanup when its metadata query fails or times out', async () => {
    setPlatform('win32');
    const child = fakeChild();
    const error = vi.fn();
    child.on('error', error);
    ownStructuredChildTree(asChild(child), Date.now() - 1000);
    mockExecFile.mockImplementationOnce(((_f: string, _a: string[], _o: unknown, cb: (e: Error) => void) => cb(new Error('timed out'))) as unknown as typeof execFile);
    child.exitCode = 0;
    child.emit('exit', 0, null);
    await expect(killStructuredChild(asChild(child), { processGroup: true })).rejects.toThrow('metadata query failed or timed out');
    expect(error).toHaveBeenCalledWith(expect.objectContaining({ message: 'Process tree cleanup is incomplete.' }));
    expect(mockExecFile.mock.calls.map(([file]) => file)).toEqual(['powershell.exe']);
  });

  it('bounds an old tree by a reused root creation time even if its exit notification was delayed', async () => {
    setPlatform('win32');
    const child = fakeChild();
    child.on('error', () => {});
    const now = Date.now();
    ownStructuredChildTree(asChild(child), now - 1000);
    mockExecFile.mockImplementationOnce(((_f: string, _a: string[], _o: unknown, cb: (e: Error | null, out: string) => void) => {
      cb(null, JSON.stringify([
        { ProcessId: 4242, ParentProcessId: 1, CreationDate: new Date(now - 200).toISOString() },
        { ProcessId: 5150, ParentProcessId: 4242, CreationDate: new Date(now - 500).toISOString() },
        { ProcessId: 5151, ParentProcessId: 4242, CreationDate: new Date(now - 100).toISOString() },
      ]));
    }) as unknown as typeof execFile);
    metadataFinishes([{ ProcessId: 5150, ParentProcessId: 4242, CreationDate: new Date(now - 500).toISOString() }]);
    taskkillFinishes(null);
    child.exitCode = 0;
    child.emit('exit', 0, null);
    await killStructuredChild(asChild(child), { processGroup: true });
    expect(mockExecFile.mock.calls.filter(([file]) => file === 'taskkill').map(([, args]) => args)).toEqual([['/PID', '5150', '/T', '/F']]);
  });

  it('walks verified descendants recursively within the root lifetime', async () => {
    setPlatform('win32');
    const child = fakeChild();
    child.on('error', () => {});
    const now = Date.now();
    ownStructuredChildTree(asChild(child), now - 1000);
    const b = { ProcessId: 5150, ParentProcessId: 4242, CreationDate: new Date(now - 800).toISOString() };
    const c = { ProcessId: 5151, ParentProcessId: 5150, CreationDate: new Date(now - 500).toISOString() };
    metadataFinishes([b]);
    metadataFinishes([b, c]);
    metadataFinishes([c]);
    taskkillFinishes(null);
    taskkillFinishes(null);
    child.exitCode = 0;
    child.emit('exit', 0, null);
    await killStructuredChild(asChild(child), { processGroup: true });
    expect(mockExecFile.mock.calls.filter(([file]) => file === 'taskkill').map(([, args]) => args)).toEqual([['/PID', '5151', '/T', '/F'], ['/PID', '5150', '/T', '/F']]);
  });

  it('continues killing live ancestors when a discovered leaf exits before taskkill, then verifies the missing leaf', async () => {
    setPlatform('win32');
    const child = fakeChild();
    child.on('error', () => {});
    const now = Date.now();
    ownStructuredChildTree(asChild(child), now - 1000);
    const b = { ProcessId: 5150, ParentProcessId: 4242, CreationDate: new Date(now - 800).toISOString() };
    const c = { ProcessId: 5151, ParentProcessId: 5150, CreationDate: new Date(now - 500).toISOString() };
    metadataFinishes([b]);
    metadataFinishes([b, c]);
    metadataFinishes([c]);
    taskkillFinishes(Object.assign(new Error('process already gone'), { code: 128 }));
    taskkillFinishes(null);
    metadataFinishes([]);
    child.exitCode = 0;
    child.emit('exit', 0, null);
    await expect(killStructuredChild(asChild(child), { processGroup: true })).resolves.toBeUndefined();
    expect(mockExecFile.mock.calls.filter(([file]) => file === 'taskkill').map(([, args]) => args)).toEqual([['/PID', '5151', '/T', '/F'], ['/PID', '5150', '/T', '/F']]);
    expect(mockExecFile.mock.calls.at(-1)?.[0]).toBe('powershell.exe');
  });

  it('keeps the entire Windows cleanup bounded even when every query is individually healthy', async () => {
    setPlatform('win32');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    try {
      const child = fakeChild();
      child.on('error', () => {});
      const now = Date.now();
      ownStructuredChildTree(asChild(child), now - 1000);
      mockExecFile.mockImplementation(((_file: string, args: string[], opts: { timeout: number }, cb: (e: Error | null, out?: string) => void) => {
        const pid = Number(args.at(-1)?.match(/ProcessId = (\d+)/)?.[1]);
        const created = new Date(now - 500).toISOString();
        const rows = [{ ProcessId: pid + 1, ParentProcessId: pid, CreationDate: created }, ...(pid === 4242 ? [] : [{ ProcessId: pid, ParentProcessId: pid - 1, CreationDate: created }])];
        setTimeout(() => opts.timeout < 9000 ? cb(Object.assign(new Error('PRIVATE command and stderr'), { killed: true })) : cb(null, JSON.stringify(rows)), Math.min(9000, opts.timeout));
      }) as unknown as typeof execFile);
      child.exitCode = 0;
      child.emit('exit', 0, null);
      const completion = killStructuredChild(asChild(child), { processGroup: true }).then(() => undefined, (error: unknown) => error);
      await vi.advanceTimersByTimeAsync(WINDOWS_TREE_CLEANUP_TIMEOUT_MS + 100);
      const error = await completion;
      expect(treeCleanupDiagnostics(error)).toEqual({
        cleanupStep: 'discovery',
        cleanupOutcome: 'timeout',
        cleanupElapsedMs: 3000,
        cleanupAttempt: 1,
        cleanupNodeIndex: 3,
      });
      expect(mockExecFile.mock.calls.map(([, , opts]) => (opts as { timeout: number }).timeout)).toEqual([10000, 10000, 10000, 3000]);
      expect(mockExecFile.mock.calls.every(([file]) => file === 'powershell.exe')).toBe(true);
      expect(JSON.stringify(treeCleanupDiagnostics(structuredTreeCleanupError(error)))).not.toContain('PRIVATE');
    } finally { vi.useRealTimers(); }
  });

  it.each(['gone', 'reused'] as const)('settles a failed taskkill only after proving its original target is %s', async (state) => {
    setPlatform('win32');
    const child = fakeChild();
    child.on('error', () => {});
    const now = Date.now();
    ownStructuredChildTree(asChild(child), now - 1000);
    const b = { ProcessId: 5150, ParentProcessId: 4242, CreationDate: new Date(now - 500).toISOString() };
    metadataFinishes([b]);
    metadataFinishes([b]);
    taskkillFinishes(Object.assign(new Error('PRIVATE process command'), { code: 128 }));
    metadataFinishes(state === 'gone' ? [] : [{ ...b, CreationDate: new Date(now + 500).toISOString() }]);
    child.exitCode = 0;
    child.emit('exit', 0, null);
    await expect(killStructuredChild(asChild(child), { processGroup: true })).resolves.toBeUndefined();
    expect(mockExecFile.mock.calls.filter(([file]) => file === 'taskkill')).toHaveLength(1);
  });

  it('reports the taskkill exit code if its target is still alive, while attempting every other verified tree', async () => {
    setPlatform('win32');
    const child = fakeChild();
    const emitted = vi.fn();
    child.on('error', emitted);
    const now = Date.now();
    ownStructuredChildTree(asChild(child), now - 1000);
    const b = { ProcessId: 5150, ParentProcessId: 4242, CreationDate: new Date(now - 800).toISOString() };
    const c = { ProcessId: 5151, ParentProcessId: 5150, CreationDate: new Date(now - 500).toISOString() };
    metadataFinishes([b]); metadataFinishes([b, c]); metadataFinishes([c]);
    taskkillFinishes(Object.assign(new Error('PRIVATE arguments and output'), { code: 128 }));
    taskkillFinishes(null);
    metadataFinishes([c]);
    child.exitCode = 0;
    child.emit('exit', 0, null);
    const error = await killStructuredChild(asChild(child), { processGroup: true }).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(WindowsTreeCleanupError);
    expect(treeCleanupDiagnostics(error)).toEqual({
      cleanupStep: 'taskkill',
      cleanupOutcome: 'exit',
      cleanupExitCode: 128,
      cleanupElapsedMs: expect.any(Number),
      cleanupAttempt: 1,
      cleanupNodeIndex: 2,
    });
    expect(treeCleanupDiagnostics(emitted.mock.calls[0]?.[0])).toEqual(treeCleanupDiagnostics(error));
    expect(JSON.stringify(error)).not.toContain('PRIVATE');
    expect(mockExecFile.mock.calls.filter(([file]) => file === 'taskkill')).toHaveLength(2);
  });

  it('refuses when a failed taskkill cannot be verified because the metadata query times out', async () => {
    setPlatform('win32');
    const child = fakeChild();
    child.on('error', () => {});
    const now = Date.now();
    ownStructuredChildTree(asChild(child), now - 1000);
    const b = { ProcessId: 5150, ParentProcessId: 4242, CreationDate: new Date(now - 500).toISOString() };
    metadataFinishes([b]); metadataFinishes([b]);
    taskkillFinishes(Object.assign(new Error('PRIVATE failed kill'), { code: 1 }));
    taskkillFinishes(Object.assign(new Error('PRIVATE failed query'), { killed: true }));
    child.exitCode = 0;
    child.emit('exit', 0, null);
    const error = await killStructuredChild(asChild(child), { processGroup: true }).catch((error: unknown) => error);
    expect(treeCleanupDiagnostics(error)).toEqual({
      cleanupStep: 'discovery',
      cleanupOutcome: 'timeout',
      cleanupElapsedMs: expect.any(Number),
      cleanupAttempt: 1,
      cleanupNodeIndex: 1,
    });
  });

  it('retries one timed-out Windows discovery call within the existing 30s cap and kills the discovered child', async () => {
    setPlatform('win32');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    try {
      const child = fakeChild();
      child.on('error', () => {});
      const now = Date.now();
      ownStructuredChildTree(asChild(child), now - 1000);
      const descendant = { ProcessId: 5150, ParentProcessId: 4242, CreationDate: new Date(now - 500).toISOString() };
      let discoveryCalls = 0;
      mockExecFile.mockImplementation(((_file: string, _args: string[], opts: { timeout: number }, cb: (e: Error | null, out?: string) => void) => {
        if (_file === 'powershell.exe') {
          discoveryCalls++;
          if (discoveryCalls === 1) {
            setTimeout(() => cb(Object.assign(new Error('cold start timeout'), { killed: true })), opts.timeout);
            return {} as ReturnType<typeof execFile>;
          }
          setTimeout(() => cb(null, JSON.stringify([descendant])), 500);
          return {} as ReturnType<typeof execFile>;
        }
        setTimeout(() => cb(null, ''), 5);
        return {} as ReturnType<typeof execFile>;
      }) as unknown as typeof execFile);

      child.exitCode = 0;
      child.emit('exit', 0, null);
      const completion = killStructuredChild(asChild(child), { processGroup: true }).then(() => ({ ok: true }), (error: unknown) => ({ ok: false, error }));
      await vi.advanceTimersByTimeAsync(WINDOWS_TREE_DISCOVERY_TIMEOUT_MS + 2000);
      expect(await completion).toEqual({ ok: true });
      const discoveryTimeouts = mockExecFile.mock.calls.filter(([file]) => file === 'powershell.exe').map(([, , opts]) => (opts as { timeout: number }).timeout);
      expect(discoveryTimeouts).toEqual([WINDOWS_TREE_DISCOVERY_TIMEOUT_MS, WINDOWS_TREE_DISCOVERY_TIMEOUT_MS, WINDOWS_TREE_DISCOVERY_TIMEOUT_MS]);
      expect(mockExecFile).toHaveBeenCalledWith('taskkill', ['/PID', '5150', '/T', '/F'], expect.anything(), expect.any(Function));
    } finally { vi.useRealTimers(); }
  });

  const discoveryMarkers = ['script_entered', 'query_started', 'query_returned', 'rows_encoded']
    .map(phase => `clubhouse-tree-discovery:${phase}`);
  const allDiscoveryMarkers = discoveryMarkers.join('\n') + '\n';

  it.each([
    ['absent stderr despite markers in stdout', undefined, undefined],
    ['empty stderr', '', undefined],
    ['script entered', discoveryMarkers[0] + '\n', 'script_entered'],
    ['query started with CRLF', discoveryMarkers.slice(0, 2).join('\r\n') + '\r\n', 'query_started'],
    ['query returned', discoveryMarkers.slice(0, 3).join('\n') + '\n', 'query_returned'],
    ['rows encoded', allDiscoveryMarkers, 'rows_encoded'],
    ['private text only', 'PRIVATE stderr and command\n', undefined],
    ['private suffix line', discoveryMarkers[0] + '\nPRIVATE stderr\n', undefined],
    ['private prefix line', 'PRIVATE stderr\n' + allDiscoveryMarkers, undefined],
    ['partial marker', discoveryMarkers[0], undefined],
    ['partial next marker', discoveryMarkers[0] + '\n' + discoveryMarkers[1].slice(0, -1), undefined],
    ['unknown phase', 'clubhouse-tree-discovery:unknown\n', undefined],
    ['private marker suffix', discoveryMarkers[0] + ' PRIVATE\n', undefined],
    ['duplicate phase', discoveryMarkers[0] + '\n' + discoveryMarkers[0] + '\n', undefined],
    ['out-of-order phase', discoveryMarkers[1] + '\n' + discoveryMarkers[0] + '\n', undefined],
    ['missing first phase', discoveryMarkers[1] + '\n', undefined],
    ['missing middle phase', discoveryMarkers[0] + '\n' + discoveryMarkers[2] + '\n', undefined],
    ['oversize stderr', allDiscoveryMarkers + 'PRIVATE'.repeat(50), undefined],
    ['bare CR terminator', discoveryMarkers[0] + '\r', undefined],
    ['extra phase after completion', allDiscoveryMarkers + discoveryMarkers[0] + '\n', undefined],
  ] as const)('stops after one discovery retry with bounded last-observed phase: %s', async (_label, stderr, phase) => {
    setPlatform('win32');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    try {
      const child = fakeChild();
      const emitted = vi.fn();
      child.on('error', emitted);
      ownStructuredChildTree(asChild(child), Date.now() - 1000);
      let calls = 0;
      mockExecFile.mockImplementation(((_file: string, _args: string[], opts: { timeout: number }, cb: (e: Error | null, out?: string, err?: string) => void) => {
        // A previous attempt's later phase must never leak into the final attempt.
        const partialStderr = ++calls === 1 ? allDiscoveryMarkers : stderr;
        const stdout = allDiscoveryMarkers + 'PRIVATE stdout and process identity';
        setTimeout(() => cb(Object.assign(new Error('PRIVATE stderr and command'), { killed: true, stdout, stderr: partialStderr }), stdout, partialStderr), opts.timeout);
        return {} as ReturnType<typeof execFile>;
      }) as unknown as typeof execFile);

      child.exitCode = 0;
      child.emit('exit', 0, null);
      const completion = killStructuredChild(asChild(child), { processGroup: true }).then(() => undefined, (error: unknown) => error);
      await vi.advanceTimersByTimeAsync(WINDOWS_TREE_DISCOVERY_TIMEOUT_MS * 2 + 100);
      const error = await completion;
      expect(error).toBeInstanceOf(WindowsTreeCleanupError);
      expect(treeCleanupDiagnostics(error)).toEqual({
        cleanupStep: 'discovery',
        cleanupOutcome: 'timeout',
        cleanupElapsedMs: WINDOWS_TREE_DISCOVERY_TIMEOUT_MS,
        cleanupAttempt: 2,
        cleanupNodeIndex: 0,
        ...(phase !== undefined && { cleanupDiscoveryPhase: phase }),
      });
      expect(mockExecFile.mock.calls.map(([file, , opts]) => [file, (opts as { timeout: number }).timeout]))
        .toEqual([['powershell.exe', 10_000], ['powershell.exe', 10_000]]);
      for (const [, args] of mockExecFile.mock.calls) {
        const command = String((args as readonly string[]).at(-1));
        for (const marker of discoveryMarkers) expect(command).toContain(`[Console]::Error.WriteLine('${marker}`);
        const getCall = '$m=$s.Get()';
        expect(command.match(/\$m=\$s\.Get\(\)/g)).toEqual([getCall]);
        expect(command.indexOf("[Console]::Error.WriteLine('clubhouse-tree-discovery:query_started')"))
          .toBeLessThan(command.indexOf(getCall));
        expect(command.indexOf("[Console]::Error.WriteLine('clubhouse-tree-discovery:query_returned:"))
          .toBeGreaterThan(command.indexOf(getCall) + getCall.length);
      }
      expect(JSON.stringify(error)).not.toMatch(/PRIVATE|clubhouse-tree-discovery:/);
      expect(JSON.stringify(treeCleanupDiagnostics(error))).not.toMatch(/PRIVATE|clubhouse-tree-discovery:/);
      expect(structuredTreeCleanupError(error).message).toBe('Process tree cleanup is incomplete.');
      expect(treeCleanupDiagnostics(emitted.mock.calls[0]?.[0])).toEqual(treeCleanupDiagnostics(error));
    } finally { vi.useRealTimers(); }
  });

  it.each([
    allDiscoveryMarkers + 'PRIVATE stdout',
    '[]\nPRIVATE stdout',
    '[{"ProcessId":5150,"ParentProcessId":4242,"CreationDate":null}]',
  ])('keeps malformed stdout fail-closed even after all stderr phases: %s', async (stdout) => {
    setPlatform('win32');
    const child = fakeChild();
    child.on('error', () => {});
    ownStructuredChildTree(asChild(child), Date.now() - 1000);
    mockExecFile.mockImplementation(((_file: string, _args: string[], _opts: unknown, cb: (e: Error | null, out: string, err: string) => void) => {
      cb(null, stdout, allDiscoveryMarkers);
      return {} as ReturnType<typeof execFile>;
    }) as unknown as typeof execFile);
    child.exitCode = 0;
    child.emit('exit', 0, null);
    const error = await killStructuredChild(asChild(child), { processGroup: true }).catch((error: unknown) => error);
    expect(treeCleanupDiagnostics(error)).toEqual({
      cleanupStep: 'discovery', cleanupOutcome: 'invalid_metadata', cleanupElapsedMs: expect.any(Number),
      cleanupAttempt: 1, cleanupNodeIndex: 0, cleanupDiscoveryPhase: 'rows_encoded',
    });
    expect(mockExecFile).toHaveBeenCalledTimes(1);
    expect(mockExecFile.mock.calls[0]?.[0]).toBe('powershell.exe');
    expect(JSON.stringify(error)).not.toMatch(/PRIVATE|clubhouse-tree-discovery:/);
    expect(structuredTreeCleanupError(error).message).toBe('Process tree cleanup is incomplete.');
  });

  it.each([allDiscoveryMarkers, 'PRIVATE stderr that is not a phase\n'])('keeps verified cleanup unchanged with diagnostic stderr: %s', async (stderr) => {
    setPlatform('win32');
    const child = fakeChild();
    child.on('error', () => {});
    const now = Date.now();
    ownStructuredChildTree(asChild(child), now - 1000);
    const descendant = { ProcessId: 5150, ParentProcessId: 4242, CreationDate: new Date(now - 500).toISOString() };
    mockExecFile.mockImplementation(((file: string, _args: string[], _opts: unknown, cb: (e: Error | null, out: string, err: string) => void) => {
      cb(null, file === 'powershell.exe' ? JSON.stringify([descendant]) : '', stderr);
      return {} as ReturnType<typeof execFile>;
    }) as unknown as typeof execFile);
    child.exitCode = 0;
    child.emit('exit', 0, null);
    await expect(killStructuredChild(asChild(child), { processGroup: true })).resolves.toBeUndefined();
    expect(mockExecFile.mock.calls.map(([file]) => file)).toEqual(['powershell.exe', 'powershell.exe', 'taskkill']);
    expect(mockExecFile).toHaveBeenCalledWith('taskkill', ['/PID', '5150', '/T', '/F'], expect.anything(), expect.any(Function));
  });

  it('starts a fresh walk on a subsequent killStructuredChild after a failed exit-time walk and can succeed', async () => {
    setPlatform('win32');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    try {
      const child = fakeChild();
      child.on('error', () => {});
      const now = Date.now();
      ownStructuredChildTree(asChild(child), now - 1000);
      const descendant = { ProcessId: 5150, ParentProcessId: 4242, CreationDate: new Date(now - 500).toISOString() };
      let discoveryCalls = 0;
      mockExecFile.mockImplementation(((_file: string, _args: string[], opts: { timeout: number }, cb: (e: Error | null, out?: string) => void) => {
        if (_file === 'powershell.exe') {
          discoveryCalls++;
          if (discoveryCalls <= 2) {
            setTimeout(() => cb(Object.assign(new Error('timeout'), { killed: true })), opts.timeout);
          } else {
            setTimeout(() => cb(null, JSON.stringify([descendant])), 50);
          }
          return {} as ReturnType<typeof execFile>;
        }
        setTimeout(() => cb(null, ''), 5);
        return {} as ReturnType<typeof execFile>;
      }) as unknown as typeof execFile);

      child.exitCode = 0;
      child.emit('exit', 0, null);
      const firstWalk = killStructuredChild(asChild(child), { processGroup: true }).then(() => undefined, (error: unknown) => error);
      await vi.advanceTimersByTimeAsync(WINDOWS_TREE_DISCOVERY_TIMEOUT_MS * 2 + 100);
      const firstError = await firstWalk;
      expect(treeCleanupDiagnostics(firstError)).toEqual({
        cleanupStep: 'discovery',
        cleanupOutcome: 'timeout',
        cleanupElapsedMs: WINDOWS_TREE_DISCOVERY_TIMEOUT_MS,
        cleanupAttempt: 2,
        cleanupNodeIndex: 0,
      });

      // After pending settles, an explicit Stop or force-kill call runs a fresh walk and kills the surviving child.
      const secondWalk = killStructuredChild(asChild(child), { processGroup: true, force: true }).then(() => ({ ok: true }), (error: unknown) => ({ ok: false, error }));
      await vi.advanceTimersByTimeAsync(500);
      expect(await secondWalk).toEqual({ ok: true });
      expect(mockExecFile.mock.calls.filter(([file]) => file === 'powershell.exe')).toHaveLength(4);
      expect(mockExecFile).toHaveBeenCalledWith('taskkill', ['/PID', '5150', '/T', '/F'], expect.anything(), expect.any(Function));
    } finally { vi.useRealTimers(); }
  });

  it('maps null WMI metadata fields to invalid_metadata instead of throwing a non-zero PowerShell exit', async () => {
    setPlatform('win32');
    const child = fakeChild();
    child.on('error', () => {});
    ownStructuredChildTree(asChild(child), Date.now() - 1000);
    mockExecFile.mockImplementationOnce(((_f: string, _a: string[], _o: unknown, cb: (e: Error | null, out: string) => void) => cb(null, '[null]')) as unknown as typeof execFile);
    child.exitCode = 0;
    child.emit('exit', 0, null);
    const error = await killStructuredChild(asChild(child), { processGroup: true }).catch((e: unknown) => e);
    expect(treeCleanupDiagnostics(error)).toEqual({
      cleanupStep: 'discovery',
      cleanupOutcome: 'invalid_metadata',
      cleanupElapsedMs: expect.any(Number),
      cleanupAttempt: 1,
      cleanupNodeIndex: 0,
    });
    const script = mockExecFile.mock.calls[0]?.[1]?.at(-1) ?? '';
    expect(script).toContain("{'null'}else{");
    expect(script).not.toContain("throw 'invalid'");
  });

  it('does not spend a second retry when a later descendant discovery call also times out', async () => {
    setPlatform('win32');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
    try {
      const child = fakeChild();
      child.on('error', () => {});
      const now = Date.now();
      ownStructuredChildTree(asChild(child), now - 1000);
      const descendant = { ProcessId: 5150, ParentProcessId: 4242, CreationDate: new Date(now - 500).toISOString() };
      let call = 0;
      mockExecFile.mockImplementation(((_file: string, _args: string[], opts: { timeout: number }, cb: (e: Error | null, out?: string) => void) => {
        call++;
        if (call === 1) {
          setTimeout(() => cb(Object.assign(new Error('first timeout'), { killed: true })), opts.timeout);
        } else if (call === 2) {
          setTimeout(() => cb(null, JSON.stringify([descendant])), 500);
        } else {
          setTimeout(() => cb(Object.assign(new Error('descendant timeout'), { killed: true })), opts.timeout);
        }
        return {} as ReturnType<typeof execFile>;
      }) as unknown as typeof execFile);

      child.exitCode = 0;
      child.emit('exit', 0, null);
      const completion = killStructuredChild(asChild(child), { processGroup: true }).then(() => undefined, (error: unknown) => error);
      await vi.advanceTimersByTimeAsync(WINDOWS_TREE_DISCOVERY_TIMEOUT_MS * 3);
      const error = await completion;
      expect(treeCleanupDiagnostics(error)).toEqual({
        cleanupStep: 'discovery',
        cleanupOutcome: 'timeout',
        cleanupElapsedMs: WINDOWS_TREE_DISCOVERY_TIMEOUT_MS,
        cleanupAttempt: 1,
        cleanupNodeIndex: 1,
      });
      expect(mockExecFile.mock.calls.filter(([file]) => file === 'powershell.exe')).toHaveLength(3);
    } finally { vi.useRealTimers(); }
  });

  it.each(['stdout', 'stderr'] as const)('reports an unlinked background process when %s stays open after root exit', async (pipe) => {
    setPlatform('win32');
    vi.useFakeTimers();
    try {
      const child = fakeChild();
      child[pipe].readableEnded = false;
      const error = vi.fn();
      child.on('error', error);
      ownStructuredChildTree(asChild(child), Date.now() - 1000);
      metadataFinishes([]);
      child.exitCode = 0;
      child.emit('exit', 0, null);
      const refusal = expect(killStructuredChild(asChild(child), { processGroup: true })).rejects.toThrow(BACKGROUND_TREE_CLEANUP_ERROR);
      await vi.advanceTimersByTimeAsync(500);
      await refusal;
      expect(error).toHaveBeenCalledWith(expect.objectContaining({ message: BACKGROUND_TREE_CLEANUP_ERROR }));
      expect(mockExecFile.mock.calls.map(([file]) => file)).toEqual(['powershell.exe']);
    } finally { vi.useRealTimers(); }
  });

  it('on POSIX ends stdin and sends SIGTERM to the child', async () => {
    setPlatform('darwin');
    const child = fakeChild();

    await killStructuredChild(asChild(child));

    expect(child.stdin.end).toHaveBeenCalled();
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it('on Windows ends stdin, then kills the whole tree with taskkill /T /F', async () => {
    setPlatform('win32');
    const child = fakeChild(4242);
    taskkillFinishes(null);

    await killStructuredChild(asChild(child));

    expect(child.stdin.end).toHaveBeenCalled();
    expect(mockExecFile).toHaveBeenCalledWith(
      'taskkill',
      ['/PID', '4242', '/T', '/F'],
      { windowsHide: true, timeout: TASKKILL_TIMEOUT_MS },
      expect.any(Function),
    );
    expect(child.stdin.end.mock.invocationCallOrder[0]).toBeLessThan(mockExecFile.mock.invocationCallOrder[0]);
    expect(child.kill).not.toHaveBeenCalled();
  });

  it('on Windows falls back to killing the child when taskkill fails', async () => {
    setPlatform('win32');
    const child = fakeChild();
    taskkillFinishes(new Error('taskkill timed out'));

    await killStructuredChild(asChild(child));

    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  });

  it('on Windows falls back when taskkill cannot be started at all', async () => {
    setPlatform('win32');
    const child = fakeChild();
    mockExecFile.mockImplementationOnce(() => { throw new Error('spawn taskkill ENOENT'); });

    await killStructuredChild(asChild(child));

    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  });

  it('on Windows skips the fallback when the child exited while taskkill ran', async () => {
    setPlatform('win32');
    const child = fakeChild();
    mockExecFile.mockImplementationOnce(((_f: string, _a: string[], _o: unknown, cb: (e: Error | null) => void) => {
      child.exitCode = 1;
      cb(new Error('process not found'));
      return {} as ReturnType<typeof execFile>;
    }) as unknown as typeof execFile);

    await killStructuredChild(asChild(child));

    expect(child.kill).not.toHaveBeenCalled();
  });

  it('only ends stdin for a child that already exited', async () => {
    setPlatform('win32');
    const child = fakeChild();
    child.exitCode = 0;

    await killStructuredChild(asChild(child));

    expect(child.stdin.end).toHaveBeenCalled();
    expect(mockExecFile).not.toHaveBeenCalled();
    expect(child.kill).not.toHaveBeenCalled();
  });

  it('kills directly on Windows when the child has no pid (spawn failed)', async () => {
    setPlatform('win32');
    const child = fakeChild(null);

    await killStructuredChild(asChild(child));

    expect(mockExecFile).not.toHaveBeenCalled();
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  });

  it('has no owned Windows tree to clean when spawning produced no PID', async () => {
    setPlatform('win32');
    const child = fakeChild(null);
    await killStructuredChild(asChild(child), { processGroup: true });
    expect(mockExecFile).not.toHaveBeenCalled();
    expect(child.kill).not.toHaveBeenCalled();
  });

  it('leaves stdin alone with endStdin: false (a caller that does not own it)', async () => {
    setPlatform('win32');
    const child = fakeChild();
    taskkillFinishes(null);

    await killStructuredChild(asChild(child), { endStdin: false });

    expect(child.stdin.end).not.toHaveBeenCalled();
    expect(mockExecFile).toHaveBeenCalled();
  });

  it('tolerates a stdin that throws on end', async () => {
    setPlatform('darwin');
    const child = fakeChild();
    child.stdin.end.mockImplementation(() => { throw new Error('write after end'); });

    await killStructuredChild(asChild(child));

    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  });
});

describe('CodexAppServerClient.kill', () => {
  it('kills the tree on Windows instead of only the cmd.exe wrapper', () => {
    setPlatform('win32');
    const child = fakeChild(5150);
    vi.mocked(spawn).mockReturnValue(child as unknown as ReturnType<typeof spawn>);
    taskkillFinishes(null);
    const client = new CodexAppServerClient({ binary: 'codex.cmd', args: ['app-server'] });
    void client.start().catch(() => undefined);

    client.kill();

    expect(child.stdin.end).toHaveBeenCalled();
    expect(mockExecFile).toHaveBeenCalledWith('taskkill', ['/PID', '5150', '/T', '/F'], expect.anything(), expect.any(Function));
    expect(client.alive).toBe(false);
  });
});
