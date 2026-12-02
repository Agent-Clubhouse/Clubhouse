/** Bounded, read-only transfer. Downloading is never a Save receipt or a delete receipt. */
import type { DeletePatchArtifactRef } from '../../../shared/delete-patch-command';
import { DELETE_PATCH_ARTIFACT_RESPONSE_MAX_BYTES, isDeletePatchArtifactLabel, type DeletePatchArtifactChunk, type LocalDeletePatchEntry } from '../../../shared/delete-patch-recovery';
const MAX_BYTES = 64 * 1024 * 1024, CHUNK_BYTES = DELETE_PATCH_ARTIFACT_RESPONSE_MAX_BYTES;
function validReference(ref: DeletePatchArtifactRef): boolean {
  return !!ref && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(ref.id)
    && Number.isSafeInteger(ref.bytes) && ref.bytes > 0 && ref.bytes <= MAX_BYTES && /^[a-f0-9]{64}$/.test(ref.sha256)
    && Number.isSafeInteger(ref.expiresAt) && ref.expiresAt > 0;
}
export function validateLocalDeletePatches(raw: LocalDeletePatchEntry[]): LocalDeletePatchEntry[] {
  if (!Array.isArray(raw) || raw.length > 16 || raw.some(row => !row || !validReference(row.artifact) || row.output !== undefined && !isDeletePatchArtifactLabel(row.output))
    || new Set(raw.map(row => row.artifact.id)).size !== raw.length) throw new Error('invalid_retained_patch_list');
  // Detach the port's mutable result before any asynchronous user interaction.
  return structuredClone(raw.map(row => ({ artifact: row.artifact, ...(row.output && { output: row.output }) })));
}
export interface RetainedPatchReadPort {
  read(id: string, offset: number, length: number, signal: AbortSignal): Promise<DeletePatchArtifactChunk>;
}
export async function downloadRetainedDeletePatch(port: RetainedPatchReadPort, original: DeletePatchArtifactRef, signal: AbortSignal, current: () => void): Promise<Uint8Array> {
  const reference = { ...original };
  const check = () => { current(); if (signal.aborted) throw new Error('retained_patch_transfer_retired'); if (reference.expiresAt <= Date.now()) throw new Error('retained_patch_expired'); };
  if (!validReference(reference)) throw new Error('invalid_retained_patch_reference');
  check(); const bytes = new Uint8Array(reference.bytes);
  let offset = 0;
  while (offset < bytes.length) {
    const length = Math.min(CHUNK_BYTES, bytes.length - offset);
    const page = await port.read(reference.id, offset, length, signal); check();
    const ref = page?.artifact;
    if (!ref || ref.id !== reference.id || ref.sha256 !== reference.sha256 || ref.bytes !== reference.bytes || ref.expiresAt !== reference.expiresAt
      || page.offset !== offset || page.eof !== (offset + length === bytes.length) || typeof page.data !== 'string' || page.data.length > 4 * Math.ceil(length / 3)) throw new Error('retained_patch_chunk_changed');
    let decoded: string;
    try { decoded = atob(page.data); if (btoa(decoded) !== page.data || decoded.length !== length) throw new Error('invalid_chunk'); }
    catch { throw new Error('retained_patch_chunk_changed'); }
    for (let index = 0; index < decoded.length; index++) bytes[offset + index] = decoded.charCodeAt(index);
    offset += length;
  }
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes.buffer as ArrayBuffer)); check();
  if (Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('') !== reference.sha256) throw new Error('retained_patch_digest_changed');
  return bytes;
}
export function retainedDeletePatchFilename(entry: LocalDeletePatchEntry): string {
  return `${entry.artifact.id}${entry.output?.format === 'plain-patch' ? '.patch' : entry.output?.format === 'exact-restore' ? '.clubhouse-patch' : '.recovery'}`;
}
