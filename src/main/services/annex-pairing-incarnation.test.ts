import { removeTestTempDirSync } from '../../../test/temp-dir';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
import { inspect } from 'node:util';
const fixture = vi.hoisted(() => ({ root: '' }));
vi.mock('electron', () => ({ app: { getPath: () => fixture.root } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
import * as peers from './annex-peers';
import { AnnexPeerStore, annexPeerStore } from './annex-peer-store';
import { appLog } from './log-service';
import { HumanPairingLifetimes } from './annex-human-pairing';
import { MobileCommandService } from './mobile-control';
import { copySavedPairing, decodeSavedPairing, encodeSavedPairings, freshSavedPairing, rowsByIdentity, savedPairingIncarnation } from './annex-pairing-incarnation';
import type { AnnexPeer } from '../../shared/types';
const row = (): AnnexPeer => ({ fingerprint: 'saved-human', publicKey: 'inert-key', role: 'controller', kind: 'phone',
  alias: 'Person', icon: 'phone', color: 'blue', pairedAt: 'same-date', lastSeen: '', tlsCertificateFingerprint: 'same-pin' });
const filename = () => path.join(fixture.root, 'annex-peers.json');
const lifetimes = (read = () => peers.getPeer('saved-human'), session = false) => new HumanPairingLifetimes(() => {
  const peer = read(); return peer ? { peer, session } : undefined;
}, peers.trustOf);
beforeEach(() => { fixture.root = fs.mkdtempSync(path.join(os.tmpdir(), 'saved-incarnation-')); peers.resetForTests(); });
afterEach(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); peers.resetForTests(); removeTestTempDirSync(fixture.root); });
it('migrates trusted legacy once through the real store and keeps the saved owner through reload', () => {
  fs.writeFileSync(filename(), JSON.stringify([row()]));
  const saved = peers.getPeer('saved-human')!, stamp = savedPairingIncarnation(saved)!, first = lifetimes().capture(saved.fingerprint);
  expect(stamp).toMatch(/^[a-f0-9]{32}$/);
  expect(JSON.parse(fs.readFileSync(filename(), 'utf8'))[0].savedPairingIncarnation).toBe(stamp);
  const bytes = fs.readFileSync(filename()); peers.resetForTests();
  expect(savedPairingIncarnation(peers.getPeer(saved.fingerprint)!)).toBe(stamp);
  expect(lifetimes().capture(saved.fingerprint).key).toBe(first.key);
  expect(fs.readFileSync(filename())).toEqual(bytes);
});
it('real trusted-copy saves preserve the owner; equal-scalar explicit re-pair replaces it and retires captured work', () => {
  peers.addPeer(freshSavedPairing(row()));
  const live = lifetimes(), first = live.capture('saved-human'), original = peers.getPeer('saved-human')!, stamp = savedPairingIncarnation(original);
  peers.recordLastSeen(original.fingerprint, new Date('2026-01-01')); annexPeerStore().flush();
  peers.setTypedHost(original.fingerprint, 'fixture.invalid:7443');
  expect(savedPairingIncarnation(peers.getPeer(original.fingerprint)!)).toBe(stamp);
  expect(first.current()).toBe(true);
  peers.resetForTests(); expect(lifetimes().capture(original.fingerprint).key).toBe(first.key);
  const equal = peers.getPeer(original.fingerprint)!;
  peers.addPeer(freshSavedPairing(equal)); // Both production accepted-saved paths use this factory.
  expect(peers.trustOf(peers.getPeer(original.fingerprint)!)).toEqual(peers.trustOf(equal));
  expect(savedPairingIncarnation(peers.getPeer(original.fingerprint)!)).not.toBe(stamp);
  expect(first.current()).toBe(false);
  expect(live.capture(original.fingerprint).key).not.toBe(first.key);
  peers.resetForTests(); expect(lifetimes().capture(original.fingerprint).key).not.toBe(first.key);
});
it('a process-local captured request never resurrects when the same saved artifact is restored', () => {
  const saved = freshSavedPairing(row()); let selected: AnnexPeer | undefined = saved;
  const live = lifetimes(() => selected), first = live.capture(saved.fingerprint);
  selected = undefined; live.observe(); selected = copySavedPairing(saved, { ...saved }); live.observe();
  expect(live.capture(saved.fingerprint).key).toBe(first.key); // Same artifact owner, separate request witness.
  expect(first.current()).toBe(false);
});
it('a disposable owner-bound artifact model permits saved restart recovery and refuses session/shadow or re-paired owners', () => {
  peers.addPeer(freshSavedPairing(row())); const savedOwner = lifetimes().capture('saved-human').key;
  const artifact = path.join(fixture.root, 'inert-artifact.json'); fs.writeFileSync(artifact, JSON.stringify({ owner: savedOwner, value: 'PRIVATE_ARTIFACT' }));
  const read = (owner: string | undefined) => { const stored = JSON.parse(fs.readFileSync(artifact, 'utf8')); return owner && stored.owner === owner ? stored.value : 'owner_refused'; };
  peers.resetForTests(); expect(read(lifetimes().capture('saved-human').key)).toBe('PRIVATE_ARTIFACT');
  const session = lifetimes(() => row(), true).capture('saved-human').key;
  fs.writeFileSync(artifact, JSON.stringify({ owner: session, value: 'PRIVATE_ARTIFACT' }));
  expect(read(lifetimes(() => undefined, true).capture('saved-human').key)).toBe('owner_refused');
  expect(read(lifetimes().capture('saved-human').key)).toBe('owner_refused'); // Saved shadow cannot assume session owner.
  expect(read(lifetimes(() => row(), true).capture('saved-human').key)).toBe('owner_refused');
  fs.writeFileSync(artifact, JSON.stringify({ owner: savedOwner, value: 'PRIVATE_ARTIFACT' }));
  peers.addPeer(freshSavedPairing(peers.getPeer('saved-human')!)); peers.resetForTests();
  expect(read(lifetimes().capture('saved-human').key)).toBe('owner_refused');
});
it('incarnation and derived owner never become peer properties, spreads, display/IPC-like clones, wire or log values', () => {
  peers.addPeer(freshSavedPairing(row())); peers.resetForTests();
  const peer = peers.getPeer('saved-human')!, stamp = savedPairingIncarnation(peer)!, owner = lifetimes().capture(peer.fingerprint).key!;
  expect(owner).toMatch(/^[a-f0-9]{64}$/);
  for (const value of [peer, { ...peer }, peers.listPeers(), peers.listPeersForDisplay(), peers.peekStatusPeers(), structuredClone(peer), peers.trustOf(peer)]) {
    const result = inspect(value, { showHidden: true, depth: 8 });
    expect(result).not.toContain(stamp); expect(result).not.toContain(owner); expect(result).not.toContain('savedPairingIncarnation');
    expect(JSON.stringify(value)).not.toContain(stamp); expect(JSON.stringify(value)).not.toContain(owner);
  }
  expect(inspect(vi.mocked(appLog).mock.calls, { depth: 8 })).not.toContain(stamp);
  expect(inspect(vi.mocked(appLog).mock.calls, { depth: 8 })).not.toContain(owner);
});
it.each(['before-rename', 'after-rename'] as const)('failed migration %s returns no volatile owner, then reopens consistently', (phase) => {
  if (phase === 'after-rename' && process.platform === 'win32') return; // it.each passes no test context; Real directory-fsync failure exists only where supported.
  fs.writeFileSync(filename(), JSON.stringify([row()])); const previous = fs.readFileSync(filename());
  const rename = fs.renameSync, flush = fs.fsyncSync; let renamed = false, injected = 0;
  vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
    if (String(to) === filename() && phase === 'before-rename') { injected++; throw new Error('inert failure'); }
    rename(from, to); if (String(to) === filename()) renamed = true;
  });
  vi.spyOn(fs, 'fsyncSync').mockImplementation(fd => { if (renamed && fs.fstatSync(fd).isDirectory()) { injected++; throw new Error('inert failure'); } flush(fd); });
  syncBuiltinESMExports();
  expect(peers.listPeers()).toEqual([]); expect(injected).toBe(1); expect(annexPeerStore().readOnly).toBe(true);
  if (phase === 'before-rename') expect(fs.readFileSync(filename())).toEqual(previous);
  const committed = phase === 'after-rename' ? JSON.parse(fs.readFileSync(filename(), 'utf8'))[0].savedPairingIncarnation : undefined;
  vi.restoreAllMocks(); syncBuiltinESMExports(); peers.resetForTests();
  expect(savedPairingIncarnation(peers.getPeer('saved-human')!)).toMatch(/^[a-f0-9]{32}$/);
  if (committed) expect(savedPairingIncarnation(peers.getPeer('saved-human')!)).toBe(committed);
});
it('blocked primary/backup and duplicate legacy records are preserved, never silently migrated', () => {
  fs.writeFileSync(filename(), 'corrupt'); fs.writeFileSync(filename() + '.bak', 'corrupt'); const blocked = new AnnexPeerStore(filename());
  expect(blocked.load()).toEqual([]); expect(blocked.readOnly).toBe(true); expect(fs.readFileSync(filename(), 'utf8')).toBe('corrupt');
  fs.writeFileSync(filename(), JSON.stringify([row(), row()])); peers.resetForTests(); const bytes = fs.readFileSync(filename());
  expect(peers.listPeers()).toHaveLength(2); expect(peers.listPeers().map(savedPairingIncarnation)).toEqual([undefined, undefined]); expect(fs.readFileSync(filename())).toEqual(bytes);
});

