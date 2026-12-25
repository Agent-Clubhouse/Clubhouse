/** The production private-owner and host-boundary adapter; real local FS pinning, synthetic network/settings. */
import { removeTestTempDirSync } from '../../../test/temp-dir';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { AnnexPeer } from '../../shared/types';
import type { HumanArtifactOptions } from './handoff-artifact-service';
import type { FileOfferDeps } from './file-offer-requests';

const state = vi.hoisted(() => ({
  userData: '/unused-artifact-host-fixture',
  downloads: '/unused-downloads-fixture',
  identity: undefined as { fingerprint: string } | undefined,
  settings: { alias: 'My Computer', enableServer: true } as { alias: string; enableServer: boolean; acceptHandoffs?: boolean },
  networkEnabled: true,
  peers: new Map<string, AnnexPeer>(),
  machineAliases: new Map<string, string>(),
  hostConfigs: [] as HumanArtifactOptions[],
  fileOfferCalls: [] as FileOfferDeps[],
  verifyWinRoot: vi.fn(async () => {}),
  captureTransport: vi.fn(),
  broadcastRefresh: vi.fn(),
  idSeq: 0,
}));

vi.mock('fs', async original => ({ ...await original<typeof import('fs')>() }));
vi.mock('electron', () => ({
  app: { getPath: (name: string) => name === 'downloads' ? state.downloads : state.userData },
}));
vi.mock('./annex-client', () => ({
  captureHandoffArtifactTransport: state.captureTransport,
  machineAlias: (machine: string) => state.machineAliases.get(machine),
}));
vi.mock('./annex-identity', () => ({ getIdentity: () => state.identity }));
vi.mock('./annex-settings', () => ({
  getSettings: () => state.settings,
  networkEnabled: () => state.networkEnabled,
}));
vi.mock('./annex-peers', () => ({
  getPeer: (machine: string) => state.peers.get(machine),
  peerNeedsPairing: (peer: { tlsCertificateFingerprint?: string }) => !peer.tlsCertificateFingerprint,
  trustOf: (peer: { tlsCertificateFingerprint?: string }) => peer.tlsCertificateFingerprint,
}));
vi.mock('./handoff-quarantine-windows', () => ({ verifyWindowsQuarantineRoot: state.verifyWinRoot }));
vi.mock('./handoff-artifact-service', () => ({
  HumanArtifactService: vi.fn(function (this: Record<string, unknown>, opts: HumanArtifactOptions) {
    state.hostConfigs.push(opts);
    this.options = opts;
  }),
}));
vi.mock('./file-offer-requests', () => ({
  attachFileOfferRequests: vi.fn((deps: FileOfferDeps) => { state.fileOfferCalls.push(deps); }),
}));
vi.mock('./annex-server', () => ({
  broadcastSnapshotRefresh: state.broadcastRefresh,
}));

import { artifactHost, artifactPeerOwner, restorePendingFileOffers } from './handoff-artifact-host';
import { loadHandoffArtifactHost } from './handoff-route-registry';
import { copySavedPairing, decodeSavedPairing, encodeSavedPairings, freshSavedPairing, savedPairingIncarnation } from './annex-pairing-incarnation';
import { HandoffArtifactError } from './handoff-artifact-errors';

let tempRoot: string;
const nextIdentity = () => {
  const hex = (++state.idSeq).toString(16).padStart(2, '0');
  return Array(16).fill(hex).join(':');
};
const peer = () => ({
  fingerprint: Array(32).fill('aa').join(':'),
  alias: 'Computer',
  publicKey: 'public',
  icon: 'computer',
  color: 'indigo',
  role: 'member',
  kind: 'desktop',
  pairedAt: 'same',
  lastSeen: 'same',
  tlsCertificateFingerprint: 'CERTIFICATE',
} as AnnexPeer);

beforeEach(() => {
  // Use native realpath so Windows 8.3 short paths (e.g. RUNNER~1) match fs.promises.realpath().
  tempRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-host-')));
  state.userData = path.join(tempRoot, 'userdata');
  state.downloads = path.join(tempRoot, 'downloads');
  fs.mkdirSync(state.userData, { mode: 0o700 });
  fs.mkdirSync(state.downloads, { mode: 0o700 });
  state.identity = { fingerprint: nextIdentity() };
  state.settings = { alias: 'My Computer', enableServer: true };
  state.networkEnabled = true;
  state.peers.clear();
  state.machineAliases.clear();
  state.hostConfigs.length = 0;
  state.fileOfferCalls.length = 0;
  state.verifyWinRoot.mockClear();
  state.broadcastRefresh.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
  removeTestTempDirSync(tempRoot);
});

