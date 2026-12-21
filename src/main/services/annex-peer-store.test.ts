import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { app } from 'electron';
import type { AnnexPeer } from '../../shared/types';
import * as peers from './annex-peers';
import { annexPeerStore, flushPeerObservations, peekPeerStoreProblem, PEER_OBSERVATION_FLUSH_MS } from './annex-peer-store';
import { appLog } from './log-service';
import { memoryKnownCertificatesForTests, resetKnownCertificatesForTests } from './annex-known-certificates';
import { freshSavedPairing, savedPairingIncarnation } from './annex-pairing-incarnation';

vi.mock('electron', async () => {
  const { EventEmitter } = await import('events');
  return { app: Object.assign(new EventEmitter(), { getPath: vi.fn(() => '') }) };
});
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  const mocked = { ...actual,
    readFileSync: vi.fn(actual.readFileSync), writeFileSync: vi.fn(actual.writeFileSync),
    fsyncSync: vi.fn(actual.fsyncSync), openSync: vi.fn(actual.openSync),
    chmodSync: vi.fn(actual.chmodSync), renameSync: vi.fn(actual.renameSync),
  };
  return { ...mocked, default: mocked };
});
function restoreFileMocks(): void {
  vi.restoreAllMocks();
  vi.mocked(fs.readFileSync).mockReset(); vi.mocked(fs.writeFileSync).mockReset();
  vi.mocked(fs.fsyncSync).mockReset(); vi.mocked(fs.openSync).mockReset();
  vi.mocked(fs.chmodSync).mockReset(); vi.mocked(fs.renameSync).mockReset();
}

let directory: string;
let file: string;
const peer = (fingerprint = 'fixture-peer'): AnnexPeer => ({ fingerprint, publicKey: `public-${fingerprint}`,
  alias: 'Fixture', icon: 'computer', color: 'indigo', role: 'member', kind: 'desktop',
  tlsCertificateFingerprint: 'pin-1', tlsCertificatePem: 'public certificate', pairingId: 'pairing-1',
  pairedAt: '2026-11-30T00:00:00.000Z', lastSeen: '2026-11-30T00:00:00.000Z' });
beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
  directory = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'annex-trust-store-')));
  file = path.join(directory, 'annex-peers.json');
  vi.mocked(app.getPath).mockReturnValue(directory);
  peers.resetForTests();
  // The certificate record has its own file and tests (annex-peers.certificate-record.test.ts); these count the peer file's IO.
  resetKnownCertificatesForTests(memoryKnownCertificatesForTests());
});
afterEach(() => {
  peers.resetForTests(); restoreFileMocks(); vi.useRealTimers();
  fs.rmSync(directory, { recursive: true, force: true });
});
const writesTo = (spy: { mock: { calls: readonly (readonly unknown[])[] } }, target: string) => spy.mock.calls.filter((call) => call[1] === target).length;

