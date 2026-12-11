import type { ManagedErrorCode } from '../../../shared/managed-agents-types';
import { errorText, ManagedUiError } from './managedApi';

/**
 * What a failed part save or copy is known to have done. Main refusing a write
 * with a specific code means nothing was written. Anything else (a generic
 * failure, or a reply that never arrived) can come after the write applied, so
 * it is reported as unknown, never as "not saved".
 */
export type PartWriteOutcome = 'saved' | 'not-saved' | 'unknown' | 'partial';

const REFUSED: ReadonlySet<ManagedErrorCode> = new Set<ManagedErrorCode>([
  'stale', 'invalid', 'builtin_read_only', 'in_use', 'not_found', 'not_managed', 'not_permitted', 'name_taken',
]);

/** A failure is a sure "not saved" only when main refused the write with a specific reason. */
export function failedOutcome(err: unknown): 'not-saved' | 'unknown' {
  return err instanceof ManagedUiError && REFUSED.has(err.code) ? 'not-saved' : 'unknown';
}

/** The version a save started from, and what a fresh read found. */
export interface PartVersion { revision: number; name: string; description: string }

/** Copy for a failed save of an existing part. `now` is a fresh read of it, or null when that read failed. */
export function saveFailureText(err: unknown, now: PartVersion | null | undefined, opened: PartVersion): string {
  const reason = errorText(err);
  if (failedOutcome(err) === 'not-saved') return `Not saved. ${reason}`;
  if (now === undefined) return `${reason} This may or may not have saved. Reopen the part to review it before saving again.`;
  if (now === null) return `${reason} This may or may not have saved, and the part could not be read to check. Reopen it to review.`;
  if (now.revision === opened.revision && now.name === opened.name && now.description === opened.description) return `Not saved. ${reason}`;
  return `${reason} This may or may not have saved: the part now has a newer version than the one you opened. Reopen it to review before saving again.`;
}

/** Copy for a failed create. A retry could make a second part, so it says to look first. */
export function createFailureText(err: unknown): string {
  const reason = errorText(err);
  return failedOutcome(err) === 'not-saved'
    ? `Not saved. ${reason}`
    : `${reason} The part may or may not have been created. Check the library before creating it again.`;
}

/** Copy for a failed fork: no copy was seen, so one may or may not exist. */
export function copyFailureText(err: unknown): string {
  const reason = errorText(err);
  return failedOutcome(err) === 'not-saved'
    ? `Not saved. ${reason}`
    : `${reason} A copy may or may not have been made. Check the library before trying again.`;
}

/** Copy for a copy that was made but whose update failed: the partial outcome. */
export function partialCopyText(copyName: string, err: unknown): string {
  const reason = errorText(err);
  const applied = failedOutcome(err) === 'not-saved' ? 'your changes were not added to it' : 'your changes may or may not have been added to it';
  return `A copy named "${copyName}" was made in the library, but ${applied}. The shared part is unchanged. ${reason} Save as a copy again to finish that copy instead of making another.`;
}
