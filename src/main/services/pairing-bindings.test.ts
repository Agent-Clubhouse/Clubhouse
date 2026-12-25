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

import { copySavedPairing, freshSavedPairing, savedPairingIncarnation } from './annex-pairing-incarnation';
import {
  PAIRING_BINDINGS_FILE, PairingNotCurrentError, _resetPairingBindingsForTesting, _setPairingBindingsLimitForTesting, announceEndedPairings, bindCreatedRecords, bindingState, capturePairing, configurePairingBindings, defaultPairingBindingHost, onPairingRetired, rebindRecord, recordActive, recordBound, remotePeers, retireAllPairings, retireEndedPairings, switchOffRecords,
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
    const pending = member();
    peers = [copySavedPairing(pending, { ...pending, networkPending: true })];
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
    if (condition === 'unapproved') peers = [copySavedPairing(original, { ...original, networkPending: true })];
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
    // At exactly 64 retirements, the peer is not sealed yet and the JSON omits `sealed`.
    for (let i = 0; i < 64; i++) setPeers([member()]);
    const atBound = JSON.parse(fs.readFileSync(ledgerFile(), 'utf-8'));
    expect(atBound.retired[OTHER.toLowerCase()]).toHaveLength(64);
    expect('sealed' in atBound).toBe(false);

    // On the 65th retirement with an immediate replacement, the replacement is sealed as the sole active incarnation.
    const at65 = member();
    setPeers([at65]);
    const sealedOnReplace = JSON.parse(fs.readFileSync(ledgerFile(), 'utf-8'));
    expect(sealedOnReplace.retired[OTHER.toLowerCase()]).toHaveLength(64);
    expect(sealedOnReplace.retired[OTHER.toLowerCase()]).not.toContain(savedPairingIncarnation(first));
    expect(sealedOnReplace.sealed[OTHER.toLowerCase()]).toBe(savedPairingIncarnation(at65));
    await setConnectionLink(local, { agentId: 'at65', machineId: OTHER }, true);
    expect(connectionDirectionActive(getConnectionDirection(local, { agentId: 'at65', machineId: OTHER })!)).toBe(true);

    // An unchanged peer list while sealed must not rewrite disk.
    failWrites = true;
    expect(retireEndedPairings([at65], [at65])).toEqual([]);
    failWrites = false;

    // Deduplicating a duplicate row for an already-sealed peer retains the surviving incarnation in `sealed`.
    const dupOld = member();
    expect(retireEndedPairings([dupOld, at65], [at65])).toHaveLength(1);
    expect(JSON.parse(fs.readFileSync(ledgerFile(), 'utf-8')).sealed[OTHER.toLowerCase()]).toBe(savedPairingIncarnation(at65));

    // An unrelated unsealed peer pairing while another peer is sealed must not get sealed or alter the sealed peer.
    const thirdFp = Array(16).fill('cc').join(':');
    const third = member(thirdFp);
    setPeers([at65, third]);
    expect(JSON.parse(fs.readFileSync(ledgerFile(), 'utf-8')).sealed).toEqual({
      [OTHER.toLowerCase()]: savedPairingIncarnation(at65),
    });

    // A backup restores the first pairing, no longer listed as retired: still blocked by `sealed`.
    peers = [first];
    configure();
    expect(connectionDirectionActive(getConnectionDirection(local, remote)!)).toBe(false);
    expect(() => rebindRecord('connection', 'x', [OTHER])).toThrow('pairing_not_current');

    // Removing a sealed peer seals it to '' (reloads cleanly as valid JSON), then pairing anew allows the new incarnation.
    setPeers([]);
    const sealedEmpty = JSON.parse(fs.readFileSync(ledgerFile(), 'utf-8'));
    expect(sealedEmpty.sealed[OTHER.toLowerCase()]).toBe('');
    configure();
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
    setPeers([copySavedPairing(peers[0], renamed)]);
    expect(bindingState('connection', 'unused', OTHER)).toBe('active');
    expect(connectionDirectionActive(getConnectionDirection(local, remote)!)).toBe(true);
  });
});