it('survives actual private-record encode/reload and trusted cosmetic copies without projecting owner or incarnation', () => {
  const original = freshSavedPairing(peer()), owner = artifactPeerOwner(original)!;
  const reloaded = decodeSavedPairing(JSON.parse(encodeSavedPairings([original]))[0]);
  expect(owner).toMatch(/^[a-f0-9]{64}$/); expect(artifactPeerOwner(reloaded)).toBe(owner);
  expect(artifactPeerOwner(copySavedPairing(original, { ...original, alias: 'Updated alias', lastSeen: 'later' }))).toBe(owner);
  expect(JSON.stringify(original)).not.toContain(savedPairingIncarnation(original)); expect(JSON.stringify(original)).not.toContain(owner);
});

it('replaces the private artifact owner on equal-scalar re-PIN and never borrows a saved shadow for a session copy', () => {
  const original = freshSavedPairing(peer()), replacement = freshSavedPairing(original);
  expect(replacement).toEqual(original); expect(artifactPeerOwner(replacement)).not.toBe(artifactPeerOwner(original));
  expect(artifactPeerOwner({ ...original })).toBeUndefined(); expect(artifactPeerOwner(undefined)).toBeUndefined();
});

it.each([{ role: 'controller' }, { kind: 'phone' }, { networkPending: true }, { tlsCertificateFingerprint: undefined }])('refuses non-network saved admission %j', override => {
  expect(artifactPeerOwner(freshSavedPairing({ ...peer(), ...override } as AnnexPeer))).toBeUndefined();
});

it('registers its lazy route binding on load, requires identity, and caches per identity', async () => {
  const bindings = await loadHandoffArtifactHost();
  expect(bindings.artifactHost).toBe(artifactHost);
  expect(Object.keys(bindings)).toEqual(['artifactHost']);

  const savedId = state.identity;
  state.identity = undefined;
  expect(() => artifactHost()).toThrow(HandoffArtifactError);
  expect(() => artifactHost()).toThrow('artifact_refused');

  state.identity = savedId;
  const first = artifactHost();
  const second = artifactHost();
  expect(second).toBe(first);
  expect(state.hostConfigs).toHaveLength(1);
  expect(state.fileOfferCalls).toHaveLength(1);

  // Rotating identity must instantiate a fresh host and re-attach file offer requests.
  state.identity = { fingerprint: nextIdentity() };
  const rotated = artifactHost();
  expect(rotated).not.toBe(first);
  expect(state.hostConfigs).toHaveLength(2);
  expect(state.fileOfferCalls).toHaveLength(2);
});

it('wires incomingAllowed, name, peerOwner, and file-offer callbacks accurately', async () => {
  const saved = freshSavedPairing(peer());
  state.peers.set(saved.fingerprint, saved);
  artifactHost();
  const opts = state.hostConfigs.at(-1)!;
  const offers = state.fileOfferCalls.at(-1)!;

  expect(opts.name()).toBe('My Computer');
  expect(opts.peerOwner(saved.fingerprint)).toBe(artifactPeerOwner(saved));
  expect(opts.peerOwner('unknown')).toBeUndefined();

  // incomingAllowed truth table
  state.settings = { alias: 'My Computer', enableServer: true };
  state.networkEnabled = true;
  expect(opts.incomingAllowed()).toBe(true);
  state.settings = { alias: 'My Computer', enableServer: true, acceptHandoffs: true };
  expect(opts.incomingAllowed()).toBe(true);
  state.settings = { alias: 'My Computer', enableServer: true, acceptHandoffs: false };
  expect(opts.incomingAllowed()).toBe(false);
  state.settings = { alias: 'My Computer', enableServer: false, acceptHandoffs: true };
  expect(opts.incomingAllowed()).toBe(false);
  state.settings = { alias: 'My Computer', enableServer: true, acceptHandoffs: true };
  state.networkEnabled = false;
  expect(opts.incomingAllowed()).toBe(false);

  // attachFileOfferRequests callbacks
  expect(offers.downloads()).toBe(state.downloads);
  expect(offers.computerName(saved.fingerprint)).toBe('Computer');
  state.machineAliases.set(saved.fingerprint, 'Live Alias');
  expect(offers.computerName(saved.fingerprint)).toBe('Live Alias');
  expect(offers.computerName('missing')).toBeUndefined();

  // current() guard on file-offer adapter
  expect(() => offers.current()).not.toThrow();
  const origUserData = state.userData;
  state.userData = path.join(tempRoot, 'other-userdata');
  expect(() => offers.current()).toThrow('artifact_refused');
  state.userData = origUserData;
  const origId = state.identity;
  state.identity = { fingerprint: nextIdentity() };
  expect(() => offers.current()).toThrow('artifact_refused');
  state.identity = origId;
  expect(() => offers.current()).not.toThrow();

  offers.refresh();
  await vi.waitFor(() => expect(state.broadcastRefresh).toHaveBeenCalledTimes(1));
});

