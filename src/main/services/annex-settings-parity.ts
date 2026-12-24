/**
 * Host read/write handlers for remote Annex settings and network-member parity (#4676):
 * - GET  /api/v1/annex/settings        (annex:get-settings)
 * - GET  /api/v1/annex/network-members (annex:list-network-members)
 * - POST /api/v1/annex/devices/rename  (annex:rename-device)
 *
 * Security-sensitive pairing, trust, revocation, live PIN/status, private-route
 * peer/device listings, whole-record Annex settings overwrites, and local
 * SatelliteLockOverlay controls remain host-only in test/inventories/remote-parity-inventory.ts.
 */
import type { AnnexNetworkMemberListing, AnnexSettings } from '../../shared/types';
import {
  hasForbiddenAnnexDeviceNameChars,
  MAX_ANNEX_DEVICE_NAME_LENGTH,
  sanitizeAnnexDeviceName,
} from '../../shared/annex-device-name';
import * as annexPeers from './annex-peers';
import * as annexSettings from './annex-settings';
import * as networkChannel from './annex-network-channel';
import * as membership from './annex-network-membership';
import { refuse, saving, whileAuthorized } from './annex-parity-access';
import { bodyFields, invalidBody, okUnlessCut } from './annex-parity-input';
import type { ParityReply } from './annex-parity-routes';

export const MAX_NETWORK_MEMBERS_PARITY = 256;
export const MAX_RENAME_FINGERPRINT_LENGTH = 256;
export const MAX_RENAME_DEVICE_NAME_LENGTH = MAX_ANNEX_DEVICE_NAME_LENGTH;

export interface AnnexSettingsParityDeps {
  getSettings: () => AnnexSettings;
  listNetworkMembers: () => AnnexNetworkMemberListing[];
  assertPairingStoreWritable: () => void;
  renameMember: (fingerprint: string, name: string) => boolean;
}

function projectAnnexSettings(raw: AnnexSettings): AnnexSettings {
  const settings: AnnexSettings = {
    enableServer: raw.enableServer === true,
    enableClient: raw.enableClient === true,
    deviceName: typeof raw.deviceName === 'string' ? raw.deviceName.slice(0, 200) : '',
    alias: typeof raw.alias === 'string' ? raw.alias.slice(0, 200) : '',
    icon: typeof raw.icon === 'string' ? raw.icon.slice(0, 128) : 'computer',
    color: typeof raw.color === 'string' ? raw.color.slice(0, 128) : 'indigo',
    autoReconnect: raw.autoReconnect === true,
  };
  if (typeof raw.loopbackOnly === 'boolean') settings.loopbackOnly = raw.loopbackOnly;
  if (typeof raw.reachableAs === 'string') settings.reachableAs = raw.reachableAs.slice(0, 1024);
  if (typeof raw.networkEnabled === 'boolean') settings.networkEnabled = raw.networkEnabled;
  if (typeof raw.acceptHandoffs === 'boolean') settings.acceptHandoffs = raw.acceptHandoffs;
  if (typeof raw.statusDebug === 'boolean') settings.statusDebug = raw.statusDebug;
  return settings;
}

function projectNetworkMember(raw: AnnexNetworkMemberListing): AnnexNetworkMemberListing {
  return {
    fingerprint: typeof raw.fingerprint === 'string' ? raw.fingerprint.slice(0, MAX_RENAME_FINGERPRINT_LENGTH) : '',
    name: sanitizeAnnexDeviceName(raw.name),
    kind: raw.kind === 'phone' ? 'phone' : 'desktop',
    connected: raw.connected === true,
    memberCount: Number.isSafeInteger(raw.memberCount) && raw.memberCount >= 0 ? raw.memberCount : 0,
    lastHeard: typeof raw.lastHeard === 'string' ? raw.lastHeard.slice(0, 128) : '',
  };
}

function nameFrom(value: unknown, maxLength: number): string {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength && !hasForbiddenAnnexDeviceNameChars(value) ? value : invalidBody();
}

export function createAnnexSettingsParityHost(deps: AnnexSettingsParityDeps) {
  const readAnnexSettings = (authorized: () => boolean): Promise<ParityReply> => whileAuthorized(authorized, async ({ step }) => (
    { status: 200, body: { settings: projectAnnexSettings(await step(() => deps.getSettings())) } }
  ));

  const listNetworkMembers = (authorized: () => boolean): Promise<ParityReply> => whileAuthorized(authorized, async ({ step }) => {
    const all = await step(() => deps.listNetworkMembers());
    return okUnlessCut({ members: all.slice(0, MAX_NETWORK_MEMBERS_PARITY).map(projectNetworkMember) }, all.length > MAX_NETWORK_MEMBERS_PARITY);
  });

  const renameDevice = (body: unknown, authorized: () => boolean): Promise<ParityReply> => whileAuthorized(authorized, async (access) => {
    const fields = bodyFields(body, ['fingerprint', 'name']);
    const fingerprint = nameFrom(fields.fingerprint, MAX_RENAME_FINGERPRINT_LENGTH);
    const name = nameFrom(fields.name, MAX_RENAME_DEVICE_NAME_LENGTH);
    await access.step(() => deps.assertPairingStoreWritable(), () => refuse(409, 'peer_store_unavailable'));
    return saving(access, async ({ made }) => {
      const renamed = deps.renameMember(fingerprint, name);
      if (renamed) made();
      return { status: 200, body: { renamed } };
    });
  });

  return {
    readAnnexSettings,
    listNetworkMembers,
    renameDevice,
  };
}

/** Builds the default host wired with lazy service wrappers (never eager references). */
export function createDefaultAnnexSettingsParityHost() {
  return createAnnexSettingsParityHost({
    getSettings: () => annexSettings.getSettings(),
    listNetworkMembers: () => networkChannel.listMembers(),
    assertPairingStoreWritable: () => annexPeers.assertPairingStoreWritable(),
    renameMember: (fingerprint, name) => membership.renameMember(fingerprint, name),
  });
}
