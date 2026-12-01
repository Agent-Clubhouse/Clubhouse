/** Local human-window bridge. Owner keys, renderer-supplied previews, bytes and destinations are deliberately absent. */
import type { DeletePatchArtifactRef, DeletePatchOutcome, DeletePatchPreview, DeletePatchSelection } from './delete-patch-command';
import type { DeletePatchArtifactChunk, LocalDeletePatchSaveResult } from './delete-patch-recovery';
export interface DeletePatchSupport { supported: boolean; reason?: 'update_selected_host' | 'unavailable' }
export interface DeletePatchControllerBridge {
  deletePatchSupport(host: string): Promise<DeletePatchSupport>;
  deletePatchPrepare(host: string, selection: DeletePatchSelection, commandId: string): Promise<DeletePatchPreview>;
  deletePatchSubmit(host: string, commandId: string): Promise<DeletePatchOutcome>;
  deletePatchStatus(host: string, commandId: string): Promise<DeletePatchOutcome>;
  deletePatchRead(host: string, commandId: string, reference: DeletePatchArtifactRef, offset: number, length: number): Promise<DeletePatchArtifactChunk>;
  deletePatchSave(host: string, commandId: string, reference: DeletePatchArtifactRef): Promise<LocalDeletePatchSaveResult>;
}
