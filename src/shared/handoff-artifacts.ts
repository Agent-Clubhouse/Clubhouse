/** Files-only handoff metadata. It never supplies a source/destination path or code-apply authority. */
import { isSafeHandoffPath, validateHandoffBounds, type HandoffTransferBounds } from './handoff-manifest';
import { isHandoffBase64 } from './handoff-transfer';
import { isMachineFingerprint } from './agent-address';
import { HANDOFF_SECRET_CONTENT_MAX_BYTES, scanHandoffSecrets } from './handoff-secrets';

export const HANDOFF_ARTIFACT_ROUTES = { offers: '/api/v1/network/handoffs/artifacts/offers', transfer: '/api/v1/network/handoffs/artifacts/transfer' } as const;
/** Artifact bounds do not change project/code-handoff defaults. */
export const HANDOFF_ARTIFACT_BOUNDS = { totalBytes: 16 * 1024 ** 3, perFileBytes: 8 * 1024 ** 3, maxFiles: 1 } as const;
export const HANDOFF_ARTIFACT_CHUNK_BYTES = 2 * 1024 ** 2;
export const HANDOFF_ARTIFACT_IN_FLIGHT = 4;
export const HANDOFF_ARTIFACT_READ_LIMITS = { perPeer: 4, total: 8 } as const;
/** Explicitly advertised on both offer capabilities and the manifest reply. */
export const HANDOFF_ARTIFACT_TRANSFER = { v: 2, chunkBytes: HANDOFF_ARTIFACT_CHUNK_BYTES, inFlight: HANDOFF_ARTIFACT_IN_FLIGHT } as const;
export function supportsHandoffArtifactTransfer(raw: unknown): boolean {
  return object(raw) && Object.keys(raw).length === 3 && raw.v === HANDOFF_ARTIFACT_TRANSFER.v
    && raw.chunkBytes === HANDOFF_ARTIFACT_CHUNK_BYTES && raw.inFlight === HANDOFF_ARTIFACT_IN_FLIGHT;
}
export const HANDOFF_ARTIFACT_LIMITS = { ...HANDOFF_ARTIFACT_BOUNDS, files: 1, active: 8, perPeer: 2, records: 128, prepareMs: 15 * 60_000, retentionMs: 24 * 60 * 60_000, bodyBytes: 3 * 1024 ** 2 } as const;
export const ARTIFACT_ARCHIVE_DISCLOSURE = 'The archive contents were not unpacked or scanned.';
export const ARTIFACT_PATH_ONLY_DISCLOSURE = 'Only the file name/path was checked for secret rules. Binary, uninspectable and files over 1 MiB do not receive content checks.';
export const ARTIFACT_DETECTED_TYPES = ['zip', 'gzip', 'tar', '7z', 'rar', 'text', 'binary'] as const;
export type ArtifactFailureCode = 'invalid' | 'unsafe_entry' | 'bounds_exceeded' | 'secret_blocked' | 'changed' | 'busy' | 'hash_mismatch' | 'interrupted' | 'incompatible_peer' | 'cancelled' | 'refused' | 'filesystem_failed' | 'outcome_unknown' | 'transport_retired';
export type ArtifactHumanResult<T> = { ok: true; value: T } | { ok: false; error: { code: ArtifactFailureCode; findingClasses: string[]; indeterminate: boolean; cleanupFailed: boolean } };
export interface ArtifactFileSelection { reference: string; expiresAt: number; manifest: HandoffArtifactManifest }
export type ArtifactPickRequest = { action: 'pick' } | { action: 'offer'; reference: string; machine: string } | { action: 'cancel'; reference: string } | { action: 'cancel'; id: string };
export type ArtifactPickValue = { kind: 'selection'; selection: ArtifactFileSelection } | { kind: 'offer'; offer: HandoffArtifactOffer } | { kind: 'cancelled'; offer?: HandoffArtifactOffer };
export interface ArtifactOfferView { direction: 'sent' | 'received'; offer: HandoffArtifactOffer }
export type ArtifactSaveRequest = { action: 'save'; id: string } | { action: 'cancel'; id: string } | { action: 'decline'; id: string };
export type ArtifactSaveValue = { kind: 'saved'; offer: HandoffArtifactOffer; cleanupFailed: boolean } | { kind: 'declined'; offer: HandoffArtifactOffer; cleanupFailed: boolean } | { kind: 'cancellation-requested' };
export type ArtifactDetectedType = typeof ARTIFACT_DETECTED_TYPES[number];
export interface HandoffArtifactManifest {
  v: 1; kind: 'artifact';
  file: { name: string; size: number; sha256: string };
  inspection: { detected: ArtifactDetectedType; archive: boolean; coverage: 'raw-text' | 'path-only' };
  manifest_sha256: string;
}
/** Metadata checks can refuse early; the receiver still recomputes coverage and scans the real bytes. */
export function artifactMetadataFindings(manifest: HandoffArtifactManifest) {
  return [...scanHandoffSecrets(manifest.file.name, manifest.inspection.coverage === 'raw-text' ? new Uint8Array() : undefined),
    ...scanHandoffSecrets('artifact-metadata.json', new TextEncoder().encode(manifest.file.name))];
}
export type ArtifactState = 'sending' | 'offered' | 'transferring' | 'verified' | 'saving' | 'saved' | 'cancelled' | 'declined' | 'expired' | 'failed' | 'unknown';
export interface HandoffArtifactOffer {
  v: 1; kind: 'artifact'; id: string; createdAt: number; expiresAt: number;
  /** Main stamps the actual initiating actor and its authenticated machine. */
  from: { machine: string; actor: 'human' | 'agent' | 'dispatcher'; name: string };
  to: { machine: string };
  manifest: HandoffArtifactManifest; state: ArtifactState;
  result?: { size: number; sha256: string; disposition: 'created' | 'overwritten'; savedAt: number };
}
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const keys = (value: Record<string, unknown>, allowed: string[]) => Object.keys(value).every(key => allowed.includes(key));
const sha = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
export const isArtifactId = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
export const isArtifactName = (value: unknown): value is string => typeof value === 'string' && value.length <= 240 && !value.includes('/') && isSafeHandoffPath(value);
const machine = (value: unknown): value is string => typeof value === 'string' && value === value.toLowerCase() && isMachineFingerprint(value);
const text = (value: unknown, max = 128): value is string => typeof value === 'string' && !!value && value.length <= max
  && !Array.from(value).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127);
