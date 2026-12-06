import { createHash } from 'crypto';
export class RemoteFileError extends Error {
  constructor(public code: string) { super(code); }
}
// Deliberately uses Number-rounded dev/ino for the wire/journal format. Must match
// WindowsStagedSaveMetadata.nodeVersion (Windows NTFS 64-bit file indices can exceed 2^53)
// and the Linux readVersion; do not change one side alone.
export const fileVersion = (s: import('fs').Stats) => createHash('sha256').update(`${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`).digest('hex');

export type FileAuthority = (() => Promise<void>) & { check?: () => void };
