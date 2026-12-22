import type { AnnexSettings } from '../../shared/types';
import { getRemoteAnnexSettingsHost } from '../services/remote-app-settings-host';
import { settingsChanged } from '../telemetry/feature-events';
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../telemetry/feature-events', () => ({ settingsChanged: vi.fn(), themeChanged: vi.fn(), popoutOpened: vi.fn(), recordToolsList: vi.fn() }));

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  BrowserWindow: {
    getAllWindows: vi.fn(() => []),
    fromWebContents: vi.fn(() => ({ isDestroyed: () => false })),
  },
}));

vi.mock('../services/preview-eligible', () => ({
  isPreviewEligible: vi.fn(() => true),
}));

vi.mock('../services/annex-settings', () => ({
  getSettings: vi.fn(() => ({ enableServer: false, enableClient: false, deviceName: 'My Mac' })),
  saveSettings: vi.fn(),
}));

vi.mock('../services/annex-server', () => ({
  start: vi.fn(),
  stop: vi.fn(),
  getStatus: vi.fn(() => ({ advertising: false, port: 0, pin: '', connectedCount: 0 })),
  regeneratePin: vi.fn(),
  broadcastThemeChanged: vi.fn(),
  disconnectPeer: vi.fn(),
  revokePeer: vi.fn(() => true),
  revokeAllPeers: vi.fn(),
}));

vi.mock('../services/annex-client', () => ({
  getSatellites: vi.fn(() => []),
  startClient: vi.fn(),
  stopClient: vi.fn(),
  scan: vi.fn(),
  connect: vi.fn(),
  forgetSatellite: vi.fn(),
  getSatellites: vi.fn(() => []),
}));

vi.mock('../services/annex-control', () => ({ refreshConnections: vi.fn() }));

vi.mock('../services/annex-peers', async original => ({
  ...await original<typeof import('../services/annex-peers')>(),
  listPeers: vi.fn(() => []),
  listPeersForDisplay: vi.fn(() => []),
  removePeer: vi.fn(() => true),
  removeAllPeers: vi.fn(),
  resetPeerStore: vi.fn(),
  keepUnreadablePairingCopies: vi.fn(),
  retryPeerStoreAfterRepair: vi.fn(),
  unlockPairing: vi.fn(),
}));

vi.mock('../services/annex-network-channel', () => ({ listMembers: vi.fn(() => [{ fingerprint: 'fp:sat', connected: true }]) }));
const membershipInit = vi.hoisted(() => ({ hooks: null as null | { connect: (fp: string) => void; endDevice: (fp: string) => void } }));
vi.mock('../services/annex-network-membership', () => ({
  initNetworkMembership: vi.fn((h: { connect: (fp: string) => void; endDevice: (fp: string) => void }) => { membershipInit.hooks = h; }),
  renameMember: vi.fn(() => true),
}));

vi.mock('../services/annex-devices', () => ({
  listDevices: vi.fn(() => [{ fingerprint: 'fp:phone', state: 'connected' }]),
  removeDevice: vi.fn(() => true),
}));

vi.mock('../services/annex-identity', () => ({
  deleteIdentity: vi.fn(),
}));

vi.mock('../services/annex-tls', () => ({
  deleteCert: vi.fn(),
}));

vi.mock('../services/log-service', () => ({
  appLog: vi.fn(),
}));

vi.mock('../util/ipc-broadcast', () => ({ onWindowBroadcast: () => () => {},
  broadcastToAllWindows: vi.fn(),
}));

import { ipcMain } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { registerAnnexHandlers, maybeStartAnnex, maybeStartAnnexClient } from './annex-handlers';
import { installTestHostEntryUrl, wrapTestHostHandler } from './__test-utils__/mock-host-event';
import * as annexSettings from '../services/annex-settings';
import * as annexServer from '../services/annex-server';
import * as annexClient from '../services/annex-client';
import * as annexControl from '../services/annex-control';
import * as annexPeers from '../services/annex-peers';
import * as annexIdentity from '../services/annex-identity';
import * as annexTls from '../services/annex-tls';
import * as annexDevices from '../services/annex-devices';
import { devicesChanged, resetDeviceSignalForTests } from '../services/annex-device-signal';
import { annexStatusChanged, resetAnnexStatusSignalForTests } from '../services/annex-status-signal';
import { appLog } from '../services/log-service';
import { broadcastToAllWindows } from '../util/ipc-broadcast';

