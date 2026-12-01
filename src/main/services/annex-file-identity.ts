import { createHash } from 'crypto';
export class RemoteFileError extends Error {
  constructor(public code: string) { super(code); }
}
export const fileVersion = (s: import('fs').Stats) => createHash('sha256').update(`${s.dev}:${s.ino}:${s.size}:${s.mtimeMs}:${s.ctimeMs}`).digest('hex');

export type FileAuthority = (() => Promise<void>) & { check?: () => void };
