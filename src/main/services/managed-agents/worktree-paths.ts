/** What the managed start's file checks ask about a path in an agent's folder. */
import { execFile } from 'child_process';
import * as fsp from 'fs/promises';
import * as path from 'path';

/** Whether `target` is `base` or inside it, both already absolute. */
export function isWithin(base: string, target: string): boolean {
  const rel = path.relative(base, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/**
 * Whether `target` sits inside `base` with no symlink (or junction) on the
 * way down, and still does once links are resolved. A linked skills folder
 * would make a move empty a folder outside the agent's (D48).
 */
export async function insideWithoutLinks(base: string, target: string): Promise<boolean> {
  if (!isWithin(base, target)) return false;
  let cur = base;
  for (const part of path.relative(base, target).split(path.sep).filter(Boolean)) {
    cur = path.join(cur, part);
    try {
      if ((await fsp.lstat(cur)).isSymbolicLink()) return false;
    } catch {
      // telemetry-exempt: can't be checked, so it isn't treated as safe to move from.
      return false;
    }
  }
  try {
    const [realBase, realTarget] = await Promise.all([fsp.realpath(base), fsp.realpath(target)]);
    return isWithin(realBase, realTarget);
  } catch {
    // telemetry-exempt: can't be resolved, so it isn't treated as safe to move from.
    return false;
  }
}

type TrackedFiles = { ok: true; files: string[] } | { ok: false; code: string };

/**
 * Files git tracks under `rels` in `cwd`, relative with forward slashes.
 * None when `cwd` isn't in a git checkout. Any other failure (git missing,
 * dubious ownership, a timeout, too much output) gives its error code, so a
 * caller never mistakes it for "nothing is tracked". `maxBuffer` is how much
 * output is too much.
 */
export function trackedFiles(cwd: string, rels: string[], maxBuffer = 8 * 1024 * 1024): Promise<TrackedFiles> {
  if (rels.length === 0) return Promise.resolve({ ok: true, files: [] });
  return new Promise((resolve) => {
    // LC_ALL=C keeps git's messages in English, so "not a git repository" can be recognized.
    execFile('git', ['--literal-pathspecs', 'ls-files', '-z', '--', ...rels], { cwd, timeout: 10_000, maxBuffer, windowsHide: true, env: { ...process.env, LC_ALL: 'C' } }, (err, stdout, stderr) => {
      if (err) {
        // telemetry-exempt: not a git checkout, so nothing is tracked.
        if (/not a git repository/i.test(String(stderr))) { resolve({ ok: true, files: [] }); return; }
        const e = err as NodeJS.ErrnoException & { signal?: NodeJS.Signals | null; code?: string | number | null };
        // telemetry-exempt: the caller logs the code and moves nothing.
        resolve({ ok: false, code: String(e.code ?? e.signal ?? 'unknown') });
        return;
      }
      resolve({ ok: true, files: String(stdout).split('\0').filter(Boolean).map((f) => f.replace(/\\/g, '/')) });
    });
  });
}
