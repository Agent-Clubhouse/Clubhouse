/** Bounded teardown for test-owned desktops; never discovers apps by name or command. */
import { execFile, type ChildProcess } from 'node:child_process';
import type { LaunchedApp } from '../launch';
import { assertDisposableProfile } from '../app-profile';
import { untrackOpenApp } from '../e2e-cleanup';

export type AnnexAppRole = 'Desk' | 'Laptop' | 'Studio';
const CLOSE_DEADLINE_MS = 30_000;
const EXIT_DEADLINE_MS = 10_000;
const exited = (child: ChildProcess): boolean => child.exitCode !== null || child.signalCode !== null;

async function deadline<T>(work: Promise<T>, ms: number): Promise<{ done: true; value: T } | { done: false }> {
  let timer: ReturnType<typeof setTimeout>;
  try {
    return await Promise.race([
      work.then((value) => ({ done: true as const, value })),
      new Promise<{ done: false }>((resolve) => { timer = setTimeout(() => resolve({ done: false }), ms); }),
    ]);
  } finally { clearTimeout(timer!); }
}

function run(file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: EXIT_DEADLINE_MS, maxBuffer: 4 * 1024 * 1024, windowsHide: true }, (error, stdout) => {
      // Never propagate command errors: they can contain arguments, paths or stderr.
      if (error) reject(new Error('Owned Annex process-tree termination failed'));
      else resolve(stdout);
    });
  });
}

async function killTree(child: ChildProcess, pid: number, assertIdentity: () => void): Promise<void> {
  assertIdentity();
  if (exited(child)) return;
  if (process.platform === 'win32') {
    // /PID is the actual Playwright launch handle, never /IM or a name pattern.
    await run('taskkill.exe', ['/PID', String(pid), '/T', '/F']);
    return;
  }
  // Playwright launches Electron in its own POSIX process group. Confirm that
  // relationship before signaling the group; never infer it from a name.
  const group = await run('ps', ['-p', String(pid), '-o', 'pid=,pgid=']);
  assertIdentity();
  if (exited(child)) return;
  const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(group);
  if (!match || Number(match[1]) !== pid || Number(match[2]) !== pid) {
    throw new Error('Owned Annex process group unconfirmed');
  }
  try { process.kill(-pid, 'SIGKILL'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw new Error('Owned Annex process-tree termination failed');
  }
}

/** Profile disposal remains the caller's job, after this observes the owned process exiting. */
export async function closeAnnexApp(app: LaunchedApp, role: AnnexAppRole): Promise<void> {
  if (role !== 'Desk' && role !== 'Laptop' && role !== 'Studio') throw new Error('Unknown Annex desktop role');
  const child = app.electronApp.process();
  const pid = child.pid;
  const profile = app.profile;
  const assertIdentity = (): void => {
    if (!Number.isSafeInteger(pid) || !pid || pid <= 0 || pid === process.pid
      || app.electronApp.process() !== child || child.pid !== pid || app.profile !== profile
      || app.userDataDir !== profile.userDataDir) throw new Error('Owned Annex desktop identity changed');
    // Keep any profile diagnostics bounded too.
    try { assertDisposableProfile(profile); }
    catch { throw new Error('Owned Annex desktop profile unavailable'); }
  };
  assertIdentity();
  let onExit: () => void;
  const exit = new Promise<void>((resolve) => {
    onExit = () => { if (exited(child)) resolve(); };
    child.on('exit', onExit); child.on('close', onExit); onExit();
  });
  try {
    // Attach handlers immediately, including when Playwright's close never settles.
    const closing = Promise.resolve().then(() => app.electronApp.close()).then(
      async () => { await exit; return true; },
      () => exited(child),
    );
    const result = await deadline(closing, CLOSE_DEADLINE_MS);
    if (result.done === false) console.warn('[annex-e2e]', JSON.stringify({ event: 'close_timeout', role }));
    if (result.done === false || !result.value) {
      if (!exited(child)) await killTree(child, pid!, assertIdentity);
      if (!(await deadline(exit, EXIT_DEADLINE_MS)).done) throw new Error('Owned Annex desktop exit unconfirmed; retaining fixture');
      if (result.done === true) throw new Error('Owned Annex desktop close failed');
    }
    untrackOpenApp(app.electronApp);
  } finally {
    child.removeListener('exit', onExit!); child.removeListener('close', onExit!);
  }
}
