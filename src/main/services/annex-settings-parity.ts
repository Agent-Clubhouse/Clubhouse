/**
 * Host read/write handlers for remote Annex settings and network-member parity (#4676):
 * - GET  /api/v1/annex/settings        (annex:get-settings)
 * - GET  /api/v1/annex/network-members (annex:list-network-members)
 * - POST /api/v1/annex/devices/rename  (annex:rename-device)
 *
 * Security-sensitive pairing, trust, revocation, live PIN/status, private-route
 * peer/device listings, whole-record Annex settings overwrites, and local
 * SatelliteLockOverlay controls remain host-only in remote-parity-inventory.ts.
 */
import type { AnnexNetworkMemberListing, AnnexSettings } from '../../shared/types';
import * as annexPeers from './annex-peers';
import * as annexSettings from './annex-settings';
import * as networkChannel from './annex-network-channel';
import * as membership from './annex-network-membership';
import type { AppParityReply } from './annex-app-parity';

export const MAX_NETWORK_MEMBERS_PARITY = 256;
export const MAX_RENAME_FINGERPRINT_LENGTH = 256;
export const MAX_RENAME_DEVICE_NAME_LENGTH = 200;

export interface AnnexSettingsParityDeps {
  getSettings: () => AnnexSettings;
  listNetworkMembers: () => AnnexNetworkMemberListing[];
  assertPairingStoreWritable: () => void;
  renameMember: (fingerprint: string, name: string) => boolean;
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const refuse = (status: number, error: string): AppParityReply => ({ status, body: { error } });
const revoked = (): AppParityReply => refuse(403, 'authorization_revoked');

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasOnlyBodyKeys(body: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  return Object.keys(body).every((k) => allowed.has(k) && !FORBIDDEN_KEYS.has(k));
}

function hasControlCharacter(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(++i);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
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
    name: typeof raw.name === 'string' ? raw.name.slice(0, MAX_RENAME_DEVICE_NAME_LENGTH) : '',
    kind: raw.kind === 'phone' ? 'phone' : 'desktop',
    connected: raw.connected === true,
    memberCount: Number.isSafeInteger(raw.memberCount) && raw.memberCount >= 0 ? raw.memberCount : 0,
    lastHeard: typeof raw.lastHeard === 'string' ? raw.lastHeard.slice(0, 128) : '',
  };
}

export function createAnnexSettingsParityHost(deps: AnnexSettingsParityDeps) {
  async function readAnnexSettings(authorized: () => boolean): Promise<AppParityReply> {
    if (!authorized()) return revoked();
    const raw = deps.getSettings();
    if (!authorized()) return revoked();
    return { status: 200, body: { settings: projectAnnexSettings(raw) } };
  }

  async function listNetworkMembers(authorized: () => boolean): Promise<AppParityReply> {
    if (!authorized()) return revoked();
    const all = deps.listNetworkMembers();
    if (!authorized()) return revoked();
    const truncated = all.length > MAX_NETWORK_MEMBERS_PARITY;
    const members = all.slice(0, MAX_NETWORK_MEMBERS_PARITY).map(projectNetworkMember);
    return {
      status: 200,
      body: truncated ? { members, truncated: true } : { members },
    };
  }

  async function renameDevice(rawBody: unknown, authorized: () => boolean): Promise<AppParityReply> {
    if (!authorized()) return revoked();
    if (!isPlainRecord(rawBody) || !hasOnlyBodyKeys(rawBody, new Set(['fingerprint', 'name']))) {
      return refuse(400, 'invalid_body');
    }
    const { fingerprint, name } = rawBody;
    if (
      typeof fingerprint !== 'string'
      || fingerprint.length === 0
      || fingerprint.length > MAX_RENAME_FINGERPRINT_LENGTH
      || hasControlCharacter(fingerprint)
      || hasLoneSurrogate(fingerprint)
    ) {
      return refuse(400, 'invalid_body');
    }
    if (
      typeof name !== 'string'
      || name.length === 0
      || name.length > MAX_RENAME_DEVICE_NAME_LENGTH
      || hasControlCharacter(name)
      || hasLoneSurrogate(name)
    ) {
      return refuse(400, 'invalid_body');
    }
    if (!authorized()) return revoked();
    try {
      deps.assertPairingStoreWritable();
    } catch {
      // telemetry-exempt: unreadable or blocked peer store maps to a closed 409 refusal without leaking host paths
      if (!authorized()) return revoked();
      return refuse(409, 'peer_store_unavailable');
    }
    if (!authorized()) return revoked();
    const renamed = deps.renameMember(fingerprint, name);
    if (!authorized()) {
      return renamed
        ? { status: 409, body: { error: 'authorization_revoked_after_commit', committed: true } }
        : revoked();
    }
    return { status: 200, body: { renamed } };
  }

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