describe('schema validation, limits, side-file merges, and permissions', () => {
  const validKey = 'a'.repeat(64);
  const validInc = 'b'.repeat(32);

  it.each([
    ['null root', 'null'],
    ['array root', '[]'],
    ['primitive root', '"text"'],
    ['wrong version', JSON.stringify({ version: 2, bindings: {}, retired: {} })],
    ['null bindings', JSON.stringify({ version: 1, bindings: null, retired: {} })],
    ['array bindings', JSON.stringify({ version: 1, bindings: [], retired: {} })],
    ['numeric bindings', JSON.stringify({ version: 1, bindings: 42, retired: {} })],
    ['null retired', JSON.stringify({ version: 1, bindings: {}, retired: null })],
    ['array retired', JSON.stringify({ version: 1, bindings: {}, retired: [] })],
    ['numeric retired', JSON.stringify({ version: 1, bindings: {}, retired: 42 })],
    ['short binding key', JSON.stringify({ version: 1, bindings: { abc: validInc }, retired: {} })],
    ['prefix-injected binding key', JSON.stringify({ version: 1, bindings: { [`x${validKey}`]: validInc }, retired: {} })],
    ['suffix-injected binding key', JSON.stringify({ version: 1, bindings: { [`${validKey}x`]: validInc }, retired: {} })],
    ['non-string binding value', JSON.stringify({ version: 1, bindings: { [validKey]: 123 }, retired: {} })],
    ['prefix-injected binding value', JSON.stringify({ version: 1, bindings: { [validKey]: `x${validInc}` }, retired: {} })],
    ['suffix-injected binding value', JSON.stringify({ version: 1, bindings: { [validKey]: `${validInc}x` }, retired: {} })],
    ['non-array retired list', JSON.stringify({ version: 1, bindings: {}, retired: { [OTHER]: validInc } })],
    ['retired list with valid and invalid entry', JSON.stringify({ version: 1, bindings: {}, retired: { [OTHER]: ['', 'bad'] } })],
    ['null sealed', JSON.stringify({ version: 1, bindings: {}, retired: {}, sealed: null })],
    ['array sealed', JSON.stringify({ version: 1, bindings: {}, retired: {}, sealed: [] })],
    ['numeric sealed', JSON.stringify({ version: 1, bindings: {}, retired: {}, sealed: 42 })],
    ['invalid sealed value', JSON.stringify({ version: 1, bindings: {}, retired: {}, sealed: { [OTHER]: 'bad' } })],
  ])('fails closed when ledger contains %s', (_label, payload) => {
    peers = [member()];
    fs.writeFileSync(ledgerFile(), payload);
    configure();
    expect(bindingState('connection', 'rec', OTHER)).toBe('inactive');
    expect(recordBound('connection', 'rec', [OTHER])).toBe(true);
    expect(() => bindCreatedRecords('connection', [{ key: 'rec', peers: [OTHER] }])).toThrow('pairing_bindings_unreadable');
  });

  it('reloads valid UNBOUND bindings, empty-string retirements, and empty sealed markers, and preserves version 1', () => {
    peers = [member()];
    const initial = {
      version: 1,
      bindings: { [validKey]: '-' },
      retired: { [OTHER.toUpperCase()]: [''] },
    };
    fs.writeFileSync(ledgerFile(), JSON.stringify(initial));
    configure();
    // Empty-string retirement still blocks legacy unbound records (case-insensitively).
    expect(bindingState('connection', 'legacy', OTHER)).toBe('inactive');
    bindCreatedRecords('connection', [{ key: 'fresh', peers: [OTHER] }]);
    const saved = JSON.parse(fs.readFileSync(ledgerFile(), 'utf-8'));
    expect(saved.version).toBe(1);
    expect('sealed' in saved).toBe(false);
    expect(saved.bindings[validKey]).toBe('-');
  });

  it('enforces exact byte cap on read and write (including side file) and sets 0600 permissions on POSIX', () => {
    peers = [member()];
    const minimal = JSON.stringify({ version: 1, bindings: {}, retired: {} }, null, 2);
    fs.writeFileSync(ledgerFile(), minimal);
    const exactBytes = Buffer.byteLength(minimal);

    // Exact cap on read succeeds; 1 byte over fails closed.
    _setPairingBindingsLimitForTesting(exactBytes);
    configure();
    expect(bindingState('connection', 'legacy', OTHER)).toBe('active');
    _setPairingBindingsLimitForTesting(exactBytes - 1);
    configure();
    expect(bindingState('connection', 'legacy', OTHER)).toBe('inactive');

    // Exact cap on write succeeds; 1 byte under throws pairing_bindings_full.
    _setPairingBindingsLimitForTesting(32 * 1024 * 1024);
    configure();
    bindCreatedRecords('connection', [{ key: 'cap-test', peers: [OTHER] }]);
    const written = fs.readFileSync(ledgerFile(), 'utf-8');
    if (process.platform !== 'win32') {
      expect(fs.statSync(ledgerFile()).mode & 0o777).toBe(0o600);
    }
    fs.rmSync(ledgerFile());
    configure();
    _setPairingBindingsLimitForTesting(Buffer.byteLength(written));
    bindCreatedRecords('connection', [{ key: 'cap-test', peers: [OTHER] }]);
    expect(fs.readFileSync(ledgerFile(), 'utf-8')).toBe(written);

    // Side-file (.ended) cap, version validation, append-merge, and 0600 permissions.
    _setPairingBindingsLimitForTesting(32 * 1024 * 1024);
    const first = member();
    const second = member();
    const firstInc = savedPairingIncarnation(first)!;
    const secondInc = savedPairingIncarnation(second)!;
    fs.writeFileSync(ledgerFile(), '{ corrupt');
    configure();
    // No-op retirement while unreadable writes no side file.
    expect(retireEndedPairings([first], [first])).toEqual([]);
    expect(fs.existsSync(`${ledgerFile()}.ended`)).toBe(false);

    // Two sequential retirements while unreadable preserve both incarnations in .ended.
    retireEndedPairings([first], [second]);
    retireEndedPairings([second], []);
    const endedPath = `${ledgerFile()}.ended`;
    const endedText = fs.readFileSync(endedPath, 'utf-8');
    const endedDoc = JSON.parse(endedText);
    expect(endedDoc.version).toBe(1);
    expect(endedDoc.retired[OTHER.toLowerCase()]).toEqual([firstInc, secondInc]);
    if (process.platform !== 'win32') {
      expect(fs.statSync(endedPath).mode & 0o777).toBe(0o600);
    }

    // Side-file write cap boundary: exact size succeeds, 1 byte smaller throws pairing_bindings_full.
    const third = member();
    _setPairingBindingsLimitForTesting(Buffer.byteLength(endedText));
    expect(() => retireEndedPairings([first], [second])).not.toThrow();
    expect(() => retireEndedPairings([third], [])).toThrow('pairing_bindings_full');

    // Non-object JSON in .ended throws pairing_bindings_invalid (not TypeError) during side-file append.
    _setPairingBindingsLimitForTesting(32 * 1024 * 1024);
    fs.writeFileSync(endedPath, 'null');
    expect(() => retireEndedPairings([first], [second])).toThrow('pairing_bindings_invalid');

    // Corrupted .ended version fails closed on read even when base ledger has no retirements.
    const baseInc = 'c'.repeat(32);
    fs.writeFileSync(ledgerFile(), JSON.stringify({ version: 1, bindings: {}, retired: {} }));
    fs.writeFileSync(endedPath, JSON.stringify({ version: 2, retired: {} }));
    configure();
    expect(bindingState('connection', 'legacy', OTHER)).toBe('inactive');

    // Valid .ended merges with existing base.retired[peer] and adds new peers absent from base.
    fs.writeFileSync(ledgerFile(), JSON.stringify({ version: 1, bindings: {}, retired: { [OTHER.toLowerCase()]: [baseInc] } }));
    const otherPeer = Array(16).fill('dd').join(':');
    fs.writeFileSync(endedPath, JSON.stringify({ version: 1, retired: { [OTHER.toLowerCase()]: [firstInc], [otherPeer]: [''] } }));
    configure();
    const otherMember = member(otherPeer);
    peers = [first, otherMember];
    expect(bindingState('connection', 'rec', OTHER)).toBe('inactive');
    expect(bindingState('connection', 'rec', otherPeer)).toBe('inactive');
    // Base retirement (baseInc) was also preserved during merge.
    bindCreatedRecords('connection', [{ key: 'keep-base', peers: [otherPeer] }]);
    const merged = JSON.parse(fs.readFileSync(ledgerFile(), 'utf-8'));
    expect(merged.retired[OTHER.toLowerCase()]).toEqual([baseInc, firstInc]);
  });

  it('caches reads in memory, supports ephemeral hosts, and retries a cached unreadable ledger once on retirement', () => {
    peers = [member()];
    bindCreatedRecords('connection', [{ key: 'cached', peers: [OTHER] }]);
    // Deleting the file on disk does not drop the in-memory cache; retiring uses the cached ledger without re-reading.
    fs.rmSync(ledgerFile());
    expect(bindingState('connection', 'cached', OTHER)).toBe('active');
    const prior = peers[0];
    retireEndedPairings([prior], []);
    expect(JSON.parse(fs.readFileSync(ledgerFile(), 'utf-8')).retired[OTHER.toLowerCase()]).toEqual([savedPairingIncarnation(prior)]);

    // Cached unreadable ledger retries once on retirement and writes to main ledger if repaired.
    fs.writeFileSync(ledgerFile(), '{ broken');
    configure();
    expect(bindingState('connection', 'cached', OTHER)).toBe('inactive');
    fs.writeFileSync(ledgerFile(), JSON.stringify({ version: 1, bindings: {}, retired: {} }));
    const nextPeer = member();
    retireEndedPairings([nextPeer], []);
    expect(fs.existsSync(`${ledgerFile()}.ended`)).toBe(false);
    expect(JSON.parse(fs.readFileSync(ledgerFile(), 'utf-8')).retired[OTHER.toLowerCase()]).toEqual([savedPairingIncarnation(nextPeer)]);

    // Ephemeral host (file() === undefined) works purely in memory without touching disk.
    const ephemeralPeer = member();
    configurePairingBindings({
      peer: (fp) => (fp === OTHER.toLowerCase() ? ephemeralPeer : undefined),
      approved: () => true,
      self: () => SELF,
      file: () => undefined,
    });
    fs.rmSync(ledgerFile());
    bindCreatedRecords('connection', [{ key: 'mem', peers: [OTHER] }]);
    expect(bindingState('connection', 'mem', OTHER)).toBe('active');
    expect(fs.existsSync(ledgerFile())).toBe(false);
  });
});

