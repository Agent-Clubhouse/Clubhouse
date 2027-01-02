/** Postcommit cleanup of unchanged images previously named by metadata.
 * An unknown/changed primary or backup keeps the files. Staged uploads are
 * uniquely named and never become cleanup candidates by directory globbing.
 */
import * as fs from 'fs';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { assertRemoteManagementAuthority } from './remote-management-authority';
import { logFailure } from './log-failure';

export interface IconReferenceFile { file: string; optional?: boolean; rows(value: unknown): unknown }
function references(files: readonly IconReferenceFile[]): Set<string> | undefined {
  const result = new Set<string>();
  try {
    for (const source of files) {
      let stat: fs.BigIntStats;
      try { stat = fs.lstatSync(source.file, { bigint: true }); }
      catch (error) { if (source.optional && (error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
      if (!stat.isFile() || stat.isSymbolicLink()) return undefined;
      const rows = source.rows(JSON.parse(fs.readFileSync(source.file, 'utf8')));
      if (!Array.isArray(rows)) return undefined;
      for (const row of rows) {
        if (!row || typeof row !== 'object' || Array.isArray(row)
          || (row.icon !== undefined && typeof row.icon !== 'string')) return undefined;
        if (row.icon) result.add(row.icon);
      }
    }
    return result;
  } catch { /* telemetry-exempt: unreadable references never authorize deletion */ return undefined; }
}
const same = (a: fs.BigIntStats, b: fs.BigIntStats) => a.dev === b.dev && a.ino === b.ino && a.mode === b.mode
  && a.nlink === b.nlink && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;

/** Capture before the metadata mutation. Invoke only after its native commit
 * and backup rotation resolve. Existing local/native commit guards stay intact. */
export function captureIconCleanup(directory: string, id: string, files: readonly IconReferenceFile[], settled: () => boolean = () => true): (() => Promise<void>) | undefined {
  const before = references(files);
  if (!before) return undefined;
  const candidates: Array<{ file: string; name: string; stat: fs.BigIntStats }> = [];
  for (const name of before) {
    if (path.basename(name) !== name || !name.startsWith(`${id}.`)) continue;
    const file = path.join(directory, name);
    try {
      const stat = fs.lstatSync(file, { bigint: true });
      if (stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1n) candidates.push({ file, name, stat });
    } catch { /* telemetry-exempt: missing/unknown old images are never cleanup authority. */ }
  }
  if (!candidates.length) return undefined;
  return async () => {
    for (const candidate of candidates) {
      try {
        assertRemoteManagementAuthority();
        if (!settled()) continue;
        const current = references(files);
        if (!current || current.has(candidate.name)) continue;
        const stat = fs.lstatSync(candidate.file, { bigint: true });
        if (!stat.isFile() || stat.isSymbolicLink() || !same(stat, candidate.stat)) continue;
        // No await between the reference/version checks and native unlink.
        assertRemoteManagementAuthority();
        if (!settled()) continue;
        await fsp.unlink(candidate.file);
      } catch (err) {
        // telemetry-exempt: a completed metadata commit stays true; uncertain cleanup retains the image.
        if ((err as NodeJS.ErrnoException | undefined)?.code !== 'ENOENT') {
          logFailure('core:agent-config', 'Failed to remove unreferenced icon file', err);
        }
      }
    }
  };
}
