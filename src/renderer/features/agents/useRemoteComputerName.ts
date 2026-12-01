import { useAnnexClientStore } from '../../stores/annexClientStore';
import { isRemoteAgentId, parseNamespacedId } from '../../stores/remoteProjectStore';

/** Name the host even when a disconnected computer's details are unavailable. */
export function useRemoteComputerName(agentId: string | null | undefined): string | null {
  const satelliteId = agentId && isRemoteAgentId(agentId) ? parseNamespacedId(agentId)?.satelliteId : undefined;
  const alias = useAnnexClientStore((state) => satelliteId ? state.satellites.find((satellite) => satellite.id === satelliteId)?.alias : undefined);
  return satelliteId ? alias || 'another computer' : null;
}