it('saved artifact identity never revives in-memory request epochs or leaks through real mobile receipt DTOs', async () => {
  peers.addPeer(freshSavedPairing(row()));
  const owner = lifetimes().capture('saved-human').key!, stamp = savedPairingIncarnation(peers.getPeer('saved-human')!)!;
  const service = new MobileCommandService(), input = { version: 1, epoch: service.epoch, commandId: 'inert-command', type: 'agent.spawn', contractVersion: 2, projectId: 'inert', prompt: 'Synthetic' };
  const result = await service.execute('saved-human', input, async () => ({ agentId: 'inert-agent' }), 'mobile', 'same-scalars', owner);
  const lookup = service.lookup('saved-human', service.epoch, input.commandId, 'same-scalars', owner);
  expect(lookup.body.status).toBe('completed');
  for (const value of [result, lookup]) { expect(JSON.stringify(value)).not.toContain(owner); expect(JSON.stringify(value)).not.toContain(stamp); }
  peers.resetForTests(); const sameOwner = lifetimes().capture('saved-human').key;
  expect(sameOwner).toBe(owner);
  const restarted = new MobileCommandService();
  expect(restarted.lookup('saved-human', service.epoch, input.commandId, 'same-scalars', sameOwner).body.error?.code).toBe('epoch_mismatch');
});

