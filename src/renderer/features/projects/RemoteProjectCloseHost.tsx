import { useAnnexClientStore } from '../../stores/annexClientStore';
import { useRemoteCloseStore } from './close-project';
import { RemoteProjectDialog } from './RemoteProjectDialog';

/** The close dialog for another computer's project, mounted once so it opens with the sidebar hidden. */
export function RemoteProjectCloseHost() {
  const target = useRemoteCloseStore((s) => s.target);
  const satellites = useAnnexClientStore((s) => s.satellites);
  if (!target) return null;
  return (
    <RemoteProjectDialog
      key={`${target.machine}:${target.projectId}`}
      mode="close"
      initialMachine={target.machine}
      projectId={target.projectId}
      computers={satellites.map((s) => ({ id: s.id, alias: s.alias }))}
      onDismiss={() => useRemoteCloseStore.setState({ target: null })}
    />
  );
}