it('creates, pins, and verifies private sent/received roots and detects identity, userData, or directory tampering', async () => {
  artifactHost();
  const opts = state.hostConfigs.at(-1)!;
  const { sent, received } = await opts.roots();

  expect(sent).toBe(path.join(state.userData, 'artifact-handoff-data', 'sent'));
  expect(received).toBe(path.join(state.userData, 'artifact-handoff-data', 'received'));
  expect(fs.statSync(sent).isDirectory()).toBe(true);
  expect(fs.statSync(received).isDirectory()).toBe(true);
  if (process.platform !== 'win32') expect(state.verifyWinRoot).not.toHaveBeenCalled();

  // Calling roots() again on intact directories succeeds without error.
  await expect(opts.roots()).resolves.toEqual({ sent, received });
  expect(() => opts.currentApp()).not.toThrow();

  // Changing identity or userData invalidates currentApp() with 'refused'.
  const origId = state.identity;
  state.identity = { fingerprint: nextIdentity() };
  expect(() => opts.currentApp()).toThrow('artifact_refused');
  state.identity = origId;

  const origUserData = state.userData;
  state.userData = path.join(tempRoot, 'changed-userdata');
  expect(() => opts.currentApp()).toThrow('artifact_refused');
  state.userData = origUserData;
  expect(() => opts.currentApp()).not.toThrow();

  // Replacing a pinned child directory with a new directory (different inode) triggers 'changed' in both currentApp() and roots().
  const backupSent = path.join(tempRoot, 'sent-moved');
  fs.renameSync(sent, backupSent);
  fs.mkdirSync(sent, { mode: 0o700 });
  expect(() => opts.currentApp()).toThrow('artifact_changed');
  await expect(opts.roots()).rejects.toMatchObject({ code: 'changed' });

  // Restoring original directory makes currentApp() pass again, then replacing with a file fails with 'changed'.
  fs.rmdirSync(sent);
  fs.renameSync(backupSent, sent);
  expect(() => opts.currentApp()).not.toThrow();
  fs.rmdirSync(sent);
  fs.writeFileSync(sent, 'not a dir');
  expect(() => opts.currentApp()).toThrow('artifact_changed');
});

it('detects tampered ancestor directory pinned during roots()', async () => {
  const nestedUserData = path.join(tempRoot, 'nested-parent', 'userdata');
  fs.mkdirSync(nestedUserData, { recursive: true, mode: 0o700 });
  state.userData = nestedUserData;
  artifactHost();
  const opts = state.hostConfigs.at(-1)!;
  await opts.roots();
  expect(() => opts.currentApp()).not.toThrow();

  // Mutating ONLY the ancestor directory (mode on POSIX, or full swap on Windows) without touching sent/received must trip currentApp().
  const parentDir = path.join(tempRoot, 'nested-parent');
  if (process.platform !== 'win32') {
    fs.chmodSync(parentDir, 0o750);
    expect(() => opts.currentApp()).toThrow('artifact_changed');
  } else {
    const movedParent = path.join(tempRoot, 'moved-parent');
    fs.renameSync(parentDir, movedParent);
    fs.mkdirSync(path.join(parentDir, 'userdata', 'artifact-handoff-data', 'sent'), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(parentDir, 'userdata', 'artifact-handoff-data', 'received'), { recursive: true, mode: 0o700 });
    expect(() => opts.currentApp()).toThrow('artifact_changed');
  }
});

it('invokes verifyWindowsQuarantineRoot only when running on win32', async () => {
  const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
  try {
    artifactHost();
    const opts = state.hostConfigs.at(-1)!;
    const { sent } = await opts.roots();
    const root = path.dirname(sent);
    expect(state.verifyWinRoot).toHaveBeenCalledWith(root, true);
    await opts.roots();
    expect(state.verifyWinRoot).toHaveBeenCalledWith(root, false);
  } finally {
    platformSpy.mockRestore();
  }
});

