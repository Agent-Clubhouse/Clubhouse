import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { syncBuiltinESMExports } from 'module';
import { app } from 'electron';
import type { AnnexPeer } from '../../shared/types';

// Reset Annex ends every saved pairing. When the peer file can't be read, the rows that
// were listed from it (none) can't stand for every pairing, so all of them count as ended.

vi.mock('electron', async () => {
  const { EventEmitter } = await import('events');
  return { app: Object.assign(new EventEmitter(), { getPath: vi.fn(() => '') }) };
});
vi.mock('./log-service', () => ({ appLog: vi.fn() }));

import * as peers from './annex-peers';
import { peerStoreIsReadOnly } from './annex-peer-store';
import { memoryKnownCertificatesForTests, resetKnownCertificatesForTests } from './annex-known-certificates';
import { EVERY_PAIRING, PAIRING_BINDINGS_FILE, bindingState, onPairingRetired, type EndedPairing } from './pairing-bindings';

const P = 'aa:aa:aa:aa:aa:aa:aa:aa:aa:aa:aa:aa:aa:aa:aa:aa';
const row = (fingerprint = P): AnnexPeer => ({
  fingerprint, publicKey: `public-${fingerprint}`, alias: 'Fixture', icon: 'computer', color: 'indigo',
  role: 'controller', kind: 'desktop', tlsCertificateFingerprint: 'pin-1', tlsCertificatePem: 'public certificate',
  pairedAt: '2026-12-01T00:00:00.000Z', lastSeen: '',
});
/** A record made before bindings existed: no entry in the ledger for it. */
const legacy = () => bindingState('connection', 'legacy-record', P);

let directory: string;
let file: string;
const ledgerFile = () => path.join(directory, PAIRING_BINDINGS_FILE);
const ledger = () => (fs.existsSync(ledgerFile()) ? JSON.parse(fs.readFileSync(ledgerFile(), 'utf8')) as { retired: Record<string, string[]> } : undefined);
const corrupt = () => {
  fs.writeFileSync(file, '{not json', { mode: 0o600 });
  fs.writeFileSync(`${file}.bak`, '{not json either', { mode: 0o600 });
};
const announced: EndedPairing[] = [];
const everyPairingTold = () => announced.filter((ended) => ended === EVERY_PAIRING).length;
let unwatch: () => void = () => {};

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'annex-reset-retire-'));
  file = path.join(directory, 'annex-peers.json');
  vi.mocked(app.getPath).mockReturnValue(directory);
  peers.resetForTests();
  resetKnownCertificatesForTests(memoryKnownCertificatesForTests());
  announced.length = 0;
  unwatch = onPairingRetired((ended) => { announced.push(ended); });
});
afterEach(() => {
  unwatch();
  peers.resetForTests(); vi.restoreAllMocks(); syncBuiltinESMExports();
  fs.rmSync(directory, { recursive: true, force: true });
});

describe('Reset Annex while the saved pairings cannot be read', () => {
  it('ends every pairing even after the unreadable file was listed, so a legacy record stays off when the same computer pairs again', () => {
    corrupt();
    expect(peers.listPeers()).toEqual([]);
    expect(peerStoreIsReadOnly()).toBe(true);
    peers.resetPeerStore();
    expect(ledger()?.retired['*']).toEqual(['']);
    // Told once, by identity, so what switches off with a pairing reads again.
    expect(announced).toEqual([EVERY_PAIRING]);
    expect(announced[0]).toBe(EVERY_PAIRING);
    expect(everyPairingTold()).toBe(1);
    // The same computer paired again after the reset.
    peers.addPeer(row());
    expect(legacy()).toBe('inactive');
    // Its new pairing is not refused: a record bound to it now could act. Nothing is created here.
    expect(ledger()?.retired[P]).toBeUndefined();
  });

  it('ends every pairing when nothing had listed the file first (unchanged)', () => {
    corrupt();
    peers.resetPeerStore();
    expect(ledger()?.retired['*']).toEqual(['']);
    expect(announced).toEqual([EVERY_PAIRING]);
    expect(everyPairingTold()).toBe(1);
    peers.addPeer(row());
    expect(legacy()).toBe('inactive');
  });

  it('stops before anything is ended when a recovery copy cannot be saved', () => {
    corrupt();
    expect(peers.listPeers()).toEqual([]);
    const before = fs.readFileSync(file);
    const open = fs.openSync;
    vi.spyOn(fs, 'openSync').mockImplementation((target, flags, mode) => {
      if (flags === 'wx' && String(target).includes('.unreadable')) throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
      return open(target, flags, mode);
    });
    syncBuiltinESMExports();
    expect(() => peers.resetPeerStore()).toThrow(/recovery copy/);
    expect(ledger()).toBeUndefined();
    expect(fs.readFileSync(file)).toEqual(before);
    expect(peerStoreIsReadOnly()).toBe(true);
    expect(announced).toEqual([]);
  });

  it('reports a failure to record the ending and leaves the peer file as it was', () => {
    corrupt();
    expect(peers.listPeers()).toEqual([]);
    const before = fs.readFileSync(file);
    // Neither the ledger nor its side file can be read or written.
    fs.mkdirSync(ledgerFile());
    fs.mkdirSync(`${ledgerFile()}.ended`);
    expect(() => peers.resetPeerStore()).toThrow();
    expect(fs.readFileSync(file)).toEqual(before);
    expect(peerStoreIsReadOnly()).toBe(true);
    expect(announced).toEqual([]);
  });
});

describe('Reset Annex when the peer file cannot be replaced after the ending was recorded', () => {
  it('reports the failure and tells no one, with the ending kept on record', () => {
    corrupt();
    expect(peers.listPeers()).toEqual([]);
    const before = fs.readFileSync(file);
    const rename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === file) throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
      return rename(from, to);
    });
    syncBuiltinESMExports();
    expect(() => peers.resetPeerStore()).toThrow();
    // Recorded before the peer file was to change, and kept: fail closed.
    expect(ledger()?.retired['*']).toEqual(['']);
    expect(fs.readFileSync(file)).toEqual(before);
    // Nothing is told about a reset that didn't finish.
    expect(announced).toEqual([]);
  });
});

describe('Reset Annex with readable saved pairings (unchanged)', () => {
  it('ends each listed pairing by name and announces it, without ending every pairing', () => {
    peers.addPeer(row());
    expect(legacy()).toBe('active');
    peers.resetPeerStore();
    const saved = ledger();
    expect(saved?.retired['*']).toBeUndefined();
    expect(saved?.retired[P]).toHaveLength(1);
    expect(announced).toEqual([{ fingerprint: P, incarnation: saved?.retired[P][0] }]);
    expect(everyPairingTold()).toBe(0);
    peers.addPeer(row());
    expect(legacy()).toBe('inactive');
  });

  it('ends every pairing, told once, when nothing had listed a readable file first (retirement unchanged)', () => {
    peers.addPeer(row());
    // As at launch: nothing has listed the saved pairings yet.
    peers.resetForTests();
    resetKnownCertificatesForTests(memoryKnownCertificatesForTests());
    peers.resetPeerStore();
    expect(ledger()?.retired['*']).toEqual(['']);
    expect(announced).toEqual([EVERY_PAIRING]);
    expect(everyPairingTold()).toBe(1);
  });

  it('ends nothing when the file is readable and empty', () => {
    expect(peers.listPeers()).toEqual([]);
    expect(peerStoreIsReadOnly()).toBe(false);
    peers.resetPeerStore();
    expect(ledger()?.retired['*']).toBeUndefined();
    expect(announced).toEqual([]);
  });
});