describe('annex-handlers', () => {
  let handlers: Map<string, (...args: any[]) => any>;

  beforeEach(() => {
    vi.clearAllMocks();
    installTestHostEntryUrl();
    handlers = new Map();
    vi.mocked(ipcMain.handle).mockImplementation((channel: string, handler: any) => {
      handlers.set(channel, wrapTestHostHandler(handler));
    });
    registerAnnexHandlers();
  });

  it('registers all annex IPC handlers', () => {
    expect(handlers.has(IPC.ANNEX.GET_SETTINGS)).toBe(true);
    expect(handlers.has(IPC.ANNEX.SAVE_SETTINGS)).toBe(true);
    expect(handlers.has(IPC.ANNEX.GET_STATUS)).toBe(true);
    expect(handlers.has(IPC.ANNEX.REGENERATE_PIN)).toBe(true);
    expect(handlers.has(IPC.ANNEX.PURGE_SERVER_CONFIG)).toBe(true);
  });

  it('queues a remote save behind the local save and applies it against the committed local previous value', async () => {
    let current = { enableServer: false, enableClient: false, deviceName: 'Mac' } as AnnexSettings;
    vi.mocked(annexSettings.getSettings).mockImplementation(() => current);
    let release!: () => void;
    const disk = new Promise<void>((resolve) => { release = resolve; });
    vi.mocked(annexSettings.saveSettings).mockImplementation(async (next) => { current = next; });
    vi.mocked(annexSettings.saveSettings).mockImplementationOnce(async (next) => { await disk; current = next; });
    const local = handlers.get(IPC.ANNEX.SAVE_SETTINGS)!({}, { ...current, enableServer: true, enableClient: true });
    await vi.waitFor(() => expect(annexSettings.saveSettings).toHaveBeenCalledOnce());
    const check = vi.fn();
    const remote = getRemoteAnnexSettingsHost().save((previous) => ({ ...previous, enableServer: false, enableClient: false }), { prepare: async () => {}, check });
    await Promise.resolve();
    expect(annexSettings.saveSettings).toHaveBeenCalledOnce();
    release();
    await Promise.all([local, remote]);
    expect(annexServer.start).toHaveBeenCalledOnce();
    expect(annexServer.stop).toHaveBeenCalledOnce();
    expect(annexClient.startClient).toHaveBeenCalledOnce();
    expect(annexClient.stopClient).toHaveBeenCalledOnce();
    expect(current).toMatchObject({ enableServer: false, enableClient: false });
    expect(check).toHaveBeenCalled();
    vi.mocked(annexSettings.getSettings).mockReset().mockReturnValue({ enableServer: false, enableClient: false, deviceName: 'My Mac' } as AnnexSettings);
    vi.mocked(annexSettings.saveSettings).mockReset();
  });

  it('keeps local annex.on=false (SAVE_SETTINGS disabling server and client) behavior unchanged', async () => {
    let current = {
      enableServer: true,
      enableClient: true,
      networkEnabled: true,
      deviceName: 'My Mac',
      alias: 'My Mac',
      icon: 'computer',
      color: 'indigo',
      autoReconnect: true,
    } as AnnexSettings;
    vi.mocked(annexSettings.getSettings).mockImplementation(() => current);
    vi.mocked(annexSettings.saveSettings).mockImplementation(async (next) => { current = next; });

    await handlers.get(IPC.ANNEX.SAVE_SETTINGS)!({}, { ...current, enableServer: false, enableClient: false });

    expect(annexSettings.saveSettings).toHaveBeenCalledWith(expect.objectContaining({
      enableServer: false,
      enableClient: false,
      networkEnabled: true,
    }));
    expect(annexServer.stop).toHaveBeenCalledOnce();
    expect(annexClient.stopClient).toHaveBeenCalledOnce();
    expect(broadcastToAllWindows).toHaveBeenCalledWith(IPC.ANNEX.STATUS_CHANGED, expect.anything());
    vi.mocked(annexSettings.getSettings).mockReset().mockReturnValue({ enableServer: false, enableClient: false, deviceName: 'My Mac' } as AnnexSettings);
    vi.mocked(annexSettings.saveSettings).mockReset();
  });

  it('GET_SETTINGS delegates to annexSettings.getSettings', async () => {
    const handler = handlers.get(IPC.ANNEX.GET_SETTINGS)!;
    const result = await handler({});
    expect(annexSettings.getSettings).toHaveBeenCalled();
    expect(result).toEqual({ enableServer: false, enableClient: false, deviceName: 'My Mac' });
  });

  it('SAVE_SETTINGS reports clubhouse.settings.changed with key annex', async () => {
    vi.mocked(annexSettings.getSettings, { partial: true }).mockReturnValue({ enableServer: false, enableClient: false, deviceName: 'Mac' });
    await handlers.get(IPC.ANNEX.SAVE_SETTINGS)!({}, { enableServer: false, enableClient: false, deviceName: 'Mac' });
    expect(settingsChanged).toHaveBeenCalledWith('annex');
  });

  it('SAVE_SETTINGS starts server when enabling enableServer', async () => {
    vi.mocked(annexSettings.getSettings, { partial: true }).mockReturnValue({ enableServer: false, enableClient: false, deviceName: 'Mac' });
    const handler = handlers.get(IPC.ANNEX.SAVE_SETTINGS)!;
    await handler({}, { enableServer: true, enableClient: false, deviceName: 'Mac' });
    expect(annexServer.start).toHaveBeenCalled();
    expect(appLog).toHaveBeenCalledWith('core:annex', 'info', expect.stringContaining('started'));
  });

  it('SAVE_SETTINGS stops server when disabling enableServer', async () => {
    vi.mocked(annexSettings.getSettings, { partial: true }).mockReturnValue({ enableServer: true, enableClient: false, deviceName: 'Mac' });
    const handler = handlers.get(IPC.ANNEX.SAVE_SETTINGS)!;
    await handler({}, { enableServer: false, enableClient: false, deviceName: 'Mac' });
    expect(annexServer.stop).toHaveBeenCalled();
    expect(appLog).toHaveBeenCalledWith('core:annex', 'info', expect.stringContaining('stopped'));
  });

  it('SAVE_SETTINGS starts client when enabling enableClient', async () => {
    vi.mocked(annexSettings.getSettings, { partial: true }).mockReturnValue({ enableServer: false, enableClient: false, deviceName: 'Mac' });
    const handler = handlers.get(IPC.ANNEX.SAVE_SETTINGS)!;
    await handler({}, { enableServer: false, enableClient: true, deviceName: 'Mac' });
    expect(annexClient.startClient).toHaveBeenCalled();
  });

  it('SAVE_SETTINGS stops client when disabling enableClient', async () => {
    vi.mocked(annexSettings.getSettings, { partial: true }).mockReturnValue({ enableServer: false, enableClient: true, deviceName: 'Mac' });
    const handler = handlers.get(IPC.ANNEX.SAVE_SETTINGS)!;
    await handler({}, { enableServer: false, enableClient: false, deviceName: 'Mac' });
    expect(annexClient.stopClient).toHaveBeenCalled();
  });

  it('SAVE_SETTINGS does not start/stop when neither toggle changes', async () => {
    vi.mocked(annexSettings.getSettings, { partial: true }).mockReturnValue({ enableServer: true, enableClient: true, deviceName: 'Mac' });
    const handler = handlers.get(IPC.ANNEX.SAVE_SETTINGS)!;
    await handler({}, { enableServer: true, enableClient: true, deviceName: 'New Name' });
    expect(annexServer.start).not.toHaveBeenCalled();
    expect(annexServer.stop).not.toHaveBeenCalled();
    expect(annexClient.startClient).not.toHaveBeenCalled();
    expect(annexClient.stopClient).not.toHaveBeenCalled();
    expect(annexControl.refreshConnections).not.toHaveBeenCalled();
  });

  it.each([true, false])('SAVE_SETTINGS reconciles control retries when autoReconnect becomes %s', async (autoReconnect) => {
    const previous = { enableServer: true, enableClient: true, deviceName: 'Mac', autoReconnect: !autoReconnect };
    vi.mocked(annexSettings.getSettings, { partial: true }).mockReturnValue(previous);
    await handlers.get(IPC.ANNEX.SAVE_SETTINGS)!({}, { ...previous, autoReconnect });
    expect(annexControl.refreshConnections).toHaveBeenCalledExactlyOnceWith();
    expect(vi.mocked(annexSettings.saveSettings).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(annexControl.refreshConnections).mock.invocationCallOrder[0]);
    expect(annexServer.start).not.toHaveBeenCalled();
    expect(annexServer.stop).not.toHaveBeenCalled();
    expect(annexClient.startClient).not.toHaveBeenCalled();
    expect(annexClient.stopClient).not.toHaveBeenCalled();
    expect(annexClient.scan).not.toHaveBeenCalled();
  });

  it('SAVE_SETTINGS can enable server without client', async () => {
    vi.mocked(annexSettings.getSettings, { partial: true }).mockReturnValue({ enableServer: false, enableClient: false, deviceName: 'Mac' });
    const handler = handlers.get(IPC.ANNEX.SAVE_SETTINGS)!;
    await handler({}, { enableServer: true, enableClient: false, deviceName: 'Mac' });
    expect(annexServer.start).toHaveBeenCalled();
    expect(annexClient.startClient).not.toHaveBeenCalled();
  });

  it.each([true, false])('SAVE_SETTINGS restarts the listener and refreshes discovery when loopback becomes %s, keeping pairings', async (loopbackOnly) => {
    const previous = { enableServer: true, enableClient: true, deviceName: 'Mac', loopbackOnly: !loopbackOnly };
    vi.mocked(annexSettings.getSettings, { partial: true }).mockReturnValue(previous);
    await handlers.get(IPC.ANNEX.SAVE_SETTINGS)!({}, { ...previous, loopbackOnly });
    expect(annexSettings.saveSettings).toHaveBeenCalledWith({ ...previous, loopbackOnly });
    expect(annexServer.stop).toHaveBeenCalledExactlyOnceWith();
    expect(annexServer.start).toHaveBeenCalledExactlyOnceWith();
    expect(vi.mocked(annexServer.stop).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(annexServer.start).mock.invocationCallOrder[0]);
    expect(annexClient.scan).toHaveBeenCalledExactlyOnceWith();
    expect(annexClient.stopClient).not.toHaveBeenCalled();
    expect(annexPeers.removeAllPeers).not.toHaveBeenCalled();
    expect(annexPeers.removePeer).not.toHaveBeenCalled();
  });

  it('SAVE_SETTINGS does not start Annex just because loopback mode changes while off', async () => {
    const previous = { enableServer: false, enableClient: false, deviceName: 'Mac' };
    vi.mocked(annexSettings.getSettings, { partial: true }).mockReturnValue(previous);
    await handlers.get(IPC.ANNEX.SAVE_SETTINGS)!({}, { ...previous, loopbackOnly: true });
    expect(annexServer.start).not.toHaveBeenCalled();
    expect(annexServer.stop).not.toHaveBeenCalled();
    expect(annexClient.scan).not.toHaveBeenCalled();
    expect(annexClient.startClient).not.toHaveBeenCalled();
  });

  it('SAVE_SETTINGS can enable client without server', async () => {
    vi.mocked(annexSettings.getSettings, { partial: true }).mockReturnValue({ enableServer: false, enableClient: false, deviceName: 'Mac' });
    const handler = handlers.get(IPC.ANNEX.SAVE_SETTINGS)!;
    await handler({}, { enableServer: false, enableClient: true, deviceName: 'Mac' });
    expect(annexClient.startClient).toHaveBeenCalled();
    expect(annexServer.start).not.toHaveBeenCalled();
  });

  it('SAVE_SETTINGS can disable server while keeping client running', async () => {
    vi.mocked(annexSettings.getSettings, { partial: true }).mockReturnValue({ enableServer: true, enableClient: true, deviceName: 'Mac' });
    const handler = handlers.get(IPC.ANNEX.SAVE_SETTINGS)!;
    await handler({}, { enableServer: false, enableClient: true, deviceName: 'Mac' });
    expect(annexServer.stop).toHaveBeenCalled();
    expect(annexClient.stopClient).not.toHaveBeenCalled();
  });

  it('SAVE_SETTINGS logs error when server start fails', async () => {
    vi.mocked(annexSettings.getSettings, { partial: true }).mockReturnValue({ enableServer: false, enableClient: false, deviceName: 'Mac' });
    vi.mocked(annexServer.start).mockImplementationOnce(() => { throw new Error('port in use'); });
    const handler = handlers.get(IPC.ANNEX.SAVE_SETTINGS)!;
    await handler({}, { enableServer: true, enableClient: false, deviceName: 'Mac' });
    expect(appLog).toHaveBeenCalledWith('core:annex', 'error', expect.any(String), expect.objectContaining({
      meta: expect.objectContaining({ error: 'port in use' }),
    }));
  });

  it('SAVE_SETTINGS broadcasts status change after save', async () => {
    vi.mocked(annexSettings.getSettings, { partial: true }).mockReturnValue({ enableServer: false, enableClient: false, deviceName: 'Mac' });
    const handler = handlers.get(IPC.ANNEX.SAVE_SETTINGS)!;
    await handler({}, { enableServer: false, enableClient: false, deviceName: 'Mac' });
    expect(broadcastToAllWindows).toHaveBeenCalledWith(IPC.ANNEX.STATUS_CHANGED, expect.anything());
  });

  it('GET_STATUS delegates to annexServer.getStatus', async () => {
    const handler = handlers.get(IPC.ANNEX.GET_STATUS)!;
    const result = await handler({});
    expect(annexPeers.retryPeerStoreAfterRepair).toHaveBeenCalled();
    expect(annexServer.getStatus).toHaveBeenCalled();
    expect(result).toEqual({ advertising: false, port: 0, pin: '', connectedCount: 0 });
  });

  it('REGENERATE_PIN calls regeneratePin, broadcasts, and returns new status', async () => {
    vi.mocked(annexServer.getStatus, { partial: true }).mockReturnValue({
      advertising: true, port: 3000, pin: '1234', connectedCount: 0,
    });
    const handler = handlers.get(IPC.ANNEX.REGENERATE_PIN)!;
    const result = await handler({});
    expect(annexServer.regeneratePin).toHaveBeenCalled();
    expect(broadcastToAllWindows).toHaveBeenCalledWith(IPC.ANNEX.STATUS_CHANGED, expect.anything());
    expect(result).toEqual({ advertising: true, port: 3000, pin: '1234', connectedCount: 0 });
  });

  // --- Input validation ---

  it('rejects non-object settings for SAVE_SETTINGS', () => {
    const handler = handlers.get(IPC.ANNEX.SAVE_SETTINGS)!;
    expect(() => handler({}, 'not-object')).toThrow('must be an object');
  });

  it('rejects null for SAVE_SETTINGS', () => {
    const handler = handlers.get(IPC.ANNEX.SAVE_SETTINGS)!;
    expect(() => handler({}, null)).toThrow('must be an object');
  });

  // --- PURGE_SERVER_CONFIG ---

  it('REMOVE_PEER revokes before forgetting the outgoing connection and broadcasting the list', () => {
    const handler = handlers.get(IPC.ANNEX.REMOVE_PEER)!;
    expect(handler({}, 'fp:phone')).toBe(true);
    expect(annexServer.revokePeer).toHaveBeenCalledWith('fp:phone');
    expect(annexClient.forgetSatellite).toHaveBeenCalledWith('fp:phone');
    expect(vi.mocked(annexServer.revokePeer).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(annexClient.forgetSatellite).mock.invocationCallOrder[0]);
    expect(annexPeers.removePeer).not.toHaveBeenCalled();
    expect(broadcastToAllWindows).toHaveBeenCalledWith(IPC.ANNEX.PEERS_CHANGED, []);
  });

  it('REMOVE_PEER forgets retained outgoing state even when its pairing is already absent', () => {
    vi.mocked(annexServer.revokePeer).mockReturnValueOnce(false);
    expect(handlers.get(IPC.ANNEX.REMOVE_PEER)!({}, 'fp:gone')).toBe(false);
    expect(annexClient.forgetSatellite).toHaveBeenCalledWith('fp:gone');
    expect(broadcastToAllWindows).not.toHaveBeenCalled();
  });

  it('LIST_DEVICES answers with the one device list', () => {
    expect(handlers.get(IPC.ANNEX.LIST_DEVICES)!({})).toEqual([{ fingerprint: 'fp:phone', state: 'connected' }]);
  });

  it('starts Annex Network membership with hooks that connect to, and end, a device (#3061)', () => {
    membershipInit.hooks!.connect('fp:new');
    expect(annexClient.connect).toHaveBeenCalledWith('fp:new');
    membershipInit.hooks!.endDevice('fp:gone');
    expect(annexClient.forgetSatellite).toHaveBeenCalledWith('fp:gone');
    expect(annexServer.revokePeer).toHaveBeenCalledWith('fp:gone');
    // Revoked first, so a removed phone is told while it's still known.
    expect(vi.mocked(annexServer.revokePeer).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(annexClient.forgetSatellite).mock.invocationCallOrder[0]);
    expect(broadcastToAllWindows).toHaveBeenCalledWith(IPC.ANNEX.PEERS_CHANGED, []);
  });

  it('RENAME_DEVICE renames a network member everywhere (#3067)', async () => {
    const membershipMod = await import('../services/annex-network-membership');
    expect(handlers.get(IPC.ANNEX.RENAME_DEVICE)!({}, 'fp:m', 'Studio')).toBe(true);
    expect(membershipMod.renameMember).toHaveBeenCalledWith('fp:m', 'Studio');
  });

  it('LIST_NETWORK_MEMBERS answers with who this machine has heard from', () => {
    expect(handlers.get(IPC.ANNEX.LIST_NETWORK_MEMBERS)!({})).toEqual([{ fingerprint: 'fp:sat', connected: true }]);
  });

  it('REMOVE_DEVICE removes the device whichever way it is paired, and broadcasts the peers', () => {
    expect(handlers.get(IPC.ANNEX.REMOVE_DEVICE)!({}, 'fp:sat')).toBe(true);
    expect(annexDevices.removeDevice).toHaveBeenCalledWith('fp:sat');
    expect(broadcastToAllWindows).toHaveBeenCalledWith(IPC.ANNEX.PEERS_CHANGED, []);
  });

  it('broadcasts the device list when it changes', () => {
    vi.useFakeTimers();
    try {
      resetDeviceSignalForTests();
      registerAnnexHandlers();
      devicesChanged();
      vi.advanceTimersByTime(60);
      expect(broadcastToAllWindows).toHaveBeenCalledWith(IPC.ANNEX.DEVICES_CHANGED, [{ fingerprint: 'fp:phone', state: 'connected' }]);
    } finally {
      vi.useRealTimers();
      resetDeviceSignalForTests();
    }
  });

  it('broadcasts the status when something only it shows changes (#5470)', () => {
    vi.useFakeTimers();
    try {
      resetAnnexStatusSignalForTests();
      registerAnnexHandlers();
      vi.mocked(broadcastToAllWindows).mockClear();
      annexStatusChanged();
      vi.advanceTimersByTime(100);
      expect(vi.mocked(broadcastToAllWindows).mock.calls).toEqual([[IPC.ANNEX.STATUS_CHANGED, expect.objectContaining({ advertising: false })]]);
    } finally {
      vi.useRealTimers();
      resetAnnexStatusSignalForTests();
    }
  });

  it('REMOVE_ALL_PEERS still forgets outgoing owners when persistent revocation is blocked', () => {
    vi.mocked(annexPeers.listPeers).mockReturnValue([{ fingerprint: 'retained' }] as never);
    vi.mocked(annexClient.getSatellites).mockReturnValue([{ fingerprint: 'live-outgoing' }] as never);
    vi.mocked(annexServer.revokeAllPeers).mockImplementationOnce(() => { throw new Error('Use Reset Annex'); });
    expect(() => handlers.get(IPC.ANNEX.REMOVE_ALL_PEERS)!({})).toThrow(/Reset Annex/);
    expect(annexClient.forgetSatellite).toHaveBeenCalledWith('retained');
    expect(annexClient.forgetSatellite).toHaveBeenCalledWith('live-outgoing');
  });

  it('REMOVE_ALL_PEERS captures the pairings before revocation and forgets each outgoing owner', () => {
    const peers = ['fp:one', 'fp:two', 'fp:phone'].map((fingerprint) => ({
      fingerprint, publicKey: fingerprint, alias: fingerprint, icon: 'computer', color: 'indigo',
      pairedAt: '', lastSeen: '',
    }));
    vi.mocked(annexPeers.listPeers).mockReturnValueOnce(peers);
    vi.mocked(annexServer.revokeAllPeers).mockImplementationOnce(() => { peers.length = 0; });
    handlers.get(IPC.ANNEX.REMOVE_ALL_PEERS)!({});
    expect(annexServer.revokeAllPeers).toHaveBeenCalled();
    expect(vi.mocked(annexClient.forgetSatellite).mock.calls).toEqual([['fp:one'], ['fp:two'], ['fp:phone']]);
    expect(vi.mocked(annexServer.revokeAllPeers).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(annexClient.forgetSatellite).mock.invocationCallOrder[0]);
    expect(broadcastToAllWindows).toHaveBeenCalledWith(IPC.ANNEX.PEERS_CHANGED, []);
  });

  it('LIST_PEERS marks entries that need pairing again', () => {
    vi.mocked(annexPeers.listPeersForDisplay).mockReturnValueOnce([{ fingerprint: 'fp:old', needsPairing: true }] as never);
    expect(handlers.get(IPC.ANNEX.LIST_PEERS)!({})).toEqual([{ fingerprint: 'fp:old', needsPairing: true }]);
  });

  it('PURGE_SERVER_CONFIG stops server, deletes identity/tls/peers, and resets settings', async () => {
    vi.mocked(annexSettings.getSettings).mockReturnValue({
      enableServer: true,
      enableClient: true,
      deviceName: 'My Mac',
      alias: 'My Mac',
      icon: 'laptop',
      color: 'blue',
      autoReconnect: true,
    });

    const handler = handlers.get(IPC.ANNEX.PURGE_SERVER_CONFIG)!;
    await handler({});

    expect(annexServer.stop).toHaveBeenCalled();
    expect(annexClient.stopClient).toHaveBeenCalled();
    expect(annexIdentity.deleteIdentity).toHaveBeenCalled();
    expect(annexTls.deleteCert).toHaveBeenCalled();
    expect(annexPeers.resetPeerStore).toHaveBeenCalled();
    expect(annexSettings.saveSettings).toHaveBeenCalledWith(
      expect.objectContaining({ enableServer: false, enableClient: false }),
    );
    expect(broadcastToAllWindows).toHaveBeenCalledWith(IPC.ANNEX.STATUS_CHANGED, expect.anything());
    expect(broadcastToAllWindows).toHaveBeenCalledWith(IPC.ANNEX.PEERS_CHANGED, expect.anything());
    expect(appLog).toHaveBeenCalledWith('core:annex', 'info', expect.stringContaining('purged'));
    expect(vi.mocked(annexPeers.keepUnreadablePairingCopies).mock.invocationCallOrder[0])
      .toBeLessThan(vi.mocked(annexSettings.saveSettings).mock.invocationCallOrder[0]);
  });

  describe.each([
    ['local', () => handlers.get(IPC.ANNEX.PURGE_SERVER_CONFIG)!({}) as Promise<void>],
    ['remote', () => getRemoteAnnexSettingsHost().reset({ prepare: async () => {}, check: () => {} })],
  ])('%s reset when a recovery copy cannot be saved', (_route, reset) => {
    it('fails without stopping Annex, changing settings or removing anything', async () => {
      vi.mocked(annexPeers.keepUnreadablePairingCopies).mockImplementationOnce(() => { throw new Error('no copy'); });
      await expect(reset()).rejects.toThrow('no copy');
      expect(annexSettings.saveSettings).not.toHaveBeenCalled();
      expect(annexServer.stop).not.toHaveBeenCalled();
      expect(annexClient.stopClient).not.toHaveBeenCalled();
      expect(annexPeers.resetPeerStore).not.toHaveBeenCalled();
      expect(annexIdentity.deleteIdentity).not.toHaveBeenCalled();
      expect(annexTls.deleteCert).not.toHaveBeenCalled();
      expect(broadcastToAllWindows).not.toHaveBeenCalled();
    });
  });

  describe.each([
    ['local', () => handlers.get(IPC.ANNEX.PURGE_SERVER_CONFIG)!({}) as Promise<void>],
    ['remote', () => getRemoteAnnexSettingsHost().reset({ prepare: async () => {}, check: () => {} })],
  ])('%s reset', (_route, reset) => {
    it('stops the server and the client before the saved pairings are reset', async () => {
      await reset();
      const resetAt = vi.mocked(annexPeers.resetPeerStore).mock.invocationCallOrder[0];
      expect(vi.mocked(annexServer.stop).mock.invocationCallOrder[0]).toBeLessThan(resetAt);
      expect(vi.mocked(annexClient.stopClient).mock.invocationCallOrder[0]).toBeLessThan(resetAt);
    });

    it('fails, keeping this computer\'s identity and certificate, when the saved pairings cannot be reset', async () => {
      vi.mocked(annexPeers.resetPeerStore).mockImplementationOnce(() => { throw new Error('not reset'); });
      await expect(reset()).rejects.toThrow('not reset');
      expect(annexIdentity.deleteIdentity).not.toHaveBeenCalled();
      expect(annexTls.deleteCert).not.toHaveBeenCalled();
    });
  });

  it('a remote reset that is no longer allowed copies and changes nothing', async () => {
    const check = () => { throw new Error('not allowed'); };
    await expect(getRemoteAnnexSettingsHost().reset({ prepare: async () => {}, check })).rejects.toThrow('not allowed');
    expect(annexPeers.keepUnreadablePairingCopies).not.toHaveBeenCalled();
    expect(annexSettings.saveSettings).not.toHaveBeenCalled();
    expect(annexServer.stop).not.toHaveBeenCalled();
    expect(annexPeers.resetPeerStore).not.toHaveBeenCalled();
  });
});

