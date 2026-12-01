import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { syncBuiltinESMExports } from 'module';
import { app } from 'electron';
import type { AnnexPeer } from '../../shared/types';
import * as peers from './annex-peers';
import { flushPeerObservations, peekPeerStoreProblem, PEER_OBSERVATION_FLUSH_MS } from './annex-peer-store';
import { appLog } from './log-service';

vi.mock('electron', async () => {
  const { EventEmitter } = await import('events');
  return { app: Object.assign(new EventEmitter(), { getPath: vi.fn(() => '') }) };
});
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
let directory: string;
let file: string;
const peer = (fingerprint = 'fixture-peer'): AnnexPeer => ({ fingerprint, publicKey: `public-${fingerprint}`,
  alias: 'Fixture', icon: 'computer', color: 'indigo', role: 'member', kind: 'desktop',
  tlsCertificateFingerprint: 'pin-1', tlsCertificatePem: 'public certificate', pairingId: 'pairing-1',
  pairedAt: '2026-11-30T00:00:00.000Z', lastSeen: '2026-11-30T00:00:00.000Z' });
beforeEach(() => {
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-12-01T00:00:00Z'));
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'annex-trust-store-'));
  file = path.join(directory, 'annex-peers.json');
  vi.mocked(app.getPath).mockReturnValue(directory);
  peers.resetForTests();
});
afterEach(() => {
  peers.resetForTests(); vi.restoreAllMocks(); syncBuiltinESMExports(); vi.useRealTimers();
  fs.rmSync(directory, { recursive: true, force: true });
});
const writesTo = (spy: { mock: { calls: readonly (readonly unknown[])[] } }, target: string) => spy.mock.calls.filter((call) => call[1] === target).length;