describe('atomic Annex pairing trust', () => {
  it.each([false, true])('flushes observations on a legacy peer without changing retained fields (case duplicate: %s)', (duplicate) => {
    const legacy = { fingerprint: 'legacy', alias: '  Retained name  ', role: 'member', pairingId: 'legacy-pair', retained: { value: ' original ' } };
    const original = [legacy, ...(duplicate ? [{ ...legacy, fingerprint: 'LEGACY' }] : [])];
    fs.writeFileSync(file, JSON.stringify(original), { mode: 0o600 });
    peers.noteReached('legacy', '192.168.1.28', 7432, 'discovered');
    const observed = { ...legacy, knownHosts: ['192.168.1.28'], hostPorts: { '192.168.1.28': 7432 }, mainPort: 7432,
      sharedEndpoints: { '192.168.1.28': 7432 }, lastSeen: '2026-12-01T00:00:00.000Z' };
    expect(peers.getPeer('legacy')).toEqual(observed);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(original);
    expect(annexPeerStore().flush()).toBe(true);
    const saved = fs.readFileSync(file);
    expect(JSON.parse(saved.toString())).toEqual([observed, ...original.slice(1)]);
    expect(peekPeerStoreProblem()).toBeUndefined();
    expect(() => peers.addPeer({ ...observed, role: 'controller' } as unknown as AnnexPeer)).toThrow(/invalid/);
    expect(fs.readFileSync(file)).toEqual(saved);
    expect(peekPeerStoreProblem()?.code).toBe('write-failed');
  });

  it('pairs a new device and flushes observations without migrating an unchanged legacy row', () => {
    const legacy = { fingerprint: 'legacy', alias: '  Original name  ', role: 'member',
      knownHosts: ['legacy.local'], mainPort: 7432, typedHost: 'legacy.local:7432', retained: { value: ' original ' } };
    const legacyBytes = JSON.stringify(legacy);
    fs.writeFileSync(file, JSON.stringify([legacy]), { mode: 0o600 });
    expect(JSON.stringify(peers.listPeers()[0])).toBe(legacyBytes);
    peers.addPeer(peer('new-device'));
    expect(JSON.stringify(JSON.parse(fs.readFileSync(file, 'utf8'))[0])).toBe(legacyBytes);
    peers.updateLastSeen('new-device');
    expect(peers.getPeer('new-device')?.lastSeen).toBe('2026-12-01T00:00:00.000Z');
    expect(annexPeerStore().flush()).toBe(true);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(JSON.stringify(saved[0])).toBe(legacyBytes);
    expect(saved[1].lastSeen).toBe('2026-12-01T00:00:00.000Z');
    expect(peekPeerStoreProblem()).toBeUndefined();
  });

  it('retains existing case duplicates on an unrelated write without permitting a new duplicate', () => {
    const retained = [{ ...peer('legacy'), typedHost: 'legacy.local:7432', knownHosts: ['legacy.local'] }, peer('LEGACY')];
    fs.writeFileSync(file, JSON.stringify(retained), { mode: 0o600 });
    expect(peers.listPeers()).toEqual(retained);
    peers.addPeer(peer('unrelated'));
    const bytes = fs.readFileSync(file);
    expect(JSON.parse(bytes.toString()).slice(0, 2).map((row: AnnexPeer) => JSON.stringify(row))).toEqual(retained.map((row) => JSON.stringify(row)));
    expect(peekPeerStoreProblem()).toBeUndefined();
    expect(() => annexPeerStore().save([...peers.listPeers(), peer('Unrelated')])).toThrow(/invalid/);
    expect(fs.readFileSync(file)).toEqual(bytes);
    expect(peekPeerStoreProblem()?.code).toBe('write-failed');
  });

  it('updates the existing device when paired again with a case-variant fingerprint', () => {
    peers.addPeer(peer('Device'));
    const incarnation = savedPairingIncarnation(peers.getPeer('Device')!);
    peers.addPeer({ ...peer('DEVICE'), alias: 'Updated name' });
    expect(peers.listPeers()).toEqual([{ ...peer('DEVICE'), alias: 'Updated name' }]);
    expect(incarnation).toMatch(/^[a-f0-9]{32}$/);
    expect(savedPairingIncarnation(peers.getPeer('DEVICE')!)).toBe(incarnation);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(peers.listPeers().map(peer => ({ ...peer, savedPairingIncarnation: incarnation })));
    expect(peekPeerStoreProblem()).toBeUndefined();
  });

  it('refuses a new or changed invalid row and raises the write-failed notice', () => {
    const legacy = { fingerprint: 'legacy', alias: 'Retained' };
    fs.writeFileSync(file, JSON.stringify([legacy]), { mode: 0o600 });
    const before = fs.readFileSync(file);
    expect(() => peers.addPeer({ ...peer('invalid-new'), publicKey: undefined } as unknown as AnnexPeer)).toThrow(/invalid/);
    expect(peekPeerStoreProblem()?.code).toBe('write-failed');
    expect(peers.listPeers()).toEqual([legacy]);
    expect(() => peers.addPeer({ ...legacy, alias: 'Changed invalid legacy row' } as AnnexPeer)).toThrow(/invalid/);
    expect(fs.readFileSync(file)).toEqual(before);
    expect(peers.listPeers()).toEqual([legacy]);
    expect(peekPeerStoreProblem()?.code).toBe('write-failed');
  });

  it('retains legacy display-only rows and independent malformed metadata without resetting the warm cache', () => {
    const retained = [{ fingerprint: 'offline-machine', alias: 'Offline studio', role: 'member', kind: 'desktop', pairingId: 'test-pair' },
      { fingerprint: 'other-machine', alias: 42, pairingId: { invalid: true } }];
    fs.writeFileSync(file, JSON.stringify(retained), { mode: 0o600 });
    const before = fs.readFileSync(file);
    expect(peers.listPeers()).toEqual(retained);
    expect(peers.getPeer('offline-machine')?.pairingId).toBe('test-pair');
    expect(peekPeerStoreProblem()).toBeUndefined();
    const reads = vi.mocked(fs.readFileSync).mockClear(); const writes = vi.mocked(fs.writeFileSync).mockClear();
    const receipts: Array<{ current(): boolean }> = [];
    expect(peers.capturePeerPairingForDisplay('offline-machine', { receipts }).state).toBe('unavailable');
    expect(peers.readPeerMetadataForDisplay('offline-machine').state).toBe('ok');
    expect(receipts[0].current()).toBe(true);
    expect(reads).not.toHaveBeenCalled(); expect(writes).not.toHaveBeenCalled();
    reads.mockRestore(); writes.mockRestore();
    expect(fs.readFileSync(file)).toEqual(before);
  });

  it.each(['ENOSPC', 'crash-before-rename'])('keeps previous main and backup byte-identical after %s', (failure) => {
    peers.addPeer(peer());
    const before = fs.readFileSync(file); const backup = fs.readFileSync(`${file}.bak`);
    if (failure === 'ENOSPC') {
      const write = vi.mocked(fs.writeFileSync).getMockImplementation()!;
      vi.mocked(fs.writeFileSync).mockClear().mockImplementation((target, ...args) => {
        if (typeof target === 'number') {
          fs.writeSync(target, '[truncated');
          throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
        }
        return write(target, ...args);
      });
    } else {
      vi.mocked(fs.fsyncSync).mockClear().mockImplementation(() => { throw Object.assign(new Error('interrupted'), { code: 'EIO' }); });
    }
    expect(() => peers.addPeer(peer('new-peer'))).toThrow();
    expect(fs.readFileSync(file)).toEqual(before);
    expect(fs.readFileSync(`${file}.bak`)).toEqual(backup);
    expect(peers.getPeer('new-peer')).toBeUndefined();
    expect(peekPeerStoreProblem()?.code).toBe('write-failed');
    expect(fs.readdirSync(directory).sort()).toEqual(['annex-peers.json', 'annex-peers.json.bak']);
  });

  it('keeps the last-good backup when an observation primary publication fails', () => {
    peers.addPeer(freshSavedPairing(peer()));
    const before = fs.readFileSync(file); const backup = fs.readFileSync(`${file}.bak`);
    const rename = vi.mocked(fs.renameSync).getMockImplementation()!;
    vi.mocked(fs.renameSync).mockClear().mockImplementation((from, to) => {
      if (to === file) throw Object.assign(new Error('primary publication failed'), { code: 'EIO' });
      rename(from, to);
    });
    peers.updateLastSeen(peer().fingerprint);
    expect(annexPeerStore().flush()).toBe(false);
    expect(peekPeerStoreProblem()?.code).toBe('write-failed');
    expect(fs.readFileSync(file)).toEqual(before);
    expect(fs.readFileSync(`${file}.bak`)).toEqual(backup);
    expect(fs.readdirSync(directory).sort()).toEqual(['annex-peers.json', 'annex-peers.json.bak']);
  });

  it('starts empty only when primary and backup are both missing', () => {
    expect(peers.listPeers()).toEqual([]);
    expect(peekPeerStoreProblem()).toBeUndefined();
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.existsSync(`${file}.bak`)).toBe(false);
  });

  it('recovers a truncated main from its good backup and ignores an orphaned crash temp', () => {
    peers.addPeer(freshSavedPairing(peer()));
    const good = fs.readFileSync(`${file}.bak`);
    fs.writeFileSync(file, '[{"fingerprint":');
    fs.writeFileSync(path.join(directory, '.annex-peers.json.tmp-crashed'), '[partial', { mode: 0o600 });
    peers.resetForTests();
    expect(peers.listPeers()).toEqual([peer()]);
    expect(fs.readFileSync(file)).toEqual(good);
    expect(fs.readFileSync(`${file}.bak`)).toEqual(good);
    expect(appLog).toHaveBeenCalledWith('core:annex', 'warn', expect.any(String), { meta: { code: 'peer_store_recovered' } });
  });

  it('neither follows nor removes an existing temp name on collision', () => {
    peers.addPeer(peer());
    const bytes = fs.readFileSync(file); const open = vi.mocked(fs.openSync).getMockImplementation()!;
    let collision: fs.PathLike | undefined;
    vi.mocked(fs.openSync).mockClear().mockImplementation((target, flags, mode) => {
      if (flags === 'wx' && !collision) { collision = target; fs.writeFileSync(target, 'retained collision', { mode: 0o600 }); }
      return open(target, flags, mode);
    });
    expect(() => peers.addPeer(peer('new-peer'))).toThrow();
    expect(fs.readFileSync(file)).toEqual(bytes);
    expect(collision).toBeDefined();
    expect(fs.readFileSync(collision!, 'utf8')).toBe('retained collision');
  });

  it.each([false, true])('blocks all writes after unreadable main and backup (backup present: %s), until explicit reset', (hasBackup) => {
    fs.writeFileSync(file, '[truncated', { mode: 0o600 });
    if (hasBackup) fs.writeFileSync(`${file}.bak`, '{partial', { mode: 0o600 });
    const rename = vi.mocked(fs.renameSync).mockClear();
    expect(peers.listPeers()).toEqual([]);
    expect(peekPeerStoreProblem()?.code).toBe('unreadable');
    expect(peers.peekStatusPeers()).toBeNull();
    expect(() => peers.addPeer(peer())).toThrow(/unreadable/);
    expect(() => peers.removeAllPeers()).toThrow(/unreadable/);
    flushPeerObservations(); app.emit('before-quit');
    expect(rename).not.toHaveBeenCalled();
    expect(fs.readFileSync(file, 'utf8')).toBe('[truncated');
    if (hasBackup) expect(fs.readFileSync(`${file}.bak`, 'utf8')).toBe('{partial');
    peers.resetPeerStore();
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual([]);
    expect(JSON.parse(fs.readFileSync(`${file}.bak`, 'utf8'))).toEqual([]);
    expect(peekPeerStoreProblem()).toBeUndefined();
    peers.addPeer(peer());
    expect(peers.listPeers()).toEqual([peer()]);
  });

  it('recognizes user repair on local Settings refresh without overwriting a failed parse', () => {
    fs.writeFileSync(file, 'broken', { mode: 0o600 });
    expect(peers.listPeers()).toEqual([]);
    fs.writeFileSync(file, JSON.stringify([peer()]));
    peers.retryPeerStoreAfterRepair();
    expect(peers.listPeers()).toEqual([peer()]);
    expect(peekPeerStoreProblem()).toBeUndefined();
  });

  it('creates main and backup temps private from the start, and flushes each file before rename and its directory after', () => {
    const sequence: string[] = []; const modes: number[] = [];
    const open = vi.mocked(fs.openSync).getMockImplementation()!; const sync = vi.mocked(fs.fsyncSync).getMockImplementation()!; const rename = vi.mocked(fs.renameSync).getMockImplementation()!;
    vi.mocked(fs.openSync).mockClear().mockImplementation((target, flags, mode) => {
      const fd = open(target, flags, mode);
      if (flags === 'wx') modes.push(fs.fstatSync(fd).mode & 0o777);
      return fd;
    });
    vi.mocked(fs.fsyncSync).mockClear().mockImplementation((fd) => { sequence.push(fs.fstatSync(fd).isDirectory() ? 'directory' : 'file'); sync(fd); });
    vi.mocked(fs.renameSync).mockClear().mockImplementation((from, to) => { sequence.push(to === file ? 'main-rename' : 'backup-rename'); rename(from, to); });
    const chmod = vi.mocked(fs.chmodSync).mockClear();
    peers.addPeer(peer());
    expect(sequence).toEqual(process.platform === 'win32' ? ['file', 'main-rename', 'file', 'backup-rename'] : ['file', 'main-rename', 'directory', 'file', 'backup-rename', 'directory']);
    expect(chmod).not.toHaveBeenCalled();
    if (process.platform !== 'win32') {
      expect(modes).toEqual([0o600, 0o600]);
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      expect(fs.statSync(`${file}.bak`).mode & 0o777).toBe(0o600);
    }
  });

  it.each(['refresh-failed', 'interrupted-before-refresh'])('never recovers revoked trust after %s and a subsequently corrupt main', (failure) => {
    peers.addPeer(peer('keep')); peers.addPeer(peer('revoked'));
    const rename = vi.mocked(fs.renameSync).getMockImplementation()!; const open = vi.mocked(fs.openSync).getMockImplementation()!;
    let mainCommitted = false;
    vi.mocked(fs.renameSync).mockClear().mockImplementation((from, to) => {
      if (to === file) {
        expect(JSON.parse(fs.readFileSync(`${file}.bak`, 'utf8')).invalid).toBe(true);
        rename(from, to); mainCommitted = true; return;
      }
      if (to === `${file}.bak` && mainCommitted && failure === 'refresh-failed') throw Object.assign(new Error('backup full'), { code: 'ENOSPC' });
      rename(from, to);
    });
    vi.mocked(fs.openSync).mockClear().mockImplementation((target, flags, mode) => {
      if (mainCommitted && flags === 'wx' && failure === 'interrupted-before-refresh') throw Object.assign(new Error('interrupted'), { code: 'EIO' });
      return open(target, flags, mode);
    });
    expect(peers.removePeer('revoked')).toBe(true);
    expect(peekPeerStoreProblem()?.code).toBe('backup-failed');
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).map((row: AnnexPeer) => row.fingerprint)).toEqual(['keep']);
    restoreFileMocks();
    fs.writeFileSync(file, '[{"fingerprint":');
    peers.resetForTests();
    expect(peers.listPeers()).toEqual([]);
    expect(peekPeerStoreProblem()?.code).toBe('unreadable');
    expect(() => peers.addPeer(peer('new'))).toThrow(/unreadable/);
    expect(fs.readFileSync(file, 'utf8')).toBe('[{"fingerprint":');
  });

  it.each(['EMFILE', 'EACCES', 'EBUSY', 'EIO', 'EPERM'])('never overwrites a good main from an older backup after %s', (code) => {
    peers.addPeer(peer('a')); peers.addPeer(peer('b'));
    fs.writeFileSync(`${file}.bak`, JSON.stringify([peer('a')]), { mode: 0o600 });
    const original = vi.mocked(fs.readFileSync).getMockImplementation()!; const before = original(file, undefined);
    const rename = vi.mocked(fs.renameSync).mockClear();
    const reads = vi.mocked(fs.readFileSync).mockClear().mockImplementation((target, ...args) => {
      if (target === file) throw Object.assign(new Error('temporarily unavailable'), { code });
      return original(target, ...args);
    });
    vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out');
    peers.resetForTests();
    expect(peers.listPeers()).toEqual([]);
    expect(peekPeerStoreProblem()?.code).toBe('read-failed');
    expect(reads.mock.calls.filter(([target]) => target === file)).toHaveLength(3);
    expect(reads.mock.calls.filter(([target]) => target === `${file}.bak`)).toHaveLength(0);
    expect(rename).not.toHaveBeenCalled();
    expect(original(file, undefined)).toEqual(before);
  });

  it('retries a one-off EMFILE and retains the newer main unchanged', () => {
    peers.addPeer(freshSavedPairing(peer('a'))); peers.addPeer(freshSavedPairing(peer('b')));
    fs.writeFileSync(`${file}.bak`, JSON.stringify([peer('a')]));
    const original = vi.mocked(fs.readFileSync).getMockImplementation()!; const before = original(file, undefined); let failed = false;
    vi.mocked(fs.readFileSync).mockClear().mockImplementation((target, ...args) => {
      if (target === file && !failed) { failed = true; throw Object.assign(new Error('temporary'), { code: 'EMFILE' }); }
      return original(target, ...args);
    });
    const rename = vi.mocked(fs.renameSync).mockClear();
    peers.resetForTests();
    expect(peers.listPeers().map((row) => row.fingerprint)).toEqual(['a', 'b']);
    expect(rename).not.toHaveBeenCalled(); expect(original(file, undefined)).toEqual(before);
  });

  const invalidSnapshots = [
    [{}], [{ fingerprint: 5, role: 'controller' }], [{ alias: 'x' }],
    [{ ...peer(), role: { invalid: true } }], [{ ...peer(), kind: 7 }], [{ ...peer(), networkPending: 'no' }],
    [{ ...peer(), knownHosts: [5] }], [{ ...peer(), publicKey: undefined }], [{ ...peer(), pairedAt: undefined }],
    [peer('same'), peer('SAME')],
  ];
  it.each(invalidSnapshots.map((rows, index) => ({ rows, index })))('rejects schema-invalid recovery and proposed snapshot $index', ({ rows }) => {
    fs.writeFileSync(file, 'corrupt main', { mode: 0o600 });
    fs.writeFileSync(`${file}.bak`, JSON.stringify(rows), { mode: 0o600 });
    const backup = fs.readFileSync(`${file}.bak`); const rename = vi.mocked(fs.renameSync).mockClear();
    expect(peers.listPeers()).toEqual([]); expect(peekPeerStoreProblem()?.code).toBe('unreadable');
    expect(rename).not.toHaveBeenCalled(); expect(fs.readFileSync(file, 'utf8')).toBe('corrupt main');
    expect(fs.readFileSync(`${file}.bak`)).toEqual(backup);
    peers.resetPeerStore(); rename.mockClear();
    const good = fs.readFileSync(file);
    const store = annexPeerStore();
    expect(() => store.save(rows as unknown as AnnexPeer[])).toThrow(/invalid/);
    expect(rename).not.toHaveBeenCalled(); expect(fs.readFileSync(file)).toEqual(good);
  });

  it.runIf(process.platform === 'win32')('retries two Windows sharing violations before committing', () => {
    const rename = vi.mocked(fs.renameSync).getMockImplementation()!; let attempts = 0;
    vi.mocked(fs.renameSync).mockClear().mockImplementation((from, to) => {
      if (to === file && ++attempts <= 2) throw Object.assign(new Error('sharing violation'), { code: 'EPERM' });
      rename(from, to);
    });
    const wait = vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out');
    peers.addPeer(peer());
    expect(attempts).toBe(3); expect(wait.mock.calls.map((args) => args[3])).toEqual([50, 100]);
    expect(peers.listPeers()).toEqual([peer()]);
  });

});

