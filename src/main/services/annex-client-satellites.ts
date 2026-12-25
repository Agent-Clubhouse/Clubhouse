/** The paired computers this one connects to, and what it keeps about each. The network code calls them satellites. */
import { WebSocket } from 'ws';
import type { AnnexProblem, AnnexProblemCode } from '../../shared/annex-problems';
import { pickFields } from '../../shared/records';
import * as annexControl from './annex-control';
import { formatAddress, type ReachAddress } from './annex-reach';
import { bracketHost } from './annex-request';
import { SatelliteLink } from './annex-satellite-link';
import type { RemoteIconRefs, RemoteIconState } from './remote-icon-fetch';

/**
 * When each machine's connection was last confirmed alive: its open and every
 * heartbeat pong (#3349). Kept in memory; written to the peer once, when the
 * connection drops, so a heartbeat costs no disk write.
 */
export const lastConfirmed = new Map<string, number>();

/** The last time the connection to `machine` was confirmed alive in this app run (ISO), if any. */
export function lastConfirmedConnectivity(machine: string): string | undefined {
  const at = lastConfirmed.get(machine.toLowerCase());
  return at === undefined ? undefined : new Date(at).toISOString();
}

export function confirmConnectivity(sat: SatelliteConnectionInternal): void {
  lastConfirmed.set(sat.fingerprint.toLowerCase(), Date.now());
}

export type SatelliteState = 'disconnected' | 'discovering' | 'connecting' | 'connected';

interface SatelliteRecord {
  id: string; // fingerprint of the satellite
  alias: string;
  icon: string;
  color: string;
  fingerprint: string;
  state: SatelliteState;
  host: string;
  mainPort: number;
  pairingPort: number;
  snapshot: SatelliteSnapshot | null;
  lastError: string | null;
}

export interface SatelliteConnection extends SatelliteRecord {
  /** Minted only by an accepted snapshot on the current owned pinned stream; never restored from cache. */
  snapshotReceipt?: string;
  /** Existing main-process connection epoch; no role data is retained here. */
  connectionGeneration?: number;
  /** Epoch ms when `snapshot` was last received from the host (#3961); absent when that is not known. */
  snapshotAt?: number;
  /** This connection's satellite said it can't build a snapshot yet, and is retrying. `snapshot` is from before, if there is one. */
  snapshotUnavailable?: boolean;
  /** Refused as not (or no longer) paired: pair again to connect. */
  needsPairing?: boolean;
  /** It tells this computer when its group project boards and rosters change (#5470). Absent: an older one, or no live connection; poll it. */
  groupChangeEvents?: boolean;
  /** It tells this computer when its repository imports change (#5470). Absent: poll them. */
  importChangeEvents?: boolean;
  /** Why the last attempt failed, and what to do. `lastError` is the same as one line. */
  problem?: AnnexProblem;
}

export interface SatelliteSnapshot {
  /** Additive complete state-change contract; absent on older peers. Untrusted until parsed. */
  agentObservation?: { version: number; lastSeq?: number; states: Record<string, unknown> };
  sessionPaused?: boolean;
  grantRequests?: import('../../shared/mobile-control').MobileGrantRequest[];
  pendingGrantRequests?: import('../../shared/grant-requests').DesktopPendingGrantRequest[];
  /** The machine this snapshot is from (#3063). */
  machine?: { fingerprint: string; name: string };
  dispatcher?: unknown;
  projects: unknown[];
  agents: Record<string, unknown[]>;
  quickAgents: Record<string, unknown[]>;
  theme: unknown;
  orchestrators: unknown;
  pendingPermissions: unknown[];
  lastSeq: number;
  plugins?: unknown[];
  protocolVersion?: number;
  snapshotVersions?: { min: number; max: number };
  groupProjects?: unknown[];
  groupProjectActions?: import('../../shared/actions/view').RemoteGroupAction[];
  bulletinDigests?: Record<string, unknown[]>;
  groupProjectMembers?: Record<string, Array<{ agentId: string; agentName: string; status: string; runtimeStatus?: import('../../shared/group-project-roster').RosterStatus; lastSeen?: string }>>;
  /** Unvalidated; read through `windowsPtyForHost`. */
  ptyHost?: unknown;
  canvasState?: Record<string, unknown>;
  appCanvasState?: unknown;
  /** Images by version, in place of the images; the icons are fetched. Absent from older satellites and reverse streams. */
  iconRefs?: RemoteIconRefs;
  /** The satellite left these out for size. A field here is unknown, not empty. */
  snapshotTruncated?: { omitted?: string[] };
}