describe('atomic Annex pairing trust', () => {
  it('retains legacy display-only rows and independent malformed metadata without resetting the warm cache', () => {
    const retained = [{ fingerprint: 'offline-machine', alias: 'Offline studio', role: 'member', kind: 'desktop', pairingId: 'test-pair' },
      { fingerprint: 'other-machine', alias: 42, pairingId: { invalid: true } }];
    fs.writeFileSync(file, JSON.stringify(retained), { mode: 0o600 });
    const before = fs.readFileSync(file);
    expect(peers.listPeers()).toEqual(retained);
    expect(peers.getPeer('offline-machine')?.pairingId).toBe('test-pair');
    expect(peekPeerStoreProblem()).toBeUndefined();
    const reads = vi.spyOn(fs, 'readFileSync'); const writes = vi.spyOn(fs, 'writeFileSync'); syncBuiltinESMExports();
    const receipts: Array<{ current(): boolean }> = [];
    expect(peers.capturePeerPairingForDisplay('offline-machine', { receipts }).state).toBe('unavailable');
    expect(peers.readPeerMetadataForDisplay('offline-machine').state).toBe('ok');
    expect(receipts[0].current()).toBe(true);
    expect(reads).not.toHaveBeenCalled(); expect(writes).not.toHaveBeenCalled();
    reads.mockRestore(); writes.mockRestore(); syncBuiltinESMExports();
    expect(fs.readFileSync(file)).toEqual(before);
  });

  it.each(['ENOSPC', 'crash-before-rename'])('keeps previous main and backup byte-identical after %s', (failure) => {
    peers.addPeer(peer());
    const before = fs.readFileSync(file); const backup = fs.readFileSync(`${file}.bak`);
    if (failure === 'ENOSPC') {
      const write = fs.writeFileSync;
      vi.spyOn(fs, 'writeFileSync').mockImplementation((target, ...args) => {
        if (typeof target === 'number') {
          fs.writeSync(target, '[truncated');
          throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
        }
        return write(target, ...args);
      });
    } else {
      vi.spyOn(fs, 'fsyncSync').mockImplementation(() => { throw Object.assign(new Error('interrupted'), { code: 'EIO' }); });
    }
    syncBuiltinESMExports();
    expect(() => peers.addPeer(peer('new-peer'))).toThrow();
    expect(fs.readFileSync(file)).toEqual(before);
    expect(fs.readFileSync(`${file}.bak`)).toEqual(backup);
    expect(peers.getPeer('new-peer')).toBeUndefined();
    expect(peekPeerStoreProblem()?.code).toBe('write-failed');
    expect(fs.readdirSync(directory).sort()).toEqual(['annex-peers.json', 'annex-peers.json.bak']);
  });

  it('recovers a truncated main from its good backup and ignores an orphaned crash temp', () => {
    peers.addPeer(peer());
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
    const bytes = fs.readFileSync(file); const open = fs.openSync;
    let collision: fs.PathLike | undefined;
    vi.spyOn(fs, 'openSync').mockImplementation((target, flags, mode) => {
      if (flags === 'wx' && !collision) { collision = target; fs.writeFileSync(target, 'retained collision', { mode: 0o600 }); }
      return open(target, flags, mode);
    }); syncBuiltinESMExports();
    expect(() => peers.addPeer(peer('new-peer'))).toThrow();
    expect(fs.readFileSync(file)).toEqual(bytes);
    expect(collision).toBeDefined();
    expect(fs.readFileSync(collision!, 'utf8')).toBe('retained collision');
  });

  it.each([false, true])('blocks all writes after unreadable main and backup (backup present: %s), until explicit reset', (hasBackup) => {
    fs.writeFileSync(file, '[truncated', { mode: 0o600 });
    if (hasBackup) fs.writeFileSync(`${file}.bak`, '{partial', { mode: 0o600 });
    const rename = vi.spyOn(fs, 'renameSync'); syncBuiltinESMExports();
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
    const open = fs.openSync; const sync = fs.fsyncSync; const rename = fs.renameSync;
    vi.spyOn(fs, 'openSync').mockImplementation((target, flags, mode) => {
      const fd = open(target, flags, mode);
      if (flags === 'wx') modes.push(fs.fstatSync(fd).mode & 0o777);
      return fd;
    });
    vi.spyOn(fs, 'fsyncSync').mockImplementation((fd) => { sequence.push(fs.fstatSync(fd).isDirectory() ? 'directory' : 'file'); sync(fd); });
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => { sequence.push(to === file ? 'main-rename' : 'backup-rename'); rename(from, to); });
    const chmod = vi.spyOn(fs, 'chmodSync'); syncBuiltinESMExports();
    peers.addPeer(peer());
    expect(sequence).toEqual(process.platform === 'win32' ? ['file', 'main-rename', 'file', 'backup-rename'] : ['file', 'main-rename', 'directory', 'file', 'backup-rename', 'directory']);
    expect(chmod).not.toHaveBeenCalled();
    if (process.platform !== 'win32') {
      expect(modes).toEqual([0o600, 0o600]);
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      expect(fs.statSync(`${file}.bak`).mode & 0o777).toBe(0o600);
    }
  });

  it('preserves the last good backup when only its refresh fails, and retries it without rewriting unchanged main', () => {
    peers.addPeer(peer());
    const backup = fs.readFileSync(`${file}.bak`); const rename = fs.renameSync;
    const spy = vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === `${file}.bak`) throw Object.assign(new Error('backup full'), { code: 'ENOSPC' });
      rename(from, to);
    }); syncBuiltinESMExports();
    peers.addPeer({ ...peer(), tlsCertificateFingerprint: 'pin-2' });
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))[0].tlsCertificateFingerprint).toBe('pin-2');
    expect(fs.readFileSync(`${file}.bak`)).toEqual(backup);
    expect(peekPeerStoreProblem()?.code).toBe('backup-failed');
    spy.mockImplementation(rename); spy.mockClear();
    peers.addPeer({ ...peer(), tlsCertificateFingerprint: 'pin-2' });
    expect(writesTo(spy, file)).toBe(0);
    expect(fs.readFileSync(`${file}.bak`)).toEqual(fs.readFileSync(file));
  });
});

describe('coalesced observations keep reconnects off synchronous disk writes', () => {
  it('coalesces 100 reconnects into one main commit per window, while memory stays current', () => {
    peers.addPeer(peer());
    // Frozen baseline from ba0069d02: noteReached called savePeers, which
    // directly wrote the main file once for every connection observation.
    const legacyFile = path.join(directory, 'baseline-peers.json');
    const legacyWrites = vi.spyOn(fs, 'writeFileSync');
    for (let index = 0; index < 100; ++index) fs.writeFileSync(legacyFile,
      JSON.stringify([{ ...peer(), lastSeen: new Date(Date.parse('2026-12-01T00:00:00Z') + index * 100).toISOString() }], null, 2),
      { encoding: 'utf8', mode: 0o600 });
    const beforeMainWrites = legacyWrites.mock.calls.filter(([target]) => target === legacyFile).length;
    expect(beforeMainWrites).toBe(100);
    const rename = vi.spyOn(fs, 'renameSync'); syncBuiltinESMExports();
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
    const rename = vi.spyOn(fs, 'renameSync'); syncBuiltinESMExports();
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
