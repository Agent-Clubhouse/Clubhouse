/**
 * Small JSON files behind the group project host (#3356): a missing file reads
 * as its default, an unreadable or corrupt one refuses rather than being
 * replaced, and writes are atomic (temp file, flush, rename) so a crash
 * mid-write leaves the previous contents readable.
 */
import * as fsp from 'fs/promises';
import * as path from 'path';
import { replaceFile } from './settings-store';
import type { SettingsCommitPrecondition } from './settings-store';

export async function readJsonFile<T>(file: string, fallback: () => T, validate: (value: unknown) => T): Promise<T> {
  let raw: string;
  try {
    raw = await fsp.readFile(file, 'utf-8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return fallback();
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${path.basename(file)} could not be read. Its file was left unchanged.`);
  }
  return validate(parsed);
}

/**
 * `createDir: false` writes only into a folder that still exists, so a write can't bring back a removed one.
 * `compact` skips the indentation, for a file that can be large and isn't edited by hand.
 */
export async function writeJsonFile(file: string, value: unknown, options: { createDir?: boolean; compact?: boolean; precondition?: SettingsCommitPrecondition } = {}): Promise<void> {
  options.precondition?.check();
  if (options.createDir !== false) await fsp.mkdir(path.dirname(file), { recursive: true });
  const body = options.compact ? JSON.stringify(value) : JSON.stringify(value, null, 2);
  if (options.precondition) await replaceFile(file, body, undefined, options.precondition);
  else await replaceFile(file, body, undefined);
}
