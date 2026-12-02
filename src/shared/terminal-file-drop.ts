/** Controller-selected bytes only. Neither direction accepts a controller filesystem path. */
export const TERMINAL_FILE_DROP_LIMITS = {
  version: 1, files: 10, fileBytes: 20 * 1024 * 1024, batchBytes: 64 * 1024 * 1024,
  reservedBytes: 64 * 1024 * 1024, sessions: 8, records: 128, chunkBytes: 256 * 1024,
  retainedMs: 30 * 60_000,
} as const;
export interface TerminalDropFile { name: string; bytes: number; digest: string }
export interface TerminalDropManifest { version: 1; files: TerminalDropFile[] }
export interface LocalTerminalDropOperation { operation: string }
export interface TerminalDropAdmission { version: 1; operation: string; admission: string }
export type TerminalDropState = 'receiving' | 'inserted' | 'refused' | 'unknown';
export interface TerminalDropReceipt { version: 1; operation: string; state: TerminalDropState; files: number; error?: string }
export interface TerminalDropChunk extends TerminalDropAdmission { index: number; offset: number; data: string }

export function hasTerminalDropControl(value: string): boolean {
  return Array.from(value).some(char => { const code = char.charCodeAt(0); return code < 32 || code >= 127 && code <= 159; });
}

/** Opaque local window intent; never a host stream capability. */
export interface LocalTerminalDropIntent { version: 1; intent: string }
