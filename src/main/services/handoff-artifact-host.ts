/** Production adapter: existing saved network computers and actual local human windows only. */
import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import { app } from 'electron';
import type { AnnexPeer } from '../../shared/types';
import * as annexClient from './annex-client';
import * as annexIdentity from './annex-identity';
import * as annexPeers from './annex-peers';
import * as annexSettings from './annex-settings';
import { savedPairingIncarnation } from './annex-pairing-incarnation';
import { verifyWindowsQuarantineRoot } from './handoff-quarantine-windows';
import { HumanArtifactService } from './handoff-artifact-service';
import { HandoffArtifactError } from './handoff-artifact-errors';
import { attachFileOfferRequests } from './file-offer-requests';

/** Paired devices refetch their snapshot when a file offer's outcome changes (#5167). Loaded lazily: the server imports this module. */
function refreshDevices(): void {
  void import('./annex-server').then(server => server.broadcastSnapshotRefresh()).catch(() => { /* telemetry-exempt: the next snapshot carries it */ });
}

/** Private durable owner; neither this value nor the incarnation is part of a projection. */
export function artifactPeerOwner(peer: AnnexPeer | undefined): string | undefined {
  if (!peer || peer.role !== 'member' || peer.kind !== 'desktop' || peer.networkPending || annexPeers.peerNeedsPairing(peer)) return undefined;
  const incarnation = savedPairingIncarnation(peer);
  if (!incarnation) return undefined; // session-only pairs cannot join the network, and never borrow saved shadows
  return createHash('sha256').update('artifact-saved-owner-v1\0').update(JSON.stringify([peer.fingerprint, annexPeers.trustOf(peer), incarnation])).digest('hex');
}
const directoryIdentity = (value: fs.BigIntStats) => [value.dev, value.ino, value.mode].join(':');
let active: { identity: string; service: HumanArtifactService } | undefined;

export function artifactHost(): HumanArtifactService {
  const identity = annexIdentity.getIdentity()?.fingerprint;
  if (!identity) throw new HandoffArtifactError('refused');
  if (active?.identity === identity) return active.service;
  const userData = app.getPath('userData');
  const directories = new Map<string, string>();
  const currentApp = () => {
    if (annexIdentity.getIdentity()?.fingerprint !== identity || app.getPath('userData') !== userData) throw new HandoffArtifactError('refused');
    try {
      for (const [name, expected] of directories) {
        const value = fs.lstatSync(name, { bigint: true });
        if (!value.isDirectory() || value.isSymbolicLink() || directoryIdentity(value) !== expected) throw new HandoffArtifactError('changed');
      }
    } catch { throw new HandoffArtifactError('changed'); }
  };
  const roots = async () => {
    const base = await fs.promises.realpath(userData); currentApp();
    const root = path.join(base, 'artifact-handoff-data'); let created = false;
    try { await fs.promises.mkdir(root, { mode: 0o700 }); created = true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    if (process.platform === 'win32') await verifyWindowsQuarantineRoot(root, created);
    const pin = (name: string, requirePrivate: boolean) => {
      const value = fs.lstatSync(name, { bigint: true });
      if (!value.isDirectory() || value.isSymbolicLink() || requirePrivate && typeof process.getuid === 'function'
        && (value.uid !== BigInt(process.getuid()) || (value.mode & 0o077n) !== 0n)) throw new HandoffArtifactError('unsafe_entry');
      const expected = directories.get(name);
      if (expected && expected !== directoryIdentity(value)) throw new HandoffArtifactError('changed');
      directories.set(name, directoryIdentity(value));
    };
    let ancestor = path.parse(root).root;
    for (const part of path.relative(ancestor, root).split(path.sep)) { pin(ancestor, false); ancestor = path.join(ancestor, part); }
    pin(root, true); currentApp();
    for (const name of ['sent', 'received']) {
      currentApp(); const child = path.join(root, name);
      try { await fs.promises.mkdir(child, { mode: 0o700 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
      currentApp(); pin(child, true);
    }
    currentApp(); return { sent: path.join(root, 'sent'), received: path.join(root, 'received') };
  };
  const service = new HumanArtifactService({ machine: identity, name: () => annexSettings.getSettings().alias, currentApp, roots,
    incomingAllowed: () => { const settings = annexSettings.getSettings(); return settings.enableServer && annexSettings.networkEnabled(settings) && !('acceptHandoffs' in settings && settings.acceptHandoffs === false); },
    peerOwner: machine => artifactPeerOwner(annexPeers.getPeer(machine)),
    captureTransport: annexClient.captureHandoffArtifactTransport });
  active = { identity, service };
  attachFileOfferRequests({ host: service, downloads: () => app.getPath('downloads'), refresh: refreshDevices,
    current: () => { if (annexIdentity.getIdentity()?.fingerprint !== identity || app.getPath('userData') !== userData) throw new HandoffArtifactError('refused'); },
    computerName: machine => annexClient.machineAlias(machine) || annexPeers.getPeer(machine)?.alias });
  return service;
}

/** At startup: offers waiting in the journal reach Needs you without opening File offers (#5167). Never creates an identity. */
export function restorePendingFileOffers(): void {
  const settings = annexSettings.getSettings();
  if (!annexIdentity.getIdentity()?.fingerprint || !settings.enableServer || !annexSettings.networkEnabled(settings)
    || ('acceptHandoffs' in settings && settings.acceptHandoffs === false)) return;
  artifactHost();
}