const invalid = (): never => { throw new Error('artifact_invalid'); };

export function parseHandoffArtifactManifest(raw: unknown, limits: HandoffTransferBounds = HANDOFF_ARTIFACT_BOUNDS): HandoffArtifactManifest {
  const bounds = validateHandoffBounds(limits);
  if (!object(raw) || !keys(raw, ['v', 'kind', 'file', 'inspection', 'manifest_sha256']) || raw.v !== 1 || raw.kind !== 'artifact'
    || !object(raw.file) || !keys(raw.file, ['name', 'size', 'sha256']) || !isArtifactName(raw.file.name)
    || !Number.isSafeInteger(raw.file.size) || Number(raw.file.size) < 0 || Number(raw.file.size) > Math.min(bounds.perFileBytes, bounds.totalBytes) || !sha(raw.file.sha256)
    || !object(raw.inspection) || !keys(raw.inspection, ['detected', 'archive', 'coverage']) || !ARTIFACT_DETECTED_TYPES.includes(raw.inspection.detected as ArtifactDetectedType)
    || typeof raw.inspection.archive !== 'boolean' || !['raw-text', 'path-only'].includes(String(raw.inspection.coverage)) || !sha(raw.manifest_sha256)) return invalid();
  if (raw.inspection.coverage === 'raw-text' && (Number(raw.file.size) > HANDOFF_SECRET_CONTENT_MAX_BYTES || raw.inspection.detected === 'binary')
    || !['text', 'binary'].includes(String(raw.inspection.detected)) && !raw.inspection.archive) return invalid();
  return structuredClone(raw) as unknown as HandoffArtifactManifest;
}
/** Fixed property order. The manifest digest is not included in its own input. */
export function canonicalHandoffArtifactManifest(raw: HandoffArtifactManifest, limits: HandoffTransferBounds = HANDOFF_ARTIFACT_BOUNDS): string {
  const value = parseHandoffArtifactManifest(raw, limits);
  return JSON.stringify({ v: 1, kind: 'artifact', file: { name: value.file.name, size: value.file.size, sha256: value.file.sha256 },
    inspection: { detected: value.inspection.detected, archive: value.inspection.archive, coverage: value.inspection.coverage } });
}
export function parseHandoffArtifactOffer(raw: unknown): HandoffArtifactOffer {
  if (!object(raw) || !keys(raw, ['v', 'kind', 'id', 'createdAt', 'expiresAt', 'from', 'to', 'manifest', 'state', 'result'])
    || raw.v !== 1 || raw.kind !== 'artifact' || !isArtifactId(raw.id) || !Number.isSafeInteger(raw.createdAt) || Number(raw.createdAt) < 0
    || !Number.isSafeInteger(raw.expiresAt) || Number(raw.expiresAt) <= Number(raw.createdAt) || Number(raw.expiresAt) > Number(raw.createdAt) + HANDOFF_ARTIFACT_LIMITS.retentionMs
    || !object(raw.from) || !keys(raw.from, ['machine', 'actor', 'name']) || !machine(raw.from.machine) || !['human', 'agent', 'dispatcher'].includes(String(raw.from.actor)) || !text(raw.from.name, 256)
    || !object(raw.to) || !keys(raw.to, ['machine']) || !machine(raw.to.machine)
    || !['sending', 'offered', 'transferring', 'verified', 'saving', 'saved', 'cancelled', 'declined', 'expired', 'failed', 'unknown'].includes(String(raw.state))) return invalid();
  const manifest = parseHandoffArtifactManifest(raw.manifest);
  if (raw.result !== undefined && (!object(raw.result) || !keys(raw.result, ['size', 'sha256', 'disposition', 'savedAt']) || raw.state !== 'saved'
    || raw.result.size !== manifest.file.size || raw.result.sha256 !== manifest.file.sha256 || !['created', 'overwritten'].includes(String(raw.result.disposition))
    || !Number.isSafeInteger(raw.result.savedAt) || Number(raw.result.savedAt) < Number(raw.createdAt))) return invalid();
  if (raw.state === 'saved' && raw.result === undefined) return invalid();
  return { ...structuredClone(raw), manifest } as unknown as HandoffArtifactOffer;
}