describe('coalesced observations keep reconnects off synchronous disk writes', () => {
  it('coalesces 100 reconnects into one main commit per window, while memory stays current', () => {
    peers.addPeer(peer());
    // Illustration of the old one-write-per-observation design. This is not
    // an execution of the previous savePeers implementation.
    const legacyFile = path.join(directory, 'baseline-peers.json');
    const legacyWrites = vi.mocked(fs.writeFileSync).mockClear();
    for (let index = 0; index < 100; ++index) fs.writeFileSync(legacyFile,
      JSON.stringify([{ ...peer(), lastSeen: new Date(Date.parse('2026-12-01T00:00:00Z') + index * 100).toISOString() }], null, 2),
      { encoding: 'utf8', mode: 0o600 });
    const beforeMainWrites = legacyWrites.mock.calls.filter(([target]) => target === legacyFile).length;
    expect(beforeMainWrites).toBe(100);
    const rename = vi.mocked(fs.renameSync).mockClear();
    for (let index = 0; index < 100; ++index) {
      vi.setSystemTime(new Date(Date.parse('2026-12-01T00:00:00Z') + index * 100));
      peers.noteReached(peer().fingerprint, '192.168.1.28', 7432);
    }
    expect(peers.getPeer(peer().fingerprint)?.lastSeen).toBe('2026-12-01T00:00:09.900Z');
    const afterImmediateMainWrites = writesTo(rename, file);
    expect(afterImmediateMainWrites).toBe(0);
    expect(rename).not.toHaveBeenCalled();
    vi.advanceTimersByTime(PEER_OBSERVATION_FLUSH_MS);
    expect(writesTo(rename, file)).toBe(1);
    expect(writesTo(rename, `${file}.bak`)).toBe(1);
    const counts = { reconnects: 100, beforeMainWrites, afterImmediateMainWrites, afterWindowMainWrites: writesTo(rename, file), afterWindowBackupWrites: writesTo(rename, `${file}.bak`) };
    expect(counts).toEqual({ reconnects: 100, beforeMainWrites: 100, afterImmediateMainWrites: 0, afterWindowMainWrites: 1, afterWindowBackupWrites: 1 });
    process.stdout.write(`annex_flap_write_counts ${JSON.stringify(counts)}\n`);
    const saved = peers.getPeer(peer().fingerprint)!;
    rename.mockClear(); peers.addPeer(saved);
    expect(rename).not.toHaveBeenCalled();
  });

  it('commits a trust change immediately with pending observations, clearing the scheduled flush', () => {
    peers.addPeer(peer());
    peers.updateLastSeen(peer().fingerprint);
    const rename = vi.mocked(fs.renameSync).mockClear();
    peers.addPeer({ ...peers.getPeer(peer().fingerprint)!, tlsCertificateFingerprint: 'pin-2', pairingId: 'pairing-2' });
    expect(writesTo(rename, file)).toBe(1);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))[0]).toMatchObject({ tlsCertificateFingerprint: 'pin-2', pairingId: 'pairing-2', lastSeen: '2026-12-01T00:00:00.000Z' });
    vi.advanceTimersByTime(PEER_OBSERVATION_FLUSH_MS * 2);
    expect(writesTo(rename, file)).toBe(1);
  });

  it('flushes pending observations on quit', () => {
    peers.addPeer(peer()); peers.updateLastSeen(peer().fingerprint);
    app.emit('before-quit');
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))[0].lastSeen).toBe('2026-12-01T00:00:00.000Z');
  });

  it('a crash before observation flush loses only observations, preserving the already committed trust', () => {
    peers.addPeer({ ...peer(), tlsCertificateFingerprint: 'pin-2', pairingId: 'pairing-2' });
    const bytes = fs.readFileSync(file);
    peers.updateLastSeen(peer().fingerprint);
    expect(peers.getPeer(peer().fingerprint)?.lastSeen).toBe('2026-12-01T00:00:00.000Z');
    expect(fs.readFileSync(file)).toEqual(bytes);
    peers.resetForTests(); // Simulated crash: memory/timers vanish without the quit flush.
    expect(peers.getPeer(peer().fingerprint)).toMatchObject({ tlsCertificateFingerprint: 'pin-2', pairingId: 'pairing-2', lastSeen: peer().lastSeen });
  });
});