it('rejects malformed private metadata without logging or replacing the blocked files', () => {
  const malformed = JSON.stringify([{ ...row(), savedPairingIncarnation: 'PRIVATE_INVALID_VALUE' }]);
  fs.writeFileSync(filename(), malformed); fs.writeFileSync(filename() + '.bak', malformed);
  expect(peers.listPeers()).toEqual([]); expect(annexPeerStore().readOnly).toBe(true);
  expect(fs.readFileSync(filename(), 'utf8')).toBe(malformed); expect(fs.readFileSync(filename() + '.bak', 'utf8')).toBe(malformed);
  expect(inspect(vi.mocked(appLog).mock.calls, { depth: 8 })).not.toContain('PRIVATE_INVALID_VALUE');
});

it('rejects prefix-injected, suffix-injected, uppercase, and non-string incarnations on decode', () => {
  const validHex = 'a'.repeat(32);
  for (const bad of [`evil${validHex}`, `${validHex}evil`, validHex.toUpperCase(), 12345, null]) {
    const raw = { ...row(), savedPairingIncarnation: bad } as unknown as AnnexPeer;
    expect(() => decodeSavedPairing(raw)).toThrow('annex_peer_incarnation_invalid');
  }
});

it('strips forged enumerable savedPairingIncarnation fields in freshSavedPairing and encodeSavedPairings', () => {
  const forged = { ...row(), savedPairingIncarnation: 'f'.repeat(32) } as AnnexPeer & Record<string, unknown>;
  const fresh = freshSavedPairing(forged);
  expect('savedPairingIncarnation' in fresh).toBe(false);
  expect(savedPairingIncarnation(fresh)).toMatch(/^[a-f0-9]{32}$/);
  expect(savedPairingIncarnation(fresh)).not.toBe('f'.repeat(32));

  const encodedUnregistered = JSON.parse(encodeSavedPairings([forged])) as Array<Record<string, unknown>>;
  expect('savedPairingIncarnation' in encodedUnregistered[0]).toBe(false);
});

it('rowsByIdentity skips non-string fingerprints and groups mixed-case identities together', () => {
  const invalid = { ...row(), fingerprint: undefined as unknown as string };
  const upper = { ...row(), fingerprint: 'AA:BB' };
  const lower = { ...row(), fingerprint: 'aa:bb' };
  const grouped = rowsByIdentity([invalid, upper, lower]);
  expect([...grouped.keys()]).toEqual(['aa:bb']);
  expect(grouped.get('aa:bb')).toEqual([upper, lower]);
});
