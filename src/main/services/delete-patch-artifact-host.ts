/** One app-data store, independent of any project/agent/pairing lifetime. */
import { app } from 'electron';
import * as path from 'node:path';
import { DeletePatchArtifacts } from './delete-patch-artifacts';
let store: DeletePatchArtifacts | undefined;
export const deletePatchArtifactRoot = () => path.join(app.getPath('userData'), 'recovered-patches');
export function hostDeletePatchArtifacts(): DeletePatchArtifacts {
  return store ??= new DeletePatchArtifacts({ root: deletePatchArtifactRoot() });
}
