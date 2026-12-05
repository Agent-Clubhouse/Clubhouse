import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'events';

vi.mock('child_process', () => ({
  spawn: vi.fn(),
  execFile: vi.fn(),
}));

import { execFile, spawn } from 'child_process';
import { BACKGROUND_TREE_CLEANUP_ERROR, killStructuredChild, ownStructuredChildTree, TASKKILL_TIMEOUT_MS } from './structured-spawn';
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
    expect(query[1]?.join(' ')).toContain('-Property ProcessId,ParentProcessId,CreationDate');
    expect(query[1]?.join(' ')).not.toMatch(/CommandLine|environment/i);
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

describe('NdjsonRpcBase.kill (via CodexAppServerClient)', () => {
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