describe('binding primitives, capturePairing, switchOffRecords, and default host', () => {
  const PEER_B = Array(16).fill('cc').join(':');

  it('handles unconfigured host safely across all APIs', () => {
    _resetPairingBindingsForTesting();
    _setPairingBindingsLimitForTesting(0);
    expect(recordBound('connection', 'k', [OTHER])).toBe(false);
    expect(recordBound('connection', 'k', [])).toBe(false);
    expect(bindingState('connection', 'k', OTHER)).toBe('active');
    expect(capturePairing(OTHER)()).toBe(true);
    expect(() => bindCreatedRecords('connection', [{ key: 'k', peers: [OTHER] }])).not.toThrow();
    expect(() => switchOffRecords('connection', [{ key: 'k', peers: [OTHER] }])).not.toThrow();
    expect(retireEndedPairings([member()], [])).toEqual([]);
    expect(() => retireAllPairings()).not.toThrow();
    expect(fs.existsSync(ledgerFile())).toBe(false);
  });

  it('normalizes mixed-case fingerprints and excludes self in remotePeers', () => {
    expect(remotePeers([undefined, SELF.toUpperCase(), OTHER.toUpperCase(), OTHER.toLowerCase()])).toEqual([OTHER.toLowerCase()]);
  });

  it('bindCreatedRecords, recordBound, and recordActive enforce multi-peer semantics, keepExisting, and skip no-op writes', () => {
    const a = member(OTHER);
    const b = member(PEER_B);
    peers = [a, b];

    // Empty created / all-empty peers do nothing even when writes fail.
    failWrites = true;
    expect(() => bindCreatedRecords('connection', [])).not.toThrow();
    expect(() => bindCreatedRecords('connection', [{ key: 'empty', peers: [] }])).not.toThrow();
    failWrites = false;

    // Mixed empty + non-empty peer records still bind the non-empty record.
    bindCreatedRecords('connection', [
      { key: 'local-only', peers: [] },
      { key: 'rec-a', peers: [OTHER.toUpperCase()] },
    ]);
    expect(recordBound('connection', 'rec-a', [OTHER])).toBe(true);
    expect(recordBound('connection', 'rec-a', [OTHER, PEER_B])).toBe(false);

    // Identical re-bind is a no-op (does not rewrite disk).
    failWrites = true;
    expect(() => bindCreatedRecords('connection', [{ key: 'rec-a', peers: [OTHER] }])).not.toThrow();
    failWrites = false;

    // Multi-peer recordActive requires every peer to be active.
    bindCreatedRecords('connection', [{ key: 'both', peers: [OTHER, PEER_B] }]);
    expect(recordActive('connection', 'both', [OTHER, PEER_B])).toBe(true);
    setPeers([member(OTHER), b]); // OTHER replaced, PEER_B still current
    expect(recordActive('connection', 'both', [OTHER, PEER_B])).toBe(false);

    // keepExisting preserves the old binding on OTHER while still binding PEER_B on the same record.
    bindCreatedRecords(
      'connection',
      [
        { key: 'rec-a', peers: [OTHER, PEER_B] },
        { key: 'second', peers: [OTHER] },
      ],
      { keepExisting: true },
    );
    expect(bindingState('connection', 'rec-a', OTHER)).toBe('inactive');
    expect(bindingState('connection', 'rec-a', PEER_B)).toBe('active');
    expect(recordBound('connection', 'rec-a', [OTHER, PEER_B])).toBe(true);
    expect(bindingState('connection', 'second', OTHER)).toBe('active');
  });

  it('capturePairing tracks exact pairing lifetime and fails closed on change, restoration, or unreadable ledger', () => {
    const first = member(OTHER);
    peers = [first];

    // Self (even uppercase) is always current.
    expect(capturePairing(SELF.toUpperCase())()).toBe(true);

    // Unpaired peer stays false even after it later pairs.
    const unapproved = capturePairing(PEER_B);
    expect(unapproved()).toBe(false);
    peers = [first, member(PEER_B)];
    expect(unapproved()).toBe(false);

    // Active peer stays current until removed/replaced, restored after retirement, or ledger becomes unreadable.
    const live = capturePairing(OTHER.toUpperCase());
    expect(live()).toBe(true);

    fs.writeFileSync(ledgerFile(), '{ unreadable');
    configure();
    expect(live()).toBe(false);

    fs.rmSync(ledgerFile());
    configure();
    expect(live()).toBe(true);

    setPeers([member(OTHER)]);
    expect(live()).toBe(false);

    // Restoring the ended peer from backup never revives the captured witness.
    peers = [first];
    expect(live()).toBe(false);
  });

  it('switchOffRecords disables records without deleting them, supports keepExisting, and skips no-op writes', () => {
    peers = [member(OTHER), member(PEER_B)];

    failWrites = true;
    expect(() => switchOffRecords('connection', [])).not.toThrow();
    failWrites = false;

    bindCreatedRecords('connection', [{ key: 'bound', peers: [OTHER] }]);
    // keepExisting leaves an existing binding alone while switching off an unbound legacy record in the same call.
    switchOffRecords(
      'connection',
      [
        { key: 'bound', peers: [OTHER] },
        { key: 'legacy', peers: [OTHER] },
      ],
      { keepExisting: true },
    );
    expect(bindingState('connection', 'bound', OTHER)).toBe('active');
    expect(bindingState('connection', 'legacy', OTHER)).toBe('inactive');

    // Already-UNBOUND peer is skipped without writing; a second peer on the same record is still switched off.
    failWrites = true;
    expect(() => switchOffRecords('connection', [{ key: 'legacy', peers: [OTHER] }])).not.toThrow();
    failWrites = false;

    switchOffRecords('connection', [
      { key: 'legacy', peers: [OTHER, PEER_B] },
      { key: 'bound', peers: [OTHER] },
    ]);
    expect(bindingState('connection', 'legacy', PEER_B)).toBe('inactive');
    expect(bindingState('connection', 'bound', OTHER)).toBe('inactive');
  });

  it('retireEndedPairings skips malformed fingerprints, handles legacy incarnationless rows, and retireAllPairings writes aside when unreadable', () => {
    const invalid = { ...member(OTHER), fingerprint: undefined as unknown as string };
    const legacy = { ...member(OTHER) }; // plain spread: no WeakMap incarnation
    const tracked = member(PEER_B);

    // Unchanged legacy peer ends nothing and does not write.
    expect(bindingState('connection', 'prime', OTHER)).toBe('inactive');
    failWrites = true;
    expect(retireEndedPairings([legacy], [legacy])).toEqual([]);
    failWrites = false;

    // Non-string fingerprint is skipped without stopping iteration over subsequent rows.
    const ended = retireEndedPairings([invalid, legacy, tracked], []);
    expect(ended).toEqual([
      { fingerprint: OTHER, incarnation: '' },
      { fingerprint: PEER_B, incarnation: savedPairingIncarnation(tracked) },
    ]);

    // retireAllPairings while ledger is unreadable records '*' in .ended so recovery keeps legacy records off.
    fs.writeFileSync(ledgerFile(), '{ unreadable');
    configure();
    retireAllPairings();
    expect(JSON.parse(fs.readFileSync(`${ledgerFile()}.ended`, 'utf-8')).retired['*']).toEqual(['']);
    fs.writeFileSync(ledgerFile(), JSON.stringify({ version: 1, bindings: {}, retired: {} }));
    configure();
    peers = [member(OTHER)];
    expect(bindingState('connection', 'legacy-after-reset', OTHER)).toBe('inactive');
  });

  it('defaultPairingBindingHost normalizes lookups, self, and ephemeral file mode', () => {
    const invalid = { ...member(OTHER), fingerprint: undefined as unknown as string };
    const validPeer = member(OTHER.toUpperCase());
    let selfFp: string | undefined = SELF.toUpperCase();
    let isEphemeral = false;

    const host = defaultPairingBindingHost({
      listPeers: () => [invalid, validPeer],
      approved: (p) => !p.networkPending,
      self: () => selfFp,
      ephemeral: () => isEphemeral,
    });

    expect(host.peer(OTHER.toLowerCase())).toBe(validPeer);
    expect(host.peer(PEER_B.toLowerCase())).toBeUndefined();
    expect(host.self()).toBe(SELF.toLowerCase());
    expect(host.file()).toBe(path.join(state.base, PAIRING_BINDINGS_FILE));

    selfFp = undefined;
    isEphemeral = true;
    expect(host.self()).toBeUndefined();
    expect(host.file()).toBeUndefined();
  });
});
