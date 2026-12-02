/** Read-only host recovery presentation. No requester identity or authority is transferred. */
import type { DeletePatchArtifactRef } from './delete-patch-command';
/** Raw bytes per remote GET response; base64 plus the inline control envelope stays below 8 MiB. Storage reads remain 256 KiB. */
export const DELETE_PATCH_ARTIFACT_RESPONSE_MAX_BYTES = 4 * 1024 * 1024;
export interface DeletePatchArtifactLabel {
  format: 'exact-restore' | 'plain-patch';
  target: { projectId: string; agentId: string };
}
export interface LocalDeletePatchEntry { artifact: DeletePatchArtifactRef; output?: DeletePatchArtifactLabel }
export interface LocalDeletePatchSaveResult { state: 'saved' | 'cancelled' | 'failed' | 'unknown'; reason?: string }
export interface DeletePatchArtifactChunk { artifact: DeletePatchArtifactRef; data: string; offset: number; eof: boolean }
export function isDeletePatchArtifactLabel(value: unknown): value is DeletePatchArtifactLabel {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>, target = row.target;
  if (!['exact-restore', 'plain-patch'].includes(row.format as string) || Object.keys(row).some(key => !['format', 'target'].includes(key))
    || !target || typeof target !== 'object' || Array.isArray(target)) return false;
  const ids = target as Record<string, unknown>;
  return Object.keys(ids).length === 2 && ['projectId', 'agentId'].every(key => typeof ids[key] === 'string' && ids[key].length > 0 && ids[key].length <= 256);
}
