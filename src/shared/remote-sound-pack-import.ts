import type { SoundEvent } from './types';

/** Only the existing named event sounds travel; this is not an archive or path API. */
export const SOUND_PACK_IMPORT_LIMITS = {
  fileBytes: 2 * 1024 * 1024,
  totalBytes: 4 * 1024 * 1024,
  bodyBytes: 6 * 1024 * 1024,
  stagedBytes: 16 * 1024 * 1024,
  reviews: 4,
  receipts: 128,
  reviewMs: 5 * 60_000,
  receiptMs: 15 * 60_000,
} as const;
export interface SoundPackImportFile { event: SoundEvent; extension: '.mp3' | '.wav' | '.ogg'; data: string }
export interface SoundPackImportMetadata { name?: string; author?: string; description?: string }
export interface SoundPackImportInput {
  packId: string;
  metadata: SoundPackImportMetadata;
  files: SoundPackImportFile[];
  mode: 'create' | 'replace';
  expectedRevision: string | null;
}
export interface SoundPackImportSummary {
  packId: string; metadata: SoundPackImportMetadata; files: Array<{ event: SoundEvent; extension: SoundPackImportFile['extension']; bytes: number }>;
  bytes: number; digest: string; mode: SoundPackImportInput['mode']; expectedRevision: string | null;
}
export interface SoundPackImportAdmission { operation: string; admission: string; expiresAt: number; summary: SoundPackImportSummary }
export interface SoundPackImportCommit { operation: string; admission: string }
export interface SoundPackImportReceipt {
  operation: string; packId: string; state: 'pending' | 'completed' | 'refused' | 'unknown'; error?: string;
}

export interface SoundPackImportCapabilities { version: 1; supported: boolean; limits: typeof SOUND_PACK_IMPORT_LIMITS }
export interface SoundPackImportCatalog {
  packs: Array<{ packId: string; revision: string | null; replaceable: boolean }>;
}

