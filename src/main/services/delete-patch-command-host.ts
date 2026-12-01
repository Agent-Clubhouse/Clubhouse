/** Host-private review/status service. Mutation dispatch/capability release is separate. */
import { HostDeletePatchCommands } from './delete-patch-host-commands';
import { retainedPatchNativePort } from './agent-delete';
import { deletePatchArtifactRoot, hostDeletePatchArtifacts } from './delete-patch-artifact-host';
let active: { epoch: string; service: HostDeletePatchCommands } | undefined;
/** Source is the host's actual command epoch; never a request field or renderer assertion. */
export function hostDeletePatchCommands(epoch: () => string): HostDeletePatchCommands {
  const current = epoch();
  if (active?.epoch !== current) {
    active?.service.dispose();
    active = { epoch: current, service: new HostDeletePatchCommands({ epoch, artifactRoot: deletePatchArtifactRoot(), store: hostDeletePatchArtifacts(), native: retainedPatchNativePort }) };
  }
  return active!.service;
}
