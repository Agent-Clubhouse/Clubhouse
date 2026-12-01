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

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
export function isSoundPackImportReceipt(v: unknown, operation: string): v is SoundPackImportReceipt {
  return record(v) && Object.keys(v).every(k => ['operation', 'packId', 'state', 'error'].includes(k))
    && v.operation === operation && typeof v.packId === 'string' && v.packId.length <= 80
    && ['pending', 'completed', 'refused', 'unknown'].includes(String(v.state))
    && (v.error === undefined || typeof v.error === 'string' && /^sound_pack_[a-z_]{1,80}$/.test(v.error));
}
export function isSoundPackImportCapabilities(v: unknown): v is SoundPackImportCapabilities {
  return record(v) && v.version === 1 && typeof v.supported === 'boolean' && record(v.limits)
    && Object.entries(SOUND_PACK_IMPORT_LIMITS).every(([k, limit]) => v.limits && (v.limits as Record<string, unknown>)[k] === limit);
}
export function isSoundPackImportCatalog(v: unknown): v is SoundPackImportCatalog {
  return record(v) && Array.isArray(v.packs) && v.packs.length <= 128 && v.packs.every(p => record(p)
    && typeof p.packId === 'string' && p.packId.length > 0 && p.packId.length <= 80
    && (p.revision === null || typeof p.revision === 'string' && /^[a-f0-9]{64}$/.test(p.revision)) && typeof p.replaceable === 'boolean');
}
export function isSoundPackImportAdmission(v: unknown, input: SoundPackImportInput): v is SoundPackImportAdmission {
  if (!record(v) || typeof v.operation !== 'string' || !/^[a-f0-9-]{36}$/.test(v.operation)
    || typeof v.admission !== 'string' || !/^[a-f0-9]{64}$/.test(v.admission) || !Number.isSafeInteger(v.expiresAt)
    || !record(v.summary)) return false;
  const s = v.summary;
  return s.packId === input.packId && s.mode === input.mode && s.expectedRevision === input.expectedRevision
    && JSON.stringify(s.metadata) === JSON.stringify(input.metadata) && typeof s.digest === 'string' && /^[a-f0-9]{64}$/.test(s.digest)
    && typeof s.bytes === 'number' && s.bytes > 0 && s.bytes <= SOUND_PACK_IMPORT_LIMITS.totalBytes
    && Array.isArray(s.files) && s.files.length === input.files.length && s.files.every(f => record(f)
      && input.files.some(i => i.event === f.event && i.extension === f.extension) && typeof f.bytes === 'number'
      && f.bytes > 0 && f.bytes <= SOUND_PACK_IMPORT_LIMITS.fileBytes);
}
