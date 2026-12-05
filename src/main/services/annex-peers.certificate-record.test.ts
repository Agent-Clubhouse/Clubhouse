import { removeTestTempDirSync } from '../../../test/temp-dir';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import type { AnnexPeer } from '../../shared/types';

// The peer store is the one place a saved pairing ends. Every way to end one (a removal,
// disconnect-all, removing this computer's own pairing, Reset Annex) records the
// certificate first, and keeps the pairing when that record can't be written.

vi.mock('electron', () => {
  let userDataPath = '';
  return { app: { getPath: (name: string) => (name === 'userData' ? userDataPath : ''), __setUserDataPath: (p: string) => { userDataPath = p; } } };
});
vi.mock('./log-service', () => ({ appLog: vi.fn() }));

import { addPeer, listPeers, removeAllPeers, removePeer, removePeerIfCurrent, resetPeerStore, resetForTests, trustOf } from './annex-peers';
import { knownCertificate, memoryKnownCertificatesForTests, resetKnownCertificatesForTests } from './annex-known-certificates';
import { app } from 'electron';

const pin = (n: string) => Array(32).fill(n).join(':');
function peer(fp: string, cert: string, extra: Partial<AnnexPeer> = {}): AnnexPeer {
  return {
    fingerprint: fp, publicKey: `pubkey-${fp}`, alias: fp, icon: 'computer', color: 'indigo',
    pairedAt: '2026-11-01T00:00:00.000Z', lastSeen: '', role: 'controller', kind: 'desktop',
    tlsCertificateFingerprint: cert, ...extra,
  };
}
const A = 'aa:aa:aa:aa:aa:aa:aa:aa:aa:aa:aa:aa:aa:aa:aa:aa';
const B = 'bb:bb:bb:bb:bb:bb:bb:bb:bb:bb:bb:bb:bb:bb:bb:bb';
/** Rows saved before the record existed: what an upgraded computer starts with. */
function legacy(...rows: AnnexPeer[]): ReturnType<typeof memoryKnownCertificatesForTests> {
  for (const row of rows) addPeer(row);
  const fresh = memoryKnownCertificatesForTests();
  resetKnownCertificatesForTests(fresh);
  return fresh;
}
const onDisk = (disk: { text?: string }) => (JSON.parse(disk.text ?? '{"certificates":{}}') as { certificates: Record<string, string> }).certificates;

describe('the peer store records certificates before a pairing ends', () => {
  let tmpDir: string;
  let disk: ReturnType<typeof memoryKnownCertificatesForTests>;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'annex-peer-certificates-'));
    (app as unknown as { __setUserDataPath: (p: string) => void }).__setUserDataPath(tmpDir);
    resetForTests();
    disk = memoryKnownCertificatesForTests();
    resetKnownCertificatesForTests(disk);
  });
  afterEach(() => {
    resetForTests();
    removeTestTempDirSync(tmpDir);
  });

  it('records a pairing when it is saved, before anything can remove it', () => {
    addPeer(peer(A, pin('01')));
    expect(onDisk(disk)[A]).toBe(pin('01'));
    // Once recorded, ending it needs no further write: a failing disk can't strand it.
    disk.fail.write = new Error('disk full');
    removeAllPeers();
    expect(listPeers()).toEqual([]);
    disk.fail = {};
    // Paired again here with another certificate: the person's decision moves the record.
    addPeer(peer(A, pin('02')));
    expect(onDisk(disk)[A]).toBe(pin('02'));
  });

  it('records before a removal, while the row is still saved', () => {
    disk = legacy(peer(A, pin('01')));
    const write = disk.write;
    let saved: boolean | undefined;
    disk.write = (body) => { saved ??= listPeers().some((p) => p.fingerprint === A); write(body); };
    expect(removePeer(A)).toBe(true);
    expect(saved).toBe(true);
    expect(onDisk(disk)[A]).toBe(pin('01'));
  });

  it.each([
    ['a removal', () => { removePeer(A); }],
    ['disconnect-all and Remove all', () => { removeAllPeers(); }],
    ['Reset Annex', () => { resetPeerStore(); }],
  ])('%s keeps every pairing when the record cannot be written', (_label, end) => {
    disk = legacy(peer(A, pin('01')), peer(B, pin('03'), { role: 'satellite' }));
    disk.fail.write = new Error('disk full');
    expect(end).toThrow();
    resetForTests();
    resetKnownCertificatesForTests(disk);
    expect(listPeers().map((p) => p.fingerprint).sort()).toEqual([A, B]);
  });

  it.each([
    ['disconnect-all and Remove all', () => { removeAllPeers(); }],
    ['Reset Annex', () => { resetPeerStore(); }],
  ])('%s ends every pairing and keeps every certificate', (_label, end) => {
    addPeer(peer(A, pin('01')));
    addPeer(peer(B, pin('03'), { role: 'satellite', kind: 'phone' }));
    end();
    expect(listPeers()).toEqual([]);
    resetKnownCertificatesForTests(disk);
    expect(knownCertificate(A)).toBe(pin('01'));
    expect(knownCertificate(B)).toBe(pin('03'));
  });

  it('removing this computer\'s own one-to-one pairing records it first, and is not removed when that fails', () => {
    disk = legacy(peer(A, pin('01')));
    const saved = listPeers().find((p) => p.fingerprint === A)!;
    const expected = { ...trustOf(saved), kind: saved.kind };
    disk.fail.write = new Error('disk full');
    expect(removePeerIfCurrent(expected, () => {})).toBe('not-removed');
    expect(listPeers().some((p) => p.fingerprint === A)).toBe(true);
    disk.fail = {};
    expect(removePeerIfCurrent(expected, () => {})).toBe('removed');
    expect(onDisk(disk)[A]).toBe(pin('01'));
  });

  it('keeps the history on disk across a restart, in the real file', () => {
    resetKnownCertificatesForTests();
    addPeer(peer(A, pin('01')));
    removeAllPeers();
    resetForTests();
    expect(knownCertificate(A)).toBe(pin('01'));
    expect(fs.existsSync(path.join(tmpDir, 'annex-known-certificates.json'))).toBe(true);
  });
});
