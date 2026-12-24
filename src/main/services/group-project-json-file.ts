/**
 * Small JSON files behind the group project host (#3356): a missing file reads
 * as its default, an unreadable or corrupt one refuses rather than being
 * replaced, and writes are atomic (temp file, flush, rename) so a crash
 * mid-write leaves the previous contents readable.
 */
import * as fsp from 'fs/promises';
import * as path from 'path';
import { orIfMissing } from '../util/missing-file';
import { replaceFile } from './settings-store';
import type { SettingsCommitPrecondition } from './settings-store';

/** What the files kept for groups shared with other computers are called when one isn't readable. */
export const NETWORK_STATE = 'Group project network state';

/** A write for an answer that no longer holds (its pairing ended or was replaced): nothing was written. */
export class StaleAnswerError extends Error {
  constructor() { super('The answer this change came from no longer holds. Nothing was changed.'); }
}

/** Throws once `current` says the answer behind a change no longer holds. */
export function staleUnless(current: () => boolean): () => void {
  return () => { if (!current()) throw new StaleAnswerError(); };
}

/** A write that `check` can still refuse right before the file is replaced (after every wait). */
export function checkedWrite(check: (() => void) | undefined): SettingsCommitPrecondition | undefined {
  return check && { prepare: async () => { check(); }, check };
}

/**
 * `inner`, and also `current`, checked again right before the file is replaced (after every wait),
 * so a write for an answer that no longer holds leaves the saved file exactly as it was.
 */
export function whileCurrent(current: (() => boolean) | undefined, inner?: SettingsCommitPrecondition): SettingsCommitPrecondition | undefined {
  if (!current) return inner;
  const stale = staleUnless(current);
  return {
    prepare: async () => { await inner?.prepare(); stale(); },
    check: () => { inner?.check(); stale(); },
    ...(inner?.atomicCommitted && { atomicCommitted: (body: string) => inner.atomicCommitted!(body) }),
  };
}

/** Only a path that isn't there reads as false: any other failure is thrown, so it is never taken for a missing file. */
export async function pathExists(p: string): Promise<boolean> {
  try {
    await fsp.access(p);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
}

export async function readJsonFile<T>(file: string, fallback: () => T, validate: (value: unknown) => T): Promise<T> {
  const raw = await orIfMissing(fsp.readFile(file, 'utf-8'), null);
  if (raw === null) return fallback();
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

/** The rows of a version 1 list file. `what` names the file when it isn't one. */
export function listFileRows<T>(value: unknown, what: string): T[] {
  const v = value as { version?: unknown; items?: unknown } | null;
  if (!v || typeof v !== 'object' || v.version !== 1 || !Array.isArray(v.items)) throw new Error(`${what} is not a valid version 1 record.`);
  return v.items as T[];
}

/**
 * A version 1 list file, read once and then kept in memory. Whoever changes it does so one at a time.
 * `rows` checks or tidies what was saved; `unreadable` stands in for a file that can't be read, which otherwise refuses.
 */
export function storedList<T>(
  file: () => string, what: string,
  { rows = (saved) => saved, unreadable }: { rows?: (saved: T[]) => T[]; unreadable?: (err: unknown) => T[] } = {},
) {
  let items: T[] | null = null;
  const read = async (): Promise<T[]> => readJsonFile(file(), (): T[] => [], (value) => rows(listFileRows<T>(value, what)));
  return {
    /** What is in memory, or null before the first read. */
    cached: (): T[] | null => items,
    async load(): Promise<T[]> {
      if (items) return items;
      const saved = await (unreadable ? read().catch(unreadable) : read());
      // A change saved during the read is newer than what the read found.
      return (items ??= saved);
    },
    /** Kept in memory only once it is on disk. */
    async save(next: T[], precondition?: SettingsCommitPrecondition): Promise<void> {
      await writeJsonFile(file(), { version: 1, items: next }, { precondition });
      items = next;
    },
    forget(): void { items = null; },
  };
}
