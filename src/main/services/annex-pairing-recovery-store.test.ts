import { removeTestTempDirSync } from '../../../test/temp-dir';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
const fixture = vi.hoisted(() => ({ root: '' }));
vi.mock('electron', () => ({ app: { getPath: () => fixture.root } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
import * as peers from './annex-peers';
const original = { fingerprint: 'fixture-phone', publicKey: 'inert-key', alias: 'Phone', icon: 'phone', color: 'blue',
  pairedAt: '2026-01-01T00:00:00.000Z', lastSeen: '2026-01-01T00:00:00.000Z', role: 'controller' as const,
  kind: 'phone' as const, tlsCertificateFingerprint: 'original-pin', pairingId: 'original-pairing' };
const expected = () => ({ ...peers.trustOf(original), kind: original.kind });
const current = () => {};
beforeEach(() => { fixture.root = fs.mkdtempSync(path.join(os.tmpdir(), 'pairing-recovery-store-')); peers.resetForTests(); });
afterEach(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); peers.resetForTests(); removeTestTempDirSync(fixture.root); });
it('removes only the original pairing and preserves unrelated trust on reopen', () => {
  peers.addPeer(original); peers.addPeer({ ...original, fingerprint: 'other-phone' });
  expect(peers.removePeerIfCurrent(expected(), current)).toBe('removed');
  peers.resetForTests();
  expect(peers.getPeer(original.fingerprint)).toBeUndefined();
  expect(peers.getPeer('other-phone')?.tlsCertificateFingerprint).toBe('original-pin');
});
it.each([{ pairingId: 'new-pairing' }, { tlsCertificateFingerprint: 'new-pin' }, { pairedAt: '2026-02-01T00:00:00.000Z' }])('does not remove replacement trust: %o', changed => {
  peers.addPeer({ ...original, ...changed });
  const file = path.join(fixture.root, 'annex-peers.json'), before = fs.readFileSync(file);
  expect(peers.removePeerIfCurrent(expected(), current)).toBe('not-removed');
  expect(fs.readFileSync(file)).toEqual(before);
});
it('preserves actual #4017 blocked-store refusal without resetting or replacing files', () => {
  const file = path.join(fixture.root, 'annex-peers.json');
  fs.writeFileSync(file, 'broken trust'); fs.writeFileSync(`${file}.bak`, 'broken backup');
  expect(() => peers.assertPairingStoreWritable()).toThrow('pairing_store_unavailable');
  expect(peers.removePeerIfCurrent(expected(), current)).toBe('not-removed');
  expect(fs.readFileSync(file, 'utf8')).toBe('broken trust');
  expect(fs.readFileSync(`${file}.bak`, 'utf8')).toBe('broken backup');
});
it.each(['before-rename', 'after-rename'] as const)('reports the real atomic-store disposition %s and reopens consistently', phase => {
  peers.addPeer(original);
  const file = path.join(fixture.root, 'annex-peers.json'), rename = fs.renameSync, flush = fs.fsyncSync;
  let renamed = false, directoryFsyncFailures = 0;
  vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (String(to) === file && phase === 'before-rename') throw new Error('inert rename failure');
    rename(from, to); if (String(to) === file) renamed = true;
  });
  vi.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
    if (renamed && fs.fstatSync(fd).isDirectory()) {
      directoryFsyncFailures++;
      throw new Error('inert directory flush failure');
    }
    flush(fd);
  });
  syncBuiltinESMExports();
  // Windows does not attempt directory fsync; its successful rename is confirmed.
  const unconfirmed = phase === 'after-rename' && process.platform !== 'win32';
  expect(peers.removePeerIfCurrent(expected(), current)).toBe(phase === 'before-rename' ? 'not-removed' : unconfirmed ? 'removed-unconfirmed' : 'removed');
  expect(renamed).toBe(phase === 'after-rename');
  expect(directoryFsyncFailures).toBe(unconfirmed ? 1 : 0);
  expect(!!peers.getPeer(original.fingerprint)).toBe(phase === 'before-rename');
  vi.restoreAllMocks(); syncBuiltinESMExports(); peers.resetForTests();
  expect(!!peers.getPeer(original.fingerprint)).toBe(phase === 'before-rename');
});
