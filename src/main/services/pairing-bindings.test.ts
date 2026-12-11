import { removeTestTempDirSync } from '../../../test/temp-dir';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AnnexPeer } from '../../shared/types';

const state = vi.hoisted(() => ({ base: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.base } }));
vi.mock('./clubhouse-mcp/binding-manager', () => ({ bindingManager: { getBindingsForAgent: () => [] } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));

import { freshSavedPairing, savedPairingIncarnation } from './annex-pairing-incarnation';
import {
  PAIRING_BINDINGS_FILE, PairingNotCurrentError, _resetPairingBindingsForTesting, _setPairingBindingsLimitForTesting, announceEndedPairings, bindingState, configurePairingBindings, onPairingRetired, rebindRecord, recordBound, retireAllPairings, retireEndedPairings,
} from './pairing-bindings';
import {
  connectionAuthority, connectionDirectionActive, getConnectionDirection, listConnectionDirectionsForInspection, putConnectionDirection, reenableRemoteConnection, setConnectionLink, setConnectionTools,
} from './connection-grants-store';
import { resetAllSettingsStoresForTests } from './settings-store';
import { withSettingsSurface } from './settings-audit';

const SELF = Array(16).fill('aa').join(':');
const OTHER = Array(16).fill('bb').join(':');
const local = { agentId: 'here' };
const remote = { agentId: 'there', machineId: OTHER };
const grantsFile = () => path.join(state.base, 'connection-grants.json');
const ledgerFile = () => path.join(state.base, PAIRING_BINDINGS_FILE);

let peers: AnnexPeer[] = [];
let failWrites = false;

const member = (fingerprint = OTHER): AnnexPeer => freshSavedPairing({
  fingerprint, publicKey: 'key', alias: 'Other', pairedAt: '2026-12-01T00:00:00.000Z', role: 'member', kind: 'desktop', tlsCertificateFingerprint: 'tls',
} as AnnexPeer);

/** The peer file changing, through the same sink annex-peers uses. */
function setPeers(next: AnnexPeer[]): void { const ended = retireEndedPairings(peers, next); peers = next; announceEndedPairings(ended); }

function configure(): void {
  configurePairingBindings({
    peer: (fingerprint) => peers.find((p) => p.fingerprint.toLowerCase() === fingerprint),
    approved: (peer) => !peer.networkPending,
    self: () => SELF,
    file: () => {
      if (failWrites) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      return ledgerFile();
    },
  });
}

beforeEach(() => {
  state.base = fs.mkdtempSync(path.join(os.tmpdir(), 'pairing-bindings-'));
  resetAllSettingsStoresForTests();
  peers = [];
  failWrites = false;
  configure();
});

afterEach(() => {
  _resetPairingBindingsForTesting();
  removeTestTempDirSync(state.base);
});

const savedDirections = () => JSON.parse(fs.readFileSync(grantsFile(), 'utf-8')).directions as unknown[];

describe('records bound to the pairing they were made under', () => {
  it('a direction made under a pairing acts until that pairing ends, and its contents stay as saved', async () => {
    peers = [member()];
    await setConnectionLink(local, remote, true);
    expect(connectionDirectionActive(getConnectionDirection(local, remote)!)).toBe(true);
    const before = savedDirections();

    setPeers([]); // removed
    expect(connectionDirectionActive(getConnectionDirection(local, remote)!)).toBe(false);
    setPeers([member()]); // paired again: a new incarnation
    expect(connectionDirectionActive(getConnectionDirection(local, remote)!)).toBe(false);

    // Nothing saved was changed or dropped.
    expect(savedDirections()).toEqual(before);
    expect(getConnectionDirection(local, remote)?.link).toBeTruthy();
  });

  it('a pairing made again over the same row (no removal) also ends the old one', async () => {
    peers = [member()];
    await setConnectionLink(local, remote, true);
    setPeers([member()]);
    expect(connectionDirectionActive(getConnectionDirection(local, remote)!)).toBe(false);
  });

  it('as authority, an inactive direction has no source and every switch off', async () => {
    peers = [member()];
    await setConnectionLink(local, remote, true);
    await setConnectionTools(local, remote, []);
    setPeers([member()]);
    const authority = connectionAuthority(local, remote)!;
    expect(authority).toMatchObject({ inactive: true });
    expect(authority.link).toBeUndefined();
    expect(authority.cardLink).toBeUndefined();
    expect(authority.agentLinks).toBeUndefined();
    expect(authority.disabledTools).toEqual(expect.arrayContaining(['send_message', 'send_file', 'wake_agent', 'read_output', 'get_status']));
    // The display read keeps what was saved, marked.
    expect(listConnectionDirectionsForInspection('here')[0]).toMatchObject({ inactive: true, link: expect.any(Object), disabledTools: [] });
  });

  it('a newer copy from the computer paired again merges its contents but does not switch the old direction back on', async () => {
    peers = [member()];
    await setConnectionLink(local, remote, true);
    setPeers([member()]);
    const saved = getConnectionDirection(local, remote)!;
    expect(await putConnectionDirection({ ...saved, disabledTools: ['send_file'], updatedAt: new Date(Date.parse(saved.updatedAt) + 1000).toISOString() })).toBe(true);
    expect(getConnectionDirection(local, remote)?.disabledTools).toEqual(['send_file']);
    expect(connectionDirectionActive(getConnectionDirection(local, remote)!)).toBe(false);
  });

  it('a direction first made under the new pairing acts', async () => {
    peers = [member()];
    setPeers([]);
    setPeers([member()]);
    await setConnectionLink(local, remote, true);
    expect(connectionDirectionActive(getConnectionDirection(local, remote)!)).toBe(true);
  });

  it('a direction made while that computer has no approved pairing stays off, even once it pairs', async () => {
    peers = [{ ...member(), networkPending: true }];
    await setConnectionLink(local, remote, true);
    expect(connectionDirectionActive(getConnectionDirection(local, remote)!)).toBe(false);
    peers = [member()];
    expect(connectionDirectionActive(getConnectionDirection(local, remote)!)).toBe(false);
  });

  it('keeps hashed keys only, so the ledger holds no record content and its size does not grow with it', async () => {
    peers = [member()];
    await setConnectionLink(local, remote, true);
    const text = fs.readFileSync(ledgerFile(), 'utf-8');
    const keys = Object.keys(JSON.parse(text).bindings);
    expect(keys).toHaveLength(1);
    expect(keys[0]).toMatch(/^[a-f0-9]{64}$/);
    expect(text).not.toContain('there');
    expect(text).not.toContain('here');
  });

  it('directions between agents on this computer are never bound', async () => {
    await setConnectionLink(local, { agentId: 'other-here' }, true);
    expect(connectionDirectionActive(getConnectionDirection(local, { agentId: 'other-here' })!)).toBe(true);
    expect(fs.existsSync(ledgerFile())).toBe(false);
  });
});

describe('records saved before bindings existed', () => {
  async function legacyDirection(): Promise<void> {
    // Written with no binding host, as an earlier build did.
    _resetPairingBindingsForTesting();
    await setConnectionLink(local, remote, true);
    configure();
  }

  it('keep working for a pairing that never ended', async () => {
    peers = [member()];
    await legacyDirection();
    expect(connectionDirectionActive(getConnectionDirection(local, remote)!)).toBe(true);
  });

  it('go off once that pairing ends, and stay off after it is paired again, with nothing filled in from the new pairing', async () => {
    peers = [member()];
    await legacyDirection();
    setPeers([member()]);
    expect(connectionDirectionActive(getConnectionDirection(local, remote)!)).toBe(false);
    // Using it never binds it.
    connectionAuthority(local, remote);
    const ledger = JSON.parse(fs.readFileSync(ledgerFile(), 'utf-8'));
    expect(Object.keys(ledger.bindings)).toEqual([]);
  });

  it('go off when the peer file is reset without a readable copy', async () => {
    peers = [member()];
    await legacyDirection();
    retireAllPairings();
    expect(connectionDirectionActive(getConnectionDirection(local, remote)!)).toBe(false);
  });
});

describe('turning a connection back on', () => {
  it('only a person in this computer\'s window can, and it binds to the pairing as it is now', async () => {
    peers = [member()];
    await setConnectionLink(local, remote, true);
    await setConnectionLink(remote, local, true);
    setPeers([member()]);
    for (const [surface, actor] of [['mcp', 'agent-1'], ['annex_desktop', OTHER], ['mobile', 'phone'], ['dispatcher', undefined], ['ui', 'agent-1'], ['system', undefined]] as const) {
      expect(() => withSettingsSurface(surface, actor, () => reenableRemoteConnection('here', OTHER, 'there'))).toThrow('Only the person');
    }
    expect(() => reenableRemoteConnection('here', OTHER, 'there')).toThrow('Only the person');
    expect(connectionDirectionActive(getConnectionDirection(local, remote)!)).toBe(false);

    const turned = withSettingsSurface('ui', undefined, () => reenableRemoteConnection('here', OTHER, 'there'));
    expect(turned).toHaveLength(2);
    expect(connectionDirectionActive(getConnectionDirection(local, remote)!)).toBe(true);
    expect(connectionDirectionActive(getConnectionDirection(remote, local)!)).toBe(true);
    // Ending this pairing turns it off again.
    setPeers([]);
    expect(connectionDirectionActive(getConnectionDirection(local, remote)!)).toBe(false);
  });

  it('is refused while that computer is not paired', async () => {
    peers = [member()];
    await setConnectionLink(local, remote, true);
    setPeers([]);
    expect(() => withSettingsSurface('ui', undefined, () => reenableRemoteConnection('here', OTHER, 'there'))).toThrow('pairing_not_current');
    expect(connectionDirectionActive(getConnectionDirection(local, remote)!)).toBe(false);
  });
});

describe('the nominal current-pairing refusal (#4524)', () => {
  it.each(['missing', 'unapproved', 'retired'] as const)('keeps the legacy Error contract for a %s pairing without writing', async (condition) => {
    const original = member();
    peers = [original];
    await setConnectionLink(local, remote, true);
    if (condition === 'missing') setPeers([]);
    if (condition === 'unapproved') peers = [{ ...original, networkPending: true }];
    if (condition === 'retired') { setPeers([]); peers = [original]; }
    const saved = fs.readFileSync(ledgerFile(), 'utf8');

    const attempt = vi.fn(() => rebindRecord('connection', 'refused', [OTHER]));
    expect(attempt).toThrow(PairingNotCurrentError);
    expect(attempt.mock.results[0].value).toMatchObject({ name: 'Error', message: 'pairing_not_current' });
    expect(fs.readFileSync(ledgerFile(), 'utf8')).toBe(saved);
    expect(recordBound('connection', 'refused', [OTHER])).toBe(false);
    expect(bindingState('connection', 'refused', OTHER)).toBe('inactive');
  });

  it('does not commit an earlier peer when a later peer refuses the same rebind', async () => {
    peers = [member()];
    await setConnectionLink(local, remote, true);
    const absent = Array(16).fill('cc').join(':');
    const saved = fs.readFileSync(ledgerFile(), 'utf8');
    expect(() => rebindRecord('connection', 'mixed', [OTHER, absent])).toThrow(PairingNotCurrentError);
    expect(recordBound('connection', 'mixed', [OTHER])).toBe(false);
    expect(recordBound('connection', 'mixed', [absent])).toBe(false);
    expect(fs.readFileSync(ledgerFile(), 'utf8')).toBe(saved);
  });

  it('still skips unavailable peers only when wherePaired was requested', () => {
    peers = [member()];
    const absent = Array(16).fill('cc').join(':');
    rebindRecord('connection', 'mixed', [OTHER, absent], { wherePaired: true });
    expect(recordBound('connection', 'mixed', [OTHER])).toBe(true);
    expect(recordBound('connection', 'mixed', [absent])).toBe(false);
    expect(bindingState('connection', 'mixed', OTHER)).toBe('active');
    expect(bindingState('connection', 'mixed', absent)).toBe('inactive');
  });

  it('still does nothing without a configured binding host', () => {
    _resetPairingBindingsForTesting();
    expect(() => rebindRecord('connection', 'unconfigured', [OTHER])).not.toThrow();
    expect(fs.existsSync(ledgerFile())).toBe(false);
  });

  it.each(['unreadable', 'full', 'write'] as const)('does not classify a %s ledger failure as an absent pairing', async (failure) => {
    peers = [member()];
    await setConnectionLink(local, remote, true);
    if (failure === 'unreadable') { fs.writeFileSync(ledgerFile(), '{ not json'); configure(); }
    const saved = fs.readFileSync(ledgerFile(), 'utf8');
    if (failure === 'full') _setPairingBindingsLimitForTesting(Buffer.byteLength(saved));
    if (failure === 'write') failWrites = true;

    const attempt = vi.fn(() => rebindRecord('connection', 'another-record', [OTHER]));
    const messages = { unreadable: 'pairing_bindings_unreadable', full: 'pairing_bindings_full', write: 'disk full' };
    expect(attempt).toThrow(messages[failure]);
    expect(attempt.mock.results[0].value).not.toBeInstanceOf(PairingNotCurrentError);
    expect(fs.readFileSync(ledgerFile(), 'utf8')).toBe(saved);
  });
});

describe('failing closed', () => {
  it('a direction with another computer is not created when its binding cannot be written', async () => {
    peers = [member()];
    failWrites = true;
    await expect(setConnectionLink(local, remote, true)).rejects.toThrow('disk full');
    expect(getConnectionDirection(local, remote)).toBeUndefined();
    expect(fs.existsSync(grantsFile())).toBe(false);
  });

  it('an unreadable ledger leaves every bound record off and is never written over', async () => {
    peers = [member()];
    await setConnectionLink(local, remote, true);
    fs.writeFileSync(ledgerFile(), '{ not json');
    configure();
    expect(connectionDirectionActive(getConnectionDirection(local, remote)!)).toBe(false);
    await expect(setConnectionLink(local, { agentId: 'second', machineId: OTHER }, true)).rejects.toThrow('pairing_bindings_unreadable');
    expect(fs.readFileSync(ledgerFile(), 'utf-8')).toBe('{ not json');
  });

  it('an ended pairing that cannot be recorded leaves the computer list as it was; once recorded, it holds across a restart', async () => {
    peers = [member()];
    _resetPairingBindingsForTesting();
    await setConnectionLink(local, remote, true); // saved before bindings existed
    configure();
    failWrites = true;
    expect(() => setPeers([])).toThrow('disk full');
    expect(peers).toHaveLength(1); // the removal did not happen
    failWrites = false;
    expect(connectionDirectionActive(getConnectionDirection(local, remote)!)).toBe(true);
    setPeers([]);
    // A restart: nothing kept in memory, only what is on disk.
    configure();
    peers = [member()];
    expect(connectionDirectionActive(getConnectionDirection(local, remote)!)).toBe(false);
    expect(JSON.parse(fs.readFileSync(ledgerFile(), 'utf-8')).retired[OTHER.toLowerCase()]).toHaveLength(1);
  });

  it('an ending while the ledger cannot be read is recorded aside, so a later readable ledger never brings the old connection back', async () => {
    peers = [member()];
    _resetPairingBindingsForTesting();
    await setConnectionLink(local, remote, true); // saved before bindings existed
    configure();
    fs.mkdirSync(ledgerFile()); // reads fail (not ENOENT), as a transient I/O error would
    expect(connectionDirectionActive(getConnectionDirection(local, remote)!)).toBe(false);
    setPeers([]);
    expect(fs.existsSync(`${ledgerFile()}.ended`)).toBe(true);
    // The fault passes and a valid ledger is there; then a restart and a new pairing.
    fs.rmdirSync(ledgerFile());
    fs.writeFileSync(ledgerFile(), JSON.stringify({ version: 1, bindings: {}, retired: {} }));
    configure();
    peers = [member()];
    expect(connectionDirectionActive(getConnectionDirection(local, remote)!)).toBe(false);
  });

  it('refuses the computer-list change when neither the ledger nor the side file can record an ending', async () => {
    peers = [member()];
    await setConnectionLink(local, remote, true);
    configure();
    fs.rmSync(ledgerFile());
    fs.mkdirSync(ledgerFile());
    fs.mkdirSync(`${ledgerFile()}.ended`);
    expect(() => setPeers([])).toThrow();
    expect(peers).toHaveLength(1);
  });

  it('a ledger write past its size cap is refused, leaving the saved ledger and what acts unchanged', async () => {
    peers = [member()];
    await setConnectionLink(local, remote, true);
    const saved = fs.readFileSync(ledgerFile(), 'utf-8');
    _setPairingBindingsLimitForTesting(Buffer.byteLength(saved) + 10);
    await expect(setConnectionLink(local, { agentId: 'second', machineId: OTHER }, true)).rejects.toThrow('pairing_bindings_full');
    expect(getConnectionDirection(local, { agentId: 'second', machineId: OTHER })).toBeUndefined();
    expect(fs.readFileSync(ledgerFile(), 'utf-8')).toBe(saved);
    expect(() => setPeers([])).toThrow('pairing_bindings_full');
    expect(connectionDirectionActive(getConnectionDirection(local, remote)!)).toBe(true);
    configure();
    expect(connectionDirectionActive(getConnectionDirection(local, remote)!)).toBe(true);
  });

  it('a retired history past its bound forgets nothing: only the newest pairing may act, and a restored older one stays off', async () => {
    const first = member();
    peers = [first];
    await setConnectionLink(local, remote, true);
    for (let i = 0; i < 70; i++) setPeers([member()]);
    const ledger = JSON.parse(fs.readFileSync(ledgerFile(), 'utf-8'));
    expect(ledger.retired[OTHER.toLowerCase()]).toHaveLength(64);
    expect(ledger.retired[OTHER.toLowerCase()]).not.toContain(savedPairingIncarnation(first));
    // A backup restores the first pairing, no longer listed as retired.
    peers = [first];
    configure();
    expect(connectionDirectionActive(getConnectionDirection(local, remote)!)).toBe(false);
    expect(() => rebindRecord('connection', 'x', [OTHER])).toThrow('pairing_not_current');
    // Removed, then paired anew: that new pairing may act.
    setPeers([]);
    setPeers([member()]);
    await setConnectionLink(local, { agentId: 'later', machineId: OTHER }, true);
    expect(connectionDirectionActive(getConnectionDirection(local, { agentId: 'later', machineId: OTHER })!)).toBe(true);
  });

  it('a restored copy of an ended pairing never brings back what was bound to it', async () => {
    const original = member();
    peers = [original];
    await setConnectionLink(local, remote, true);
    setPeers([]);
    peers = [original]; // a backup restored the ended pairing
    expect(savedPairingIncarnation(peers[0])).toBe(savedPairingIncarnation(original));
    expect(connectionDirectionActive(getConnectionDirection(local, remote)!)).toBe(false);
    expect(() => rebindRecord('connection', 'x', [OTHER])).toThrow('pairing_not_current');
  });
});

describe('the retirement sink', () => {
  it('tells listeners the incarnation that ended, before anything new is paired', () => {
    const first = member();
    peers = [first];
    const heard: Array<[string, string, string | undefined]> = [];
    const replacement = member();
    const off = onPairingRetired(({ fingerprint, incarnation }) => heard.push([fingerprint, incarnation, savedPairingIncarnation(peers[0])]));
    setPeers([replacement]);
    off();
    // Told after the file changed: the replacement is already current, and is not the one that ended.
    expect(heard).toEqual([[OTHER, savedPairingIncarnation(first), savedPairingIncarnation(replacement)]]);
    expect(savedPairingIncarnation(first)).not.toBe(savedPairingIncarnation(replacement));
  });

  it('a saved-row change that keeps the incarnation ends nothing', async () => {
    peers = [member()];
    await setConnectionLink(local, remote, true);
    const renamed = { ...peers[0], alias: 'Renamed' };
    // copySavedPairing keeps the private incarnation on ordinary copies
    const { copySavedPairing } = await import('./annex-pairing-incarnation');
    setPeers([copySavedPairing(peers[0], renamed)]);
    expect(bindingState('connection', 'unused', OTHER)).toBe('active');
    expect(connectionDirectionActive(getConnectionDirection(local, remote)!)).toBe(true);
  });
});
