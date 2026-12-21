import { removeTestTempDirSync } from '../../../test/temp-dir';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnnexPeer } from '../../shared/types';
const state = vi.hoisted(() => ({ network: true, base: '', selfPairing: 'self', local: 'controller-here', enabled: true, peers: [] as AnnexPeer[], changed: undefined as (() => void) | undefined }));
vi.mock('electron', () => ({ app: { getPath: () => state.base, isPackaged: false } }));
vi.mock('./annex-settings', () => ({ networkEnabled: () => state.network }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./annex-network-membership', () => ({ ownPairing: () => ({ id: state.selfPairing }) }));
vi.mock('./annex-peers', async original => ({
  ...await original<typeof import('./annex-peers')>(), listPeers: () => state.peers }));
vi.mock('./dispatcher/dispatcher-service', () => ({
  getDispatcherAgentId: () => state.local, isDispatcherEnabled: () => state.enabled,
  getDispatcherState: () => ({ workRunning: true, requestsUnderWay: 0 }),
  dispatcherDisplayName: () => 'Dispatcher controller',
  onDispatcherChanged: (listener: () => void) => { state.changed = listener; return () => { state.changed = undefined; }; },
}));
state.base = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatcher-federation-'));
import { controllerDirection, federationBindingSource, learnFederationController, localFederationController, remoteFederationController, watchFederation } from './dispatcher-federation';
import { buildToolName } from './clubhouse-mcp/tool-registry';
import { resetAllSettingsStoresForTests } from './settings-store';
import { federationStatus } from './dispatcher-federation-policy';
import { getConnectionDirection, linkConnectionDirections, setConnectionDirections, setConnectionLink, setConnectionTools } from './connection-grants-store';
import { devicesChanged, resetDeviceSignalForTests } from './annex-device-signal';
import { freshSavedPairing } from './annex-pairing-incarnation';
import { _resetPairingBindingsForTesting, configurePairingBindings, retireEndedPairings } from './pairing-bindings';
import { receiveFederationController, type FederationControllerReplicaHost } from './dispatcher-federation-network';
const peer = (id: string, kind: 'desktop' | 'phone' = 'desktop', role = 'member') => ({ fingerprint: id, kind, role, alias: id } as AnnexPeer);
let stop = () => {};
beforeEach(() => {
  // These fixtures' peers carry no saved pairing; the ended-pairing cases below configure their own.
  _resetPairingBindingsForTesting();
  state.network = true;
  state.selfPairing = 'self'; state.enabled = true; state.peers = [peer('desk'), peer('laptop'), peer('phone', 'phone'), peer('paired', 'desktop', 'satellite')];
  stop = watchFederation(() => {});
});
afterEach(() => { stop(); resetDeviceSignalForTests(); });
afterAll(() => { removeTestTempDirSync(state.base); });
const info = (agentId: string, enabled = true) => ({ agentId, enabled, name: 'Dispatcher controller' });
const local = { agentId: 'controller-here' };
const remote = { agentId: 'controller-desk', machineId: 'desk' };

describe('membership-owned controller links (#3345)', () => {
  it('makes one two-way link for each other computer, with no duplicates and no phone or one-to-one peer', async () => {
    for (const p of state.peers) await learnFederationController(p.fingerprint, info(`controller-${p.fingerprint}`));
    const first = await federationBindingSource.collect();
    expect(first).toHaveLength(4);
    expect(await federationBindingSource.collect()).toEqual(first);
    expect(controllerDirection(local, remote)?.link).toBeDefined();
    expect(controllerDirection(remote, local)?.link).toBeDefined();
    expect(controllerDirection(local, { agentId: 'controller-phone', machineId: 'phone' })).toBeUndefined();
    expect(controllerDirection(local, { agentId: 'controller-paired', machineId: 'paired' })).toBeUndefined();
  });
  it('keeps callable tool names stable when a peer upgrades and renames', async () => {
    state.peers = [peer('desk')];
    await learnFederationController('desk', info('controller-desk'));
    const before = (await federationBindingSource.collect())[0];
    const key = buildToolName(before, 'send_message');
    for (const displayName of ['Tael', 'Navi']) {
      await learnFederationController('desk', { ...info('controller-desk'), displayName });
      const next = (await federationBindingSource.collect())[0];
      expect(buildToolName(next, 'send_message')).toBe(key);
      expect(next.label).toBe(`${displayName} on desk`);
    }
  });
  it('keeps published and saved display names on one line', async () => {
    state.peers = [peer('desk')];
    const multiline = 'Rosie\n the\tSecond';
    await learnFederationController('desk', { ...info('controller-desk'), displayName: multiline });
    expect(remoteFederationController('desk')?.displayName).toBe('Rosie the Second');
    expect((await federationBindingSource.collect())[0].label).not.toMatch(/[\p{Cc}\p{Cf}]/u);
    const file = path.join(state.base, 'dispatcher-federation.json');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    saved.controllers.desk.displayName = multiline;
    fs.writeFileSync(file, JSON.stringify(saved));
    resetAllSettingsStoresForTests();
    expect(remoteFederationController('desk')?.displayName).toBe('Rosie the Second');
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).controllers.desk.displayName).toBe(multiline);
    await learnFederationController('desk', { ...info('controller-desk'), displayName: '\n\t' });
    expect(remoteFederationController('desk')?.displayName).toBe('Dispatcher');
  });
  it('learns a member missed during a join on the next authenticated exchange', async () => {
    state.peers = [];
    await learnFederationController('new', info('new-controller'));
    state.peers = [peer('new')];
    expect(await federationBindingSource.collect()).toEqual([]);
    await learnFederationController('new', info('new-controller'));
    expect(await federationBindingSource.collect()).toHaveLength(2);
  });
  it('revokes both directions immediately when membership ends', async () => {
    await learnFederationController('desk', info('controller-desk'));
    expect(getConnectionDirection(remote, local)?.link).toBeDefined();
    state.peers = [];
    expect(getConnectionDirection(remote, local)).toBeUndefined();
    expect(getConnectionDirection(local, remote)).toBeUndefined();
    expect(await federationBindingSource.collect()).toEqual([]);
  });
  it('retains remote off metadata but removes outgoing bindings when this Dispatcher is off', async () => {
    state.peers = [peer('desk')];
    await learnFederationController('desk', info('controller-desk', false));
    expect(await federationBindingSource.collect()).toHaveLength(2);
    state.enabled = false;
    expect(localFederationController().enabled).toBe(false);
    expect(await federationBindingSource.collect()).toEqual([]);
  });
  it('shows unavailable when the remote Dispatcher is off, and paused while offline, resuming on reconnect', async () => {
    state.peers = [peer('desk')];
    await learnFederationController('desk', info('controller-desk', false));
    expect(federationStatus(local, remote)).toMatchObject({ state: 'unavailable', reason: expect.stringContaining('Dispatcher is off') });
    await learnFederationController('desk', info('controller-desk'));
    stop(); let online = false; stop = watchFederation(() => {}, () => online);
    expect(federationStatus(local, remote)).toMatchObject({ state: 'paused' });
    expect(await federationBindingSource.collect()).toHaveLength(2);
    online = true;
    expect(federationStatus(local, remote)).toBeUndefined();
  });
  it('does not restore a controller learned under an earlier network pairing', async () => {
    state.peers = [{ ...peer('desk'), pairingId: 'first-pairing' }];
    await learnFederationController('desk', info('controller-desk'));
    expect(controllerDirection(local, remote)).toBeDefined();
    state.peers = [{ ...peer('desk'), pairingId: 'second-pairing' }];
    expect(controllerDirection(local, remote)).toBeUndefined();
    await learnFederationController('desk', info('controller-desk'));
    expect(controllerDirection(local, remote)).toBeDefined();
  });
  it('requires fresh publication after this computer gets a new pairing too', async () => {
    state.peers = [peer('desk')];
    await learnFederationController('desk', info('controller-desk'));
    expect(controllerDirection(local, remote)).toBeDefined();
    state.selfPairing = 'new-self-pairing';
    expect(controllerDirection(local, remote)).toBeUndefined();
    await learnFederationController('desk', info('controller-desk'));
    expect(controllerDirection(local, remote)).toBeDefined();
  });
  it('checks the captured pairing again at the atomic metadata commit', async () => {
    state.peers = [{ ...peer('commit-peer'), pairingId: 'pairing-A' }];
    let written!: () => void;
    const atWrite = new Promise<void>((resolve) => { written = resolve; });
    let release!: () => void;
    const continueWrite = new Promise<void>((resolve) => { release = resolve; });
    const open = fs.promises.open.bind(fs.promises);
    const spy = vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (String(args[0]).includes('dispatcher-federation.json.tmp-')) { written(); await continueWrite; }
      return handle;
    });
    const pending = learnFederationController('commit-peer', info('old-controller'), {
      epoch: { sender: 'self', receiver: 'pairing-A' },
      current: () => state.peers[0]?.pairingId === 'pairing-A',
    });
    await atWrite;
    state.peers = [{ ...peer('commit-peer'), pairingId: 'pairing-B' }];
    release(); await pending; spy.mockRestore();
    expect(await federationBindingSource.collect()).toEqual([]);
    // The rejected attempt must not poison the cache or disk for the new pairing.
    await learnFederationController('commit-peer', info('new-controller'));
    expect(controllerDirection(local, { agentId: 'new-controller', machineId: 'commit-peer' })).toBeDefined();
    expect(controllerDirection(local, { agentId: 'old-controller', machineId: 'commit-peer' })).toBeUndefined();
  });
  it('rejects malformed endpoint publication and never links a visible chat by text alone', async () => {
    state.peers = [peer('unseen')];
    for (const raw of [{ agentId: 'spoof@machine', enabled: true, name: 'chat' }, { agentId: 'chat', name: 'chat' }, { agentId: 5, enabled: true, name: 'chat' }]) {
      await learnFederationController('unseen', raw);
    }
    expect(await federationBindingSource.collect()).toEqual([]);
  });
  it('keeps the fixed-off tools despite any attempted switch or link write', async () => {
    await learnFederationController('desk', info('controller-desk'));
    for (const [from, to] of [[local, remote], [remote, local]]) {
      expect(getConnectionDirection(from, to)?.disabledTools).toEqual(['read_output', 'clear_agent', 'compact_agent', 'wake_agent']);
      await expect(setConnectionTools(from, to, [])).rejects.toThrow('membership');
      await expect(setConnectionDirections([{ from, to, disabledTools: [], enabledTools: ['wake_agent'] }], () => {})).rejects.toThrow('membership');
      await expect(linkConnectionDirections([{ from, to }])).rejects.toThrow('membership');
      await expect(setConnectionLink(from, to, false)).rejects.toThrow('membership');
    }
  });
  it('observes membership and Dispatcher changes and unsubscribes cleanly', async () => {
    stop();
    const changed = vi.fn(); stop = watchFederation(changed);
    devicesChanged(); state.changed?.();
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(2));
    stop(); devicesChanged(); state.changed?.();
    expect(changed).toHaveBeenCalledTimes(2);
  });
});

