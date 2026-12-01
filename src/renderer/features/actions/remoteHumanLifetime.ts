import { useAnnexClientStore } from '../../stores/annexClientStore';

/** Local observation only, never execution authority. Names and routine catalog updates do not retire it. */
export function remoteHumanLifetime(host: string, state = useAnnexClientStore.getState()): string {
  const selected = state.satellites.find(s => s.fingerprint === host);
  return JSON.stringify([selected?.id, selected?.state, selected?.connectionGeneration, selected?.needsPairing === true]);
}
export function useRemoteHumanLifetime(host: string): string {
  return useAnnexClientStore(state => remoteHumanLifetime(host, state));
}
