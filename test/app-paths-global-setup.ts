import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { removeTestTempDirSync } from './temp-dir';

/**
 * One temp root per run for the electron mock's `app.getPath`, removed after the
 * run, so nothing a test saves reaches a later run or another worktree (#5060).
 * It is also the run's temp folder, so what a test forgets to delete goes too.
 * Not on Windows: long-path tests build on the length of the real one.
 * The names are short because sockets and long Windows paths go under it.
 */
export default function setup(): () => void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cht-'));
  process.env.CLUBHOUSE_TEST_APP_ROOT = root;
  const { TMPDIR } = process.env;
  if (process.platform !== 'win32') process.env.TMPDIR = root;
  return () => {
    if (TMPDIR === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = TMPDIR;
    try {
      removeTestTempDirSync(root);
    } catch (err) {
      // A file something still holds open (Windows) isn't a test failure.
      console.warn(`Could not remove ${root}: ${(err as NodeJS.ErrnoException).code}`);
    }
  };
}