describe('a controller publication saved under a pairing that has since ended', () => {
  const desk = () => freshSavedPairing(peer('desk'));
  let current: AnnexPeer;
  beforeEach(() => {
    current = desk();
    state.peers = [current];
    configurePairingBindings({ peer: (fp) => state.peers.find((p) => p.fingerprint.toLowerCase() === fp), approved: () => true, self: () => 'here', file: () => undefined });
  });
  afterEach(() => { _resetPairingBindingsForTesting(); });
  const pairAgain = () => { const next = desk(); retireEndedPairings([current], [next]); current = next; state.peers = [next]; };

  it('stays saved but makes no controller link until the computer publishes again under the new pairing', async () => {
    await learnFederationController('desk', info('controller-desk'));
    expect(controllerDirection(local, remote)).toBeDefined();
    pairAgain();
    expect(remoteFederationController('desk')).toBeUndefined();
    expect(controllerDirection(local, remote)).toBeUndefined();
    expect(await federationBindingSource.collect()).toEqual([]);
    await learnFederationController('desk', info('controller-desk'));
    expect(controllerDirection(local, remote)).toBeDefined();
  });

  it('binds a newer publication only with its accepted save: a refused save leaves the ledger as it was', async () => {
    const ledgerFile = path.join(state.base, 'pairing-bindings-refused-save.json');
    fs.rmSync(ledgerFile, { force: true });
    configurePairingBindings({ peer: (fp) => state.peers.find((p) => p.fingerprint.toLowerCase() === fp), approved: () => true, self: () => 'here', file: () => ledgerFile });
    await learnFederationController('desk', info('controller-desk'));
    // Paired again: the same published pairing ids, a new private pairing. The old publication is off.
    pairAgain();
    expect(remoteFederationController('desk')).toBeUndefined();
    const ledger = fs.readFileSync(ledgerFile, 'utf8');
    const saved = () => JSON.parse(fs.readFileSync(path.join(state.base, 'dispatcher-federation.json'), 'utf8')).controllers.desk;
    const before = saved();
    // A newer publication whose guard is current when it arrives and stale by the time it would be saved.
    let checks = 0;
    await learnFederationController('desk', info('controller-desk-new'), { epoch: { sender: state.selfPairing, receiver: 'legacy' }, current: () => checks++ === 0 });
    expect(checks).toBeGreaterThan(1);
    expect(fs.readFileSync(ledgerFile, 'utf8')).toBe(ledger);
    expect(saved()).toEqual(before);
    expect(remoteFederationController('desk')).toBeUndefined();
    // And a newer publication whose save fails on disk.
    const failed = vi.spyOn(fs.promises, 'rename').mockRejectedValue(new Error('disk unavailable'));
    try {
      await expect(learnFederationController('desk', info('controller-desk-new'))).rejects.toThrow();
    } finally { failed.mockRestore(); }
    expect(fs.readFileSync(ledgerFile, 'utf8')).toBe(ledger);
    expect(saved()).toEqual(before);
    expect(remoteFederationController('desk')).toBeUndefined();
  });

  it('keeps the publication of a computer no longer paired when another computer publishes', async () => {
    const laptop = freshSavedPairing(peer('laptop'));
    state.peers = [current, laptop];
    await learnFederationController('desk', info('controller-desk'));
    retireEndedPairings([current, laptop], [laptop]); state.peers = [laptop];
    await learnFederationController('laptop', info('controller-laptop'));
    const saved = JSON.parse(fs.readFileSync(path.join(state.base, 'dispatcher-federation.json'), 'utf8'));
    expect(saved.controllers.desk).toMatchObject({ agentId: 'controller-desk' });
    expect(saved.controllers.laptop).toMatchObject({ agentId: 'controller-laptop' });
  });
});

