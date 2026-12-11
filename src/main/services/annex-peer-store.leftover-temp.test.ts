import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { AnnexPeer } from '../../shared/types';
import { AnnexPeerStore, resetPeerPersistenceForTests } from './annex-peer-store';
import { countLeftoverTempFiles } from './settings-store';
import { appLog } from './log-service';

vi.mock('electron', () => ({ app: { getPath: vi.fn(() => ''), on: vi.fn() } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));

const DAY_MS = 24 * 60 * 60 * 1000;
const FOREIGN_PID = process.pid === 999999 ? 999998 : 999999;
let directory: string;
let file: string;
const peer = (fingerprint = 'fixture-peer'): AnnexPeer => ({ fingerprint, publicKey: `public-${fingerprint}`,
  alias: 'Fixture', icon: 'computer', color: 'indigo', role: 'member', kind: 'desktop',
  pairedAt: '2026-11-30T00:00:00.000Z', lastSeen: '2026-11-30T00:00:00.000Z' });

function place(name: string, ageMs: number): string {
  const target = path.join(directory, name);
  fs.writeFileSync(target, 'leftover');
  const when = new Date(Date.now() - ageMs);
  fs.utimesSync(target, when, when);
  return target;
}
const countLogs = () => vi.mocked(appLog).mock.calls.filter((call) => call[2] === 'Found leftover Annex pairing temp files');

beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'annex-leftover-temp-'));
  file = path.join(directory, 'annex-peers.json');
  resetPeerPersistenceForTests();
  vi.mocked(appLog).mockClear();
});
afterEach(() => {
  resetPeerPersistenceForTests();
  fs.rmSync(directory, { recursive: true, force: true });
});

describe('countLeftoverTempFiles', () => {
  it('counts only old, foreign, regular, dot-prefixed generated temps in the store folder, and removes nothing', () => {
    const old = 2 * DAY_MS;
    const kept = [
      place(`.annex-peers.json.tmp-${FOREIGN_PID}-1`, old), // counted
      place(`.annex-peers.json.bak.tmp-${FOREIGN_PID}-3`, old), // counted
      place(`.annex-peers.json.tmp-${FOREIGN_PID}-2`, 60_000), // fresh (an active writer)
      place(`.annex-peers.json.tmp-${process.pid}-1`, old), // this process
      place(`annex-peers.json.tmp-${FOREIGN_PID}-1`, old), // non-dot legacy name
      place(`.annex-peers.json.tmp-0${FOREIGN_PID}-1`, old), // not a generated name
      place(`.annex-peers.json.tmp-${FOREIGN_PID}-1.extra`, old),
      place('.annex-peers.json.tmp-crashed', old),
      place('annex-peers.json.unreadable', old),
      place('annex-peers.json.unreadable.1', old),
      place('annex-peers.json', old),
      place('annex-peers.json.bak', old),
      place(`.other.json.tmp-${FOREIGN_PID}-1`, old),
    ];
    fs.mkdirSync(path.join(directory, `.annex-peers.json.tmp-${FOREIGN_PID}-4`));
    const nested = path.join(directory, 'nested');
    fs.mkdirSync(nested);
    kept.push(place(path.join('nested', `.annex-peers.json.tmp-${FOREIGN_PID}-5`), old));
    if (process.platform !== 'win32') {
      const link = path.join(directory, `.annex-peers.json.tmp-${FOREIGN_PID}-6`);
      fs.symlinkSync(kept[0], link);
      const when = new Date(Date.now() - old);
      fs.lutimesSync(link, when, when);
      kept.push(link);
    }

    expect(countLeftoverTempFiles(file)).toBe(2);
    for (const target of kept) expect(fs.lstatSync(target)).toBeTruthy();
    expect(fs.statSync(path.join(directory, `.annex-peers.json.tmp-${FOREIGN_PID}-4`)).isDirectory()).toBe(true);
  });

  it('returns zero when the folder cannot be listed', () => {
    expect(countLeftoverTempFiles(path.join(directory, 'missing', 'annex-peers.json'))).toBe(0);
  });
});

describe('AnnexPeerStore leftover temp count', () => {
  it('logs only the count, once per process, after a normal commit with a refreshed backup', () => {
    const leftover = place(`.annex-peers.json.tmp-${FOREIGN_PID}-1`, 2 * DAY_MS);
    const store = new AnnexPeerStore(file);
    store.load();
    expect(countLogs()).toHaveLength(0);
    store.save([peer()]);
    expect(countLogs()).toEqual([['core:annex', 'info', 'Found leftover Annex pairing temp files', { meta: { count: 1 } }]]);
    store.save([peer(), peer('second')]);
    new AnnexPeerStore(file).save([peer()]);
    expect(countLogs()).toHaveLength(1);
    expect(fs.existsSync(leftover)).toBe(true);
  });

  it('does not count on load, an unchanged save or an explicit reset', () => {
    fs.writeFileSync(file, JSON.stringify([peer()]), { mode: 0o600 });
    place(`.annex-peers.json.tmp-${FOREIGN_PID}-1`, 2 * DAY_MS);
    const store = new AnnexPeerStore(file);
    store.load();
    store.save([peer()]);
    store.save([], true);
    expect(countLogs()).toHaveLength(0);
  });

  it('does nothing while the store is blocked', () => {
    fs.writeFileSync(file, '[{"fingerprint":');
    fs.writeFileSync(`${file}.bak`, 'not json');
    const leftover = place(`.annex-peers.json.tmp-${FOREIGN_PID}-1`, 2 * DAY_MS);
    const store = new AnnexPeerStore(file);
    expect(store.load()).toEqual([]);
    expect(store.readOnly).toBe(true);
    expect(() => store.save([peer()])).toThrow();
    expect(countLogs()).toHaveLength(0);
    expect(fs.existsSync(leftover)).toBe(true);
  });

  it('does nothing right after recovering from the backup', () => {
    fs.writeFileSync(`${file}.bak`, JSON.stringify([peer()]), { mode: 0o600 });
    fs.writeFileSync(file, '[{"fingerprint":');
    const leftover = place(`.annex-peers.json.tmp-${FOREIGN_PID}-1`, 2 * DAY_MS);
    const store = new AnnexPeerStore(file);
    expect(store.load()).toEqual([peer()]);
    expect(store.problem).toBeUndefined();
    store.save([peer(), peer('second')]);
    expect(countLogs()).toHaveLength(0);
    expect(fs.existsSync(leftover)).toBe(true);
  });

  it('does nothing when the backup refresh fails', () => {
    const leftover = place(`.annex-peers.json.tmp-${FOREIGN_PID}-1`, 2 * DAY_MS);
    const store = new AnnexPeerStore(file);
    store.load();
    fs.mkdirSync(`${file}.bak`); // a folder cannot be replaced by the backup's rename
    store.save([peer()]);
    expect(store.problem?.code).toBe('backup-failed');
    expect(countLogs()).toHaveLength(0);
    expect(fs.existsSync(leftover)).toBe(true);
  });
});