describe('maybeStartAnnex', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('starts server when settings.enableServer is true', () => {
    vi.mocked(annexSettings.getSettings, { partial: true }).mockReturnValue({ enableServer: true, enableClient: false, deviceName: 'Mac' });
    maybeStartAnnex();
    expect(annexServer.start).toHaveBeenCalled();
    expect(appLog).toHaveBeenCalledWith('core:annex', 'info', expect.stringContaining('auto-started'));
  });

  it('does not start server when settings.enableServer is false', () => {
    vi.mocked(annexSettings.getSettings, { partial: true }).mockReturnValue({ enableServer: false, enableClient: false, deviceName: 'Mac' });
    maybeStartAnnex();
    expect(annexServer.start).not.toHaveBeenCalled();
  });

  it('logs error when auto-start fails', () => {
    vi.mocked(annexSettings.getSettings, { partial: true }).mockReturnValue({ enableServer: true, enableClient: false, deviceName: 'Mac' });
    vi.mocked(annexServer.start).mockImplementationOnce(() => { throw new Error('bind failed'); });
    maybeStartAnnex();
    expect(appLog).toHaveBeenCalledWith('core:annex', 'error', expect.any(String), expect.objectContaining({
      meta: expect.objectContaining({ error: 'bind failed' }),
    }));
  });
});

