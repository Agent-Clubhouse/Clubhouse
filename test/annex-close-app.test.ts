import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { execFile, type ChildProcess } from 'node:child_process';
import type { LaunchedApp } from '../e2e/launch';
import { assertDisposableProfile } from '../e2e/app-profile';
import { untrackOpenApp } from '../e2e/e2e-cleanup';
import { closeAnnexApp } from '../e2e/annex-v2/close-app';

vi.mock('node:child_process', () => ({ execFile: vi.fn() }));
vi.mock('../e2e/app-profile', () => ({ assertDisposableProfile: vi.fn() }));
vi.mock('../e2e/e2e-cleanup', () => ({ untrackOpenApp: vi.fn() }));

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
function platform(value: string) { Object.defineProperty(process, 'platform', { value }); }
function fixture() {
  const child = Object.assign(new EventEmitter(), { pid: 987_654, exitCode: null as number | null, signalCode: null as string | null });
  const close = vi.fn<() => Promise<void>>().mockImplementation(() => new Promise(() => {}));
  const app = { electronApp: { process: vi.fn(() => child), close }, profile: { userDataDir: 'private-fixture-path' }, userDataDir: 'private-fixture-path' } as unknown as LaunchedApp;
  const exit = () => { child.signalCode = 'SIGKILL'; child.emit('exit'); child.emit('close'); };
  return { app, child, close, exit };
}
function command(callback: (file: string, args: readonly string[]) => string) {
  vi.mocked(execFile).mockImplementation(((file: string, args: string[], _options: unknown, done: (error: Error | null, stdout: string) => void) => {
    done(null, callback(file, args));
  }) as unknown as typeof execFile);
}

beforeEach(() => {
  vi.useFakeTimers();
  platform('win32');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(process, 'kill').mockReturnValue(true);
});
afterEach(() => {
  Object.defineProperty(process, 'platform', originalPlatform);
  vi.useRealTimers();
});