export const satellites = new Map<string, SatelliteConnectionInternal>();
export type SatelliteStream =
  | { via: 'direct'; ws: WebSocket | null; snapshotAccepted: boolean }
  | { via: 'reverse'; trust: string | undefined; linkEpoch: number; snapshotAccepted: boolean; subscription?: annexControl.ControlSubscription };

export interface SatelliteConnectionInternal extends SatelliteRecord {
  stream?: SatelliteStream;
  reverseStreamAttempt?: string;
  snapshotUnavailable?: boolean;
  /** Minted only by an accepted snapshot on the current pinned socket; never restored from cache. */
  snapshotReceipt?: string;
  /** Epoch ms when `snapshot` was last accepted from the host; unset when no snapshot has been received this run. */
  snapshotAt?: number;
  /** The classified reason behind `lastError`. */
  problem?: { code: AnnexProblemCode; status?: number; port?: number } | null;
  /** Its socket, heartbeat and retry timer, and why retries stopped. */
  readonly link: SatelliteLink;
  reconnectAttempt: number;
  /** What Bonjour announced for it while this machine has been running (#3058). */
  discovered?: ReachAddress | null;
  /** Which of its candidate addresses the current attempt uses. */
  candidateIndex?: number;
  /** Where the current attempt's address came from. */
  candidateSource?: ReachAddress['source'];
  /** The announced address was tried since it was last announced. */
  discoveredTried?: boolean;
  /** Addresses that showed another certificate in this round of tries. */
  mismatches?: number;
  /** Icons its snapshots left out for size and were fetched instead (#3649). */
  iconState?: RemoteIconState;
  /** Loopback addresses in this round that are this machine's own Annex port (#3608): not the satellite's doing. */
  ownListenerHits?: number;
}

export function satelliteFor(machine: string): SatelliteConnectionInternal | undefined {
  const fp = machine.toLowerCase();
  for (const sat of satellites.values()) if (sat.fingerprint.toLowerCase() === fp) return sat;
  return undefined;
}

/** Whether this machine is connected to `machine` now (#3064). */
export function isMachineConnected(machine: string): boolean {
  return satelliteFor(machine)?.state === 'connected';
}

/** The pinned connection's key for `machine`, which the chat routes take. */
export function satelliteKeyFor(machine: string): string | undefined {
  return satelliteFor(machine)?.fingerprint;
}

/** The name this machine knows `machine` by. */
export function machineAlias(machine: string): string | undefined {
  return satelliteFor(machine)?.alias || undefined;
}

export function satelliteUrl(sat: SatelliteConnectionInternal, urlPath: string, scheme: 'https' | 'wss' = 'https'): string {
  return `${scheme}://${bracketHost(sat.host)}:${sat.mainPort}${urlPath}`;
}

/** A satellite connection record for a paired peer, not yet connected. */
export function newSatellite(peer: { fingerprint: string; alias: string; icon: string; color: string }, state: SatelliteState): SatelliteConnectionInternal {
  return {
    ...pickFields(peer, ['alias', 'icon', 'color', 'fingerprint']),
    id: peer.fingerprint,
    state,
    host: '',
    mainPort: 0,
    pairingPort: 0,
    snapshot: null,
    lastError: null,
    link: new SatelliteLink(peer.fingerprint),
    reconnectAttempt: 0,
    discovered: null,
    candidateIndex: 0,
  };
}

/** Where this machine is reaching (or last tried) a satellite, as `host:port`. */
export function satelliteAddress(fingerprint: string): string | undefined {
  const sat = satellites.get(fingerprint);
  return sat?.host && sat.mainPort ? formatAddress({ host: sat.host, port: sat.mainPort }) : undefined;
}