it.skipIf(process.platform === 'win32')('refuses symlinks, non-directories, wrong uid, and group/world permissions on private artifact roots', async () => {
  const root = path.join(state.userData, 'artifact-handoff-data');

  // Group/world readable root -> unsafe_entry
  fs.mkdirSync(root, { mode: 0o755 });
  fs.chmodSync(root, 0o755);
  artifactHost();
  await expect(state.hostConfigs.at(-1)!.roots()).rejects.toMatchObject({ code: 'unsafe_entry' });
  fs.chmodSync(root, 0o700);

  // Symlink for sent -> unsafe_entry
  const outside = path.join(tempRoot, 'outside-dir');
  fs.mkdirSync(outside, { mode: 0o700 });
  fs.symlinkSync(outside, path.join(root, 'sent'));
  state.identity = { fingerprint: nextIdentity() };
  artifactHost();
  await expect(state.hostConfigs.at(-1)!.roots()).rejects.toMatchObject({ code: 'unsafe_entry' });
  fs.unlinkSync(path.join(root, 'sent'));

  // Regular file for received -> unsafe_entry
  fs.writeFileSync(path.join(root, 'received'), 'file');
  state.identity = { fingerprint: nextIdentity() };
  artifactHost();
  await expect(state.hostConfigs.at(-1)!.roots()).rejects.toMatchObject({ code: 'unsafe_entry' });
  fs.unlinkSync(path.join(root, 'received'));

  // Foreign uid on private root -> unsafe_entry
  const origLstat = fs.lstatSync;
  const uidSpy = vi.spyOn(fs, 'lstatSync').mockImplementation(((target: fs.PathLike, opts?: { bigint?: boolean }) => {
    const stat = origLstat(target, opts as { bigint: true });
    if (String(target) === root && opts?.bigint) {
      return new Proxy(stat, { get(t, key) { return key === 'uid' ? BigInt(process.getuid!() + 1) : Reflect.get(t, key); } });
    }
    return stat;
  }) as typeof fs.lstatSync);
  try {
    state.identity = { fingerprint: nextIdentity() };
    artifactHost();
    await expect(state.hostConfigs.at(-1)!.roots()).rejects.toMatchObject({ code: 'unsafe_entry' });
  } finally {
    uidSpy.mockRestore();
  }
});

it('rechecks currentApp() at every async step of roots() before proceeding to subsequent mkdir calls', async () => {
  // 1. Identity changes during realpath -> must fail before any mkdir
  const origRealpath = fs.promises.realpath;
  const mkdirProbe = vi.spyOn(fs.promises, 'mkdir');
  const realpathSpy = vi.spyOn(fs.promises, 'realpath').mockImplementationOnce(async (p) => {
    const result = await origRealpath(p);
    state.identity = { fingerprint: nextIdentity() };
    return result;
  });
  try {
    artifactHost();
    await expect(state.hostConfigs.at(-1)!.roots()).rejects.toMatchObject({ code: 'refused' });
    expect(mkdirProbe).not.toHaveBeenCalled();
  } finally {
    realpathSpy.mockRestore();
    mkdirProbe.mockRestore();
  }

  // 2. Identity changes during mkdir of root (1), sent (2), or received (3) -> must stop before creating the next folder
  for (const triggerCall of [1, 2, 3]) {
    const freshData = path.join(tempRoot, `step-${triggerCall}`);
    fs.mkdirSync(freshData, { mode: 0o700 });
    state.userData = freshData;
    state.identity = { fingerprint: nextIdentity() };
    const origMkdir = fs.promises.mkdir;
    let calls = 0;
    const mkdirSpy = vi.spyOn(fs.promises, 'mkdir').mockImplementation((async (p: fs.PathLike, o?: fs.MakeDirectoryOptions) => {
      const res = await origMkdir(p, o);
      if (++calls === triggerCall) state.identity = { fingerprint: nextIdentity() };
      return res;
    }) as typeof fs.promises.mkdir);
    try {
      artifactHost();
      await expect(state.hostConfigs.at(-1)!.roots()).rejects.toMatchObject({ code: 'refused' });
      expect(calls).toBe(triggerCall);
    } finally {
      mkdirSpy.mockRestore();
    }
  }
});

it('restorePendingFileOffers initializes host only when identity, server, network, and acceptHandoffs allow it', () => {
  // Missing identity -> no host created
  const id = state.identity;
  state.identity = undefined;
  restorePendingFileOffers();
  expect(state.hostConfigs).toHaveLength(0);
  state.identity = id;

  // enableServer false -> no host created
  state.settings = { alias: 'My Computer', enableServer: false };
  restorePendingFileOffers();
  expect(state.hostConfigs).toHaveLength(0);

  // networkEnabled false -> no host created
  state.settings = { alias: 'My Computer', enableServer: true };
  state.networkEnabled = false;
  restorePendingFileOffers();
  expect(state.hostConfigs).toHaveLength(0);

  // acceptHandoffs false -> no host created
  state.networkEnabled = true;
  state.settings = { alias: 'My Computer', enableServer: true, acceptHandoffs: false };
  restorePendingFileOffers();
  expect(state.hostConfigs).toHaveLength(0);

  // acceptHandoffs omitted -> initializes host
  state.settings = { alias: 'My Computer', enableServer: true };
  restorePendingFileOffers();
  expect(state.hostConfigs).toHaveLength(1);

  // acceptHandoffs explicitly true with fresh identity -> initializes host
  state.identity = { fingerprint: nextIdentity() };
  state.settings = { alias: 'My Computer', enableServer: true, acceptHandoffs: true };
  restorePendingFileOffers();
  expect(state.hostConfigs).toHaveLength(2);
});