describe('owned Annex desktop teardown', () => {
  it('closes normally without termination or timeout diagnostics', async () => {
    const f = fixture();
    f.close.mockImplementation(async () => { f.exit(); });
    await closeAnnexApp(f.app, 'Desk');
    expect(execFile).not.toHaveBeenCalled();
    expect(process.kill).not.toHaveBeenCalled();
    expect(console.warn).not.toHaveBeenCalled();
    expect(untrackOpenApp).toHaveBeenCalledWith(f.app.electronApp);
    expect(f.child.listenerCount('exit')).toBe(0);
  });

  it('waits 30 seconds, then terminates only the launched Windows PID tree', async () => {
    const f = fixture();
    command((file, args) => {
      expect(file).toBe('taskkill.exe');
      expect(args).toEqual(['/PID', String(f.child.pid), '/T', '/F']);
      f.exit(); return '';
    });
    const closing = closeAnnexApp(f.app, 'Laptop');
    await vi.advanceTimersByTimeAsync(29_999);
    expect(execFile).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await closing;
    expect(console.warn).toHaveBeenCalledExactlyOnceWith('[annex-e2e]', JSON.stringify({ event: 'close_timeout', role: 'Laptop' }));
    expect(process.kill).not.toHaveBeenCalled();
    expect(untrackOpenApp).toHaveBeenCalledWith(f.app.electronApp);
  });

  it('does not kill a launch handle that has already exited while close is pending', async () => {
    const f = fixture(); const closing = closeAnnexApp(f.app, 'Desk');
    f.exit();
    await vi.advanceTimersByTimeAsync(30_000); await closing;
    expect(execFile).not.toHaveBeenCalled();
    expect(process.kill).not.toHaveBeenCalled();
  });

  it('accepts an already-exited desktop even if Playwright rejects close', async () => {
    const f = fixture(); f.exit(); f.close.mockRejectedValue(new Error('target closed'));
    await closeAnnexApp(f.app, 'Desk');
    expect(execFile).not.toHaveBeenCalled(); expect(process.kill).not.toHaveBeenCalled();
    expect(untrackOpenApp).toHaveBeenCalledWith(f.app.electronApp);
  });

  it('terminates only the verified POSIX group belonging to the launched PID', async () => {
    platform('darwin');
    const f = fixture();
    command((file, args) => {
      expect(file).toBe('ps'); expect(args).toEqual(['-p', String(f.child.pid), '-o', 'pid=,pgid=']);
      return `${f.child.pid} ${f.child.pid}\n`;
    });
    vi.mocked(process.kill).mockImplementation(() => { f.exit(); return true; });
    const closing = closeAnnexApp(f.app, 'Desk');
    await vi.advanceTimersByTimeAsync(30_000); await closing;
    expect(vi.mocked(process.kill).mock.calls).toEqual([[-f.child.pid, 'SIGKILL']]);
  });

  it('retains the fixture if termination does not observe exit', async () => {
    const f = fixture(); command(() => '');
    const closing = expect(closeAnnexApp(f.app, 'Desk')).rejects.toThrow('exit unconfirmed; retaining fixture');
    await vi.advanceTimersByTimeAsync(40_000); await closing;
    expect(untrackOpenApp).not.toHaveBeenCalled();
    expect(f.child.listenerCount('exit')).toBe(0);
  });

  it('refuses a changed launch handle before termination', async () => {
    const f = fixture(); const closing = expect(closeAnnexApp(f.app, 'Desk')).rejects.toThrow('identity changed');
    vi.mocked(f.app.electronApp.process).mockReturnValue(new EventEmitter() as ChildProcess);
    await vi.advanceTimersByTimeAsync(30_000); await closing;
    expect(execFile).not.toHaveBeenCalled(); expect(process.kill).not.toHaveBeenCalled();
  });

  it('refuses the test worker PID', async () => {
    const f = fixture(); f.child.pid = process.pid;
    await expect(closeAnnexApp(f.app, 'Desk')).rejects.toThrow('identity changed');
    expect(f.close).not.toHaveBeenCalled(); expect(execFile).not.toHaveBeenCalled();
  });

  it('refuses an invalid profile without exposing its diagnostic', async () => {
    const f = fixture(); vi.mocked(assertDisposableProfile).mockImplementation(() => { throw new Error('private-path-or-secret'); });
    await expect(closeAnnexApp(f.app, 'Desk')).rejects.toThrow(/^Owned Annex desktop profile unavailable$/);
    expect(f.close).not.toHaveBeenCalled(); expect(execFile).not.toHaveBeenCalled();
  });

  it('refuses a POSIX group that is not the launched PID', async () => {
    platform('linux');
    const f = fixture();
    command(() => `${f.child.pid} ${process.pid}\n`);
    const closing = expect(closeAnnexApp(f.app, 'Desk')).rejects.toThrow('process group unconfirmed');
    await vi.advanceTimersByTimeAsync(30_000); await closing;
    expect(process.kill).not.toHaveBeenCalled();
  });

  it('rechecks the launch handle after reading its POSIX group', async () => {
    platform('darwin'); const f = fixture();
    command(() => { vi.mocked(f.app.electronApp.process).mockReturnValue(new EventEmitter() as ChildProcess); return ''; });
    const closing = expect(closeAnnexApp(f.app, 'Desk')).rejects.toThrow('identity changed');
    await vi.advanceTimersByTimeAsync(30_000); await closing;
    expect(process.kill).not.toHaveBeenCalled();
  });

  it('bounds command failures to a fixed error without command output', async () => {
    const f = fixture();
    vi.mocked(execFile).mockImplementation(((_file: string, _args: string[], _options: unknown, done: (error: Error) => void) => {
      done(new Error('private-path-or-secret'));
    }) as unknown as typeof execFile);
    const closing = expect(closeAnnexApp(f.app, 'Studio')).rejects.toThrow(/^Owned Annex process-tree termination failed$/);
    await vi.advanceTimersByTimeAsync(30_000); await closing;
    expect(console.warn).toHaveBeenCalledExactlyOnceWith('[annex-e2e]', JSON.stringify({ event: 'close_timeout', role: 'Studio' }));
    expect(untrackOpenApp).not.toHaveBeenCalled();
  });

  it('does not expose close errors and still terminates a live owned process', async () => {
    const f = fixture(); f.close.mockRejectedValue(new Error('private-path-or-secret'));
    command(() => { f.exit(); return ''; });
    await expect(closeAnnexApp(f.app, 'Desk')).rejects.toThrow(/^Owned Annex desktop close failed$/);
    expect(console.warn).not.toHaveBeenCalled();
  });
});
