/** Another computer's Goobers instance (#4685). */
import type { RunListQuery } from '../../shared/goobers-types';
import * as goobers from '../../shared/remote-goobers-parity';
import { answer, hostCalls, matching, need, type HostSend } from './annex-host-call';

const state = matching(goobers.isRemoteGoobersStateResponse);

export function goobersParityCalls(send: HostSend) {
  const host = hostCalls(send);
  return {
    async requestGoobersState(machine: string): Promise<goobers.RemoteGoobersStateResponse> {
      return host.get(machine, goobers.GOOBERS_PARITY_STATE_PATH, answer('Goobers state', state));
    },
    async requestGoobersValidateRoot(machine: string, rootPath: string): Promise<goobers.RemoteGoobersValidateRootResponse> {
      need(goobers.isValidGoobersRootPathInput(rootPath), 'Goobers root path');
      return host.post(machine, goobers.GOOBERS_PARITY_VALIDATE_ROOT_PATH, { path: rootPath }, answer('Goobers root validation', matching(goobers.isRemoteGoobersValidateRootResponse)));
    },
    async requestGoobersListRuns(machine: string, query?: RunListQuery): Promise<goobers.RemoteGoobersListRunsResponse> {
      need(query === undefined || goobers.isValidGoobersRunListQuery(query), 'Goobers run list query');
      return host.get(machine, goobers.goobersParityRunsPath(query), answer('Goobers run list', matching(goobers.isRemoteGoobersListRunsResponse)));
    },
    async requestGoobersConnect(machine: string): Promise<goobers.RemoteGoobersConnectResponse> {
      return host.post(machine, goobers.GOOBERS_PARITY_CONNECT_PATH, {}, answer('Goobers connect', state));
    },
    async requestGoobersDisconnect(machine: string): Promise<goobers.RemoteGoobersDisconnectResponse> {
      return host.post(machine, goobers.GOOBERS_PARITY_DISCONNECT_PATH, {}, answer('Goobers disconnect', matching(goobers.isRemoteGoobersDisconnectResponse)));
    },
    async requestGoobersDaemonStart(machine: string): Promise<goobers.RemoteGoobersDaemonStartResponse> {
      return host.post(machine, goobers.GOOBERS_PARITY_DAEMON_START_PATH, {}, answer('Goobers daemon start', matching(goobers.isRemoteGoobersDaemonStartResponse)));
    },
    async requestGoobersDaemonStop(machine: string): Promise<goobers.RemoteGoobersDaemonStopResponse> {
      return host.post(machine, goobers.GOOBERS_PARITY_DAEMON_STOP_PATH, {}, answer('Goobers daemon stop', matching(goobers.isRemoteGoobersDaemonStopResponse)));
    },
  };
}