/** The existing offset/chunk envelope, validated before allocation or disk writes. */
export function decodeHandoffArtifactChunk(raw: unknown, offset: number, size: number, decode: (base64: string) => Uint8Array): Uint8Array {
  if (!object(raw) || !keys(raw, ['offset', 'totalBytes', 'data', 'sha256', 'eof']) || raw.offset !== offset || raw.totalBytes !== size
    || typeof raw.data !== 'string' || raw.data.length > Math.ceil(HANDOFF_ARTIFACT_CHUNK_BYTES / 3) * 4 || !sha(raw.sha256) || typeof raw.eof !== 'boolean'
    || !isHandoffBase64(raw.data)) return invalid();
  const decoded = decode(raw.data);
  if (!decoded.length || decoded.length !== Math.min(HANDOFF_ARTIFACT_CHUNK_BYTES, size - offset) || raw.eof !== (offset + decoded.length === size)) return invalid();
  return decoded; // The native receiver checks the chunk SHA256 before writing.
}

/** Human Save channel accepts one action and one opaque offer ID only. */
export function parseArtifactSaveRequest(raw: unknown): ArtifactSaveRequest {
  if (!object(raw) || Object.keys(raw).length !== 2 || !keys(raw, ['action', 'id'])
    || typeof raw.action !== 'string' || !['save', 'cancel', 'decline'].includes(raw.action) || !isArtifactId(raw.id)) return invalid();
  return { action: raw.action, id: raw.id } as ArtifactSaveRequest;
}
