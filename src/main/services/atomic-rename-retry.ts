import * as fs from 'fs';

/**
 * Windows can refuse a rename while another process (often a virus scanner or
 * the search indexer) has the file open. Same bounded policy as settings-store's
 * `renameOver`: EPERM/EACCES/EBUSY on win32 only, six retries (about 3 seconds),
 * then the last error is rethrown so callers still fail closed.
 */
const RENAME_RETRY_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
export const RENAME_RETRY_DELAYS_MS: readonly number[] = [50, 100, 200, 400, 800, 1500];

let sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let sleepSync: (ms: number) => void = (ms) => {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
};

function retryDelay(attempt: number, error: unknown): number | undefined {
  const code = (error as NodeJS.ErrnoException)?.code;
  return process.platform === 'win32' && code && RENAME_RETRY_CODES.has(code) ? RENAME_RETRY_DELAYS_MS[attempt] : undefined;
}

/** Rename `from` over `to`, retrying transient Windows lock errors. */
export async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await fs.promises.rename(from, to);
      return;
    } catch (err) {
      const delay = retryDelay(attempt, err);
      if (delay === undefined) throw err;
      await sleep(delay);
    }
  }
}

/** Synchronous publication with the same bounded Windows lock retry policy. */
export function renameSyncWithRetry(from: string, to: string, renameSync: typeof fs.renameSync = fs.renameSync): void {
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(from, to);
      return;
    } catch (err) {
      const delay = retryDelay(attempt, err);
      if (delay === undefined) throw err;
      sleepSync(delay);
    }
  }
}

/** Replace the synchronous retry sleep for tests; returns a restore function. */
export function _setRenameSyncSleepForTesting(fn: (ms: number) => void): () => void {
  const prev = sleepSync;
  sleepSync = fn;
  return () => { sleepSync = prev; };
}

/** Replace the retry sleep (for testing only); returns a restore function. */
export function _setRenameSleepForTesting(fn: (ms: number) => Promise<void>): () => void {
  const prev = sleep;
  sleep = fn;
  return () => { sleep = prev; };
}
