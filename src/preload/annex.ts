import { ipcRenderer } from 'electron';
import { IPC } from '../shared/ipc-channels';
import { subscription } from './subscription';
import type { AnnexAgentUpdate } from '../shared/mobile-control';
import type { AnnexLeaveRequest } from '../shared/annex-leave-request';
import type { AnnexDevice, AnnexNetworkMemberListing, AnnexPeerListing, AnnexStatus } from '../shared/types';

export const annex = {
  annex: {
  getSettings: () =>
    ipcRenderer.invoke(IPC.ANNEX.GET_SETTINGS),
  saveSettings: (settings: { enableServer: boolean; enableClient: boolean; deviceName: string; alias: string; icon: string; color: string; autoReconnect: boolean; enabled?: boolean }) =>
    ipcRenderer.invoke(IPC.ANNEX.SAVE_SETTINGS, settings),
  getStatus: () =>
    ipcRenderer.invoke(IPC.ANNEX.GET_STATUS),
  regeneratePin: () =>
    ipcRenderer.invoke(IPC.ANNEX.REGENERATE_PIN),
  onStatusChanged: subscription<[status: AnnexStatus]>(IPC.ANNEX.STATUS_CHANGED),
  onAgentSpawned: subscription<[agent: {
    id: string;
    name: string;
    kind: 'quick';
    status: string;
    prompt: string;
    model: string | null;
    orchestrator: string | null;
    freeAgentMode: boolean;
    parentAgentId: string | null;
    projectId: string;
    headless: boolean;
  }]>(IPC.ANNEX.AGENT_SPAWNED),
  onAgentUpdated: subscription<[update: AnnexAgentUpdate]>(IPC.ANNEX.AGENT_UPDATED),
  /** Every paired device, whichever way it's paired, with where it stands (#3057). */
  listDevices: (): Promise<AnnexDevice[]> =>
    ipcRenderer.invoke(IPC.ANNEX.LIST_DEVICES),
  /** Renames a network member everywhere; false for a device that isn't a member (#3067). */
  renameDevice: (fingerprint: string, name: string): Promise<boolean> =>
    ipcRenderer.invoke(IPC.ANNEX.RENAME_DEVICE, fingerprint, name),
  /** Devices heard from on the Annex Network channel (#3060). */
  listNetworkMembers: (): Promise<AnnexNetworkMemberListing[]> =>
    ipcRenderer.invoke(IPC.ANNEX.LIST_NETWORK_MEMBERS),
  /** A removal of this computer, heard from another device and waiting for an answer here. */
  getLeaveRequest: (): Promise<AnnexLeaveRequest | null> =>
    ipcRenderer.invoke(IPC.ANNEX.GET_LEAVE_REQUEST),
  /** Leaves the network, or keeps this computer in it; false when that request is no longer waiting. */
  answerLeaveRequest: (id: string, leave: boolean): Promise<boolean> =>
    ipcRenderer.invoke(IPC.ANNEX.ANSWER_LEAVE_REQUEST, id, leave),
  /** Removes a device and ends its connections, whichever way it's paired. */
  removeDevice: (fingerprint: string): Promise<boolean> =>
    ipcRenderer.invoke(IPC.ANNEX.REMOVE_DEVICE, fingerprint),
  onDevicesChanged: subscription<[devices: AnnexDevice[]]>(IPC.ANNEX.DEVICES_CHANGED),
  listPeers: (): Promise<AnnexPeerListing[]> =>
    ipcRenderer.invoke(IPC.ANNEX.LIST_PEERS),
  removePeer: (fingerprint: string): Promise<boolean> =>
    ipcRenderer.invoke(IPC.ANNEX.REMOVE_PEER, fingerprint),
  unlockPairing: () =>
    ipcRenderer.invoke(IPC.ANNEX.UNLOCK_PAIRING),
  onPeersChanged: subscription<[peers: AnnexPeerListing[]]>(IPC.ANNEX.PEERS_CHANGED),
  onLockStateChanged: subscription<[state: { locked: boolean; remainingMs: number }]>(IPC.ANNEX.LOCK_STATE_CHANGED),
  disconnectController: (fingerprint: string) =>
    ipcRenderer.invoke(IPC.ANNEX.DISCONNECT_CONTROLLER, fingerprint),
  disableAndDisconnect: () =>
    ipcRenderer.invoke(IPC.ANNEX.DISABLE_AND_DISCONNECT),
  notifyPause: (paused: boolean) =>
    ipcRenderer.invoke(IPC.ANNEX.NOTIFY_PAUSE, paused),
  purgeServerConfig: () =>
    ipcRenderer.invoke(IPC.ANNEX.PURGE_SERVER_CONFIG),
  readDiagnosticStatus: (debug = false): Promise<unknown> =>
    ipcRenderer.invoke(IPC.ANNEX.READ_DIAGNOSTIC_STATUS, debug),
  readPeerDiagnosticStatus: (fingerprint: string, debug = false): Promise<unknown> =>
    ipcRenderer.invoke(IPC.ANNEX.READ_PEER_DIAGNOSTIC_STATUS, fingerprint, debug),
  },
};