describe('controller replica using the existing federation file and atomic writer (#5469)', () => {
  const here = Array(32).fill('aa').join(':'), there = Array(32).fill('bb').join(':'), removed = Array(32).fill('cc').join(':');
  const owner: FederationControllerReplicaHost = {
    self: () => here, local: localFederationController, learn: learnFederationController, onLocalChanged: () => () => {},
    publication: () => {
      const epoch = { sender: state.selfPairing, receiver: state.peers[0]?.pairingId ?? 'legacy' };
      return { epoch, current: () => state.selfPairing === epoch.sender && state.peers.some(p => p.fingerprint === there && p.pairingId === epoch.receiver) };
    },
  };
  const request = (controller = info('controller-there')) => ({ version: 1, records: [{ machine: there, controller }], epoch: { sender: 'peer-pairing', receiver: 'self' } });
  beforeEach(() => {
    state.peers = [{ ...peer(there), pairingId: 'peer-pairing' }];
    resetAllSettingsStoresForTests();
  });

  it('loads today\'s file unchanged, retains absent/stale records, and does not resurrect their authority', async () => {
    const file = path.join(state.base, 'dispatcher-federation.json');
    const saved = { controllers: {
      [there]: { ...info('current-controller'), pairingId: 'peer-pairing', ownPairingId: 'self' },
      [removed]: { ...info('removed-controller'), pairingId: 'old-pairing', ownPairingId: 'self' },
      legacy: { ...info('legacy-controller') },
      stale: { ...info('stale-controller'), pairingId: 'old-pairing', ownPairingId: 'earlier-self' },
    } };
    const bytes = JSON.stringify(saved, null, 2) + '\n';
    fs.writeFileSync(file, bytes); resetAllSettingsStoresForTests();
    expect(remoteFederationController(there)?.agentId).toBe('current-controller');
    expect(remoteFederationController(removed)).toBeUndefined();
    const response = await receiveFederationController(there, { version: 1, epoch: request().epoch }, () => true, owner);
    expect(response.records).toEqual([{ machine: here, controller: localFederationController() }]);
    expect(fs.readFileSync(file, 'utf8')).toBe(bytes);
    await receiveFederationController(there, request(), () => true, owner);
    const next = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const key of [removed, 'legacy', 'stale']) expect(next.controllers[key]).toEqual(saved.controllers[key as keyof typeof saved.controllers]);
    expect(remoteFederationController(removed)).toBeUndefined();
  });

  it('deduplicates alternating legacy and replica publications without an echo or extra durable save', async () => {
    await learnFederationController(there, info('same-controller'));
    const changed = vi.fn(), off = watchFederation(changed);
    const file = path.join(state.base, 'dispatcher-federation.json'), before = fs.readFileSync(file, 'utf8');
    try {
      await receiveFederationController(there, request(info('same-controller')), () => true, owner);
      await learnFederationController(there, info('same-controller'));
      await receiveFederationController(there, request(info('same-controller')), () => true, owner);
      expect(changed).not.toHaveBeenCalled();
      expect(fs.readFileSync(file, 'utf8')).toBe(before);
    } finally { off(); }
  });

  it('rechecks current() during the real atomic save and leaves both disk and bindings unchanged on revocation', async () => {
    await learnFederationController(there, info('before-controller'));
    const file = path.join(state.base, 'dispatcher-federation.json'), before = fs.readFileSync(file, 'utf8');
    let written!: () => void, release!: () => void;
    const atWrite = new Promise<void>(resolve => { written = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const open = fs.promises.open.bind(fs.promises);
    const spy = vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (String(args[0]).includes('dispatcher-federation.json.tmp-')) { written(); await gate; }
      return handle;
    });
    let current = true;
    const pending = receiveFederationController(there, request(), () => current, owner);
    // Attach the rejection assertion before allowing the pending save to settle.
    const refused = expect(pending).rejects.toThrow('pairing changed');
    try {
      await atWrite; current = false; state.peers = []; release(); await refused;
      expect(fs.readFileSync(file, 'utf8')).toBe(before);
      expect(remoteFederationController(there)).toBeUndefined();
      state.peers = [{ ...peer(there), pairingId: 'replacement-pairing' }];
      expect(remoteFederationController(there)).toBeUndefined();
    } finally { release(); spy.mockRestore(); }
  });
});
