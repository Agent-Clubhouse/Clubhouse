import * as path from 'path';

/** A path as a comparison key: resolved, and case-folded on Windows. Doesn't follow links. */
export function pathKey(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function samePath(a: string, b: string): boolean {
  return pathKey(a) === pathKey(b);
}
