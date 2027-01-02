import { isRecord } from './records';

/** The Node-style errno `code` on a thrown value, or `undefined` when absent or non-string. */
export function errnoCode(err: unknown): string | undefined {
  if (!isRecord(err)) return undefined;
  return typeof err.code === 'string' ? err.code : undefined;
}

/** Whether a thrown value carries the exact Node-style errno `code`. */
export function isErrno(err: unknown, code: string): boolean {
  return errnoCode(err) === code;
}

/**
 * Whether a filesystem error means nothing is at that path (`ENOENT` or `ENOTDIR`).
 * Any other failure (`EACCES`, `EIO`, `EBUSY`, `EMFILE`, …) means the entry may well
 * exist and could not be read right now.
 */
export function isMissingFile(err: unknown): boolean {
  const code = errnoCode(err);
  return code === 'ENOENT' || code === 'ENOTDIR';
}