describe('maybeStartAnnexClient', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('starts client when enableClient is true', () => {
    vi.mocked(annexSettings.getSettings, { partial: true }).mockReturnValue({ enableServer: false, enableClient: true, deviceName: 'Mac' });
    maybeStartAnnexClient();
    expect(annexClient.startClient).toHaveBeenCalled();
    expect(appLog).toHaveBeenCalledWith('core:annex', 'info', expect.stringContaining('client auto-started'));
  });

  it('does not start client when enableClient is false', () => {
    vi.mocked(annexSettings.getSettings, { partial: true }).mockReturnValue({ enableServer: false, enableClient: false, deviceName: 'Mac' });
    maybeStartAnnexClient();
    expect(annexClient.startClient).not.toHaveBeenCalled();
  });

  it('logs error when client start fails', () => {
    vi.mocked(annexSettings.getSettings, { partial: true }).mockReturnValue({ enableServer: false, enableClient: true, deviceName: 'Mac' });
    vi.mocked(annexClient.startClient).mockImplementationOnce(() => { throw new Error('bonjour failed'); });
    maybeStartAnnexClient();
    expect(appLog).toHaveBeenCalledWith('core:annex', 'error', expect.any(String), expect.objectContaining({
      meta: expect.objectContaining({ error: 'bonjour failed' }),
    }));
  });
});