describe('Reset keeps a recovery copy of unreadable pairing files', () => {
  // Not valid UTF-8, so only a byte-for-byte copy can match.
  const mainBytes = Buffer.from([0x5b, 0x22, 0xff, 0xfe, 0x00, 0x6d]);
  const backupBytes = Buffer.from([0x7b, 0x22, 0xc3, 0x28, 0x00, 0x62]);
  const states = [
    { name: 'main and backup unreadable', main: mainBytes, backup: backupBytes },
    { name: 'main unreadable, no backup', main: mainBytes, backup: undefined },
    { name: 'no main, backup unreadable', main: undefined, backup: backupBytes },
  ];
  const bytesAt = (target: string) => (fs.existsSync(target) ? fs.readFileSync(target) : undefined);
  const seed = (main: Buffer | undefined, backup: Buffer | undefined) => {
    // Wider than private on purpose: the copies must not inherit it.
    if (main) fs.writeFileSync(file, main, { mode: 0o644 });
    if (backup) fs.writeFileSync(`${file}.bak`, backup, { mode: 0o644 });
  };
  const copies = () => fs.readdirSync(directory).filter((name) => name.includes('.unreadable')).sort();

  it.each(states.flatMap((state) => [true, false].map((listed) => ({ ...state, listed }))))(
    'copies every unreadable file privately before replacing it: $name (listed first: $listed)', ({ main, backup, listed }) => {
      seed(main, backup);
      if (listed) {
        expect(peers.listPeers()).toEqual([]);
        expect(peekPeerStoreProblem()?.code).toBe('unreadable');
      }
      peers.resetPeerStore();
      expect(bytesAt(`${file}.unreadable`)).toEqual(main);
      expect(bytesAt(`${file}.bak.unreadable`)).toEqual(backup);
      expect(copies()).toEqual([...(backup ? ['annex-peers.json.bak.unreadable'] : []), ...(main ? ['annex-peers.json.unreadable'] : [])]);
      if (process.platform !== 'win32') for (const name of copies()) expect(fs.statSync(path.join(directory, name)).mode & 0o777).toBe(0o600);
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual([]);
      expect(peekPeerStoreProblem()).toBeUndefined();
    });

  it.each([
    { name: 'the main copy', failing: 'annex-peers.json.unreadable', main: mainBytes, backup: backupBytes },
    { name: 'the backup copy', failing: 'annex-peers.json.bak.unreadable', main: mainBytes, backup: backupBytes },
    { name: 'the only copy, no backup', failing: 'annex-peers.json.unreadable', main: mainBytes, backup: undefined },
    { name: 'the only copy, no main', failing: 'annex-peers.json.bak.unreadable', main: undefined, backup: backupBytes },
  ])('refuses and leaves the originals when $name cannot be written', ({ failing, main, backup }) => {
    seed(main, backup);
    expect(peers.listPeers()).toEqual([]);
    const open = vi.mocked(fs.openSync).getMockImplementation()!;
    const failure = vi.mocked(fs.openSync).mockClear().mockImplementation((target, flags, mode) => {
      if (flags === 'wx' && target === path.join(directory, failing)) throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
      return open(target, flags, mode);
    });
    const rename = vi.mocked(fs.renameSync).mockClear();
    expect(() => peers.resetPeerStore()).toThrow(/recovery copy/);
    expect(rename).not.toHaveBeenCalled();
    expect(bytesAt(file)).toEqual(main);
    expect(bytesAt(`${file}.bak`)).toEqual(backup);
    expect(() => peers.addPeer(peer())).toThrow(/unreadable/);
    expect(appLog).toHaveBeenCalledWith('core:annex', 'warn', expect.any(String), { meta: { code: 'peer_store_recovery_copy_failed' } });
    // Once the copy can be written, the same Reset goes through.
    failure.mockRestore();
    peers.resetPeerStore();
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual([]);
  });

  it('refuses when a saved file cannot be read at all', () => {
    peers.addPeer(peer());
    const original = vi.mocked(fs.readFileSync).getMockImplementation()!; const before = original(file, undefined); const backup = original(`${file}.bak`, undefined);
    peers.resetForTests();
    resetKnownCertificatesForTests(memoryKnownCertificatesForTests());
    vi.mocked(fs.readFileSync).mockClear().mockImplementation((target, ...args) => {
      if (target === file) throw Object.assign(new Error('not permitted'), { code: 'EACCES' });
      return original(target, ...args);
    });
    const rename = vi.mocked(fs.renameSync).mockClear();
    vi.spyOn(Atomics, 'wait').mockReturnValue('timed-out');
    expect(() => peers.resetPeerStore()).toThrow(/recovery copy/);
    expect(rename).not.toHaveBeenCalled();
    expect(original(file, undefined)).toEqual(before);
    expect(original(`${file}.bak`, undefined)).toEqual(backup);
  });

  it('never overwrites an earlier recovery copy', () => {
    seed(mainBytes, backupBytes);
    fs.writeFileSync(`${file}.unreadable`, 'earlier main copy', { mode: 0o600 });
    fs.writeFileSync(`${file}.bak.unreadable`, 'earlier backup copy', { mode: 0o600 });
    peers.resetPeerStore();
    expect(fs.readFileSync(`${file}.unreadable`, 'utf8')).toBe('earlier main copy');
    expect(fs.readFileSync(`${file}.bak.unreadable`, 'utf8')).toBe('earlier backup copy');
    expect(fs.readFileSync(`${file}.unreadable.1`)).toEqual(mainBytes);
    expect(fs.readFileSync(`${file}.bak.unreadable.1`)).toEqual(backupBytes);
  });

  it('makes no copy when the saved pairings can be read', () => {
    peers.addPeer(peer());
    peers.resetPeerStore();
    expect(copies()).toEqual([]);
    expect(peers.listPeers()).toEqual([]);
  });
});
