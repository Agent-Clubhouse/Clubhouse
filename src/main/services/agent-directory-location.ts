import { lstatSync, realpathSync } from 'node:fs';
import * as path from 'path';

export function currentDirectory(dir: string): string | undefined {
  if (!path.isAbsolute(dir)) return;
  try {
    const real = realpathSync.native(dir);
    if (lstatSync(real).isDirectory()) return real;
  } catch {
    // telemetry-exempt: a native lookup failure is not evidence of containment.
  }
}

export type DirectoryLocation = { path: string; current: boolean };

/** A resolved ancestor can reveal a possible match when the whole path is unavailable. */
export function directoryLocation(dir: string): DirectoryLocation | undefined {
  const current = currentDirectory(dir);
  if (current) return { path: current, current: true };
  // Preserve the OS interpretation of paths containing links and `..`.
  // Only a normalized spelling can be projected from an ancestor.
  const native = process.platform === 'win32' ? dir.split('/').join(path.sep) : dir;
  if (native !== path.resolve(native)) return;
  let ancestor = native;
  for (;;) {
    const parent = path.dirname(ancestor);
    if (parent === ancestor) return;
    ancestor = parent;
    const physical = currentDirectory(ancestor);
    if (physical) return { path: path.join(physical, path.relative(ancestor, native)), current: false };
  }
}
