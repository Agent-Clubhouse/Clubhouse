/** Real membership admission and atomic peer files; cryptography/channel and membership-state storage are inert leaves. */
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';
const fixture = vi.hoisted(() => ({ root: '', state: {} as Record<string, unknown> }));
vi.mock('electron', () => ({ app: { getPath: () => fixture.root } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./settings-store', async original => ({ ...await original<typeof import('./settings-store')>(),
  createSettingsStore: (_name: string, defaults: object) => ({ get: () => Object.keys(fixture.state).length ? fixture.state : defaults,
    save: (value: Record<string, unknown>) => { fixture.state = structuredClone(value); } }),
}));
vi.mock('./annex-settings', () => ({ networkEnabled: () => true, getSettings: () => ({ enableClient: false }) }));
vi.mock('./annex-identity', () => ({ getIdentity: () => ({ fingerprint: 'self' }), computeFingerprint: (key: string) => key.replace('key:', '') }));
vi.mock('./annex-tls', () => ({ certificateFingerprint: (pem: string) => pem.replace('PEM:', ''), sameCertificateFingerprint: (a: string, b: string) => a === b,
  certificateNamesIdentity: () => true }));
vi.mock('./annex-network-channel', () => ({ localMember: () => null, broadcast: vi.fn() }));
import * as peers from './annex-peers';
import * as membership from './annex-network-membership';
import * as channel from './annex-network-channel';
import { HumanPairingLifetimes } from './annex-human-pairing';
import { freshSavedPairing, savedPairingIncarnation } from './annex-pairing-incarnation';
import { appLog } from './log-service';
const member = () => ({ fingerprint: 'introduced', publicKey: 'key:introduced', certFingerprint: 'target-pin', certPem: 'PEM:target-pin',
  name: 'Introduced phone', icon: 'phone', color: 'blue', kind: 'phone' as const, hosts: ['fixture.invalid'], port: 7443,
  pairingId: 'same-pairing', joinedAt: '2026-01-01T00:00:00.000Z' });
const file = () => path.join(fixture.root, 'annex-peers.json');
const tracker = () => new HumanPairingLifetimes(fp => { const peer = peers.getPeer(fp); return peer ? { peer, session: false } : undefined; }, peers.trustOf);
beforeEach(() => {
  fixture.root = fs.mkdtempSync(path.join(os.tmpdir(), 'membership-owner-')); fixture.state = {}; peers.resetForTests();
  peers.addPeer(freshSavedPairing({ fingerprint: 'introducer', publicKey: 'key:introducer', alias: 'Introducer', role: 'member', kind: 'phone',
    icon: 'phone', color: 'blue', pairedAt: '2026-01-01', lastSeen: '', tlsCertificateFingerprint: 'introducer-pin' }));
});
afterEach(() => { vi.restoreAllMocks(); syncBuiltinESMExports(); peers.resetForTests(); removeTestTempDirSync(fixture.root); });
it('a real membership-admitted saved owner is stable from first capture through atomic-store reopen', () => {
  expect(membership.vouchFromPhone('introducer', [member()]).added).toEqual(['introduced']);
  const captured = tracker().capture('introduced'), stamp = savedPairingIncarnation(peers.getPeer('introduced')!);
  const bytes = fs.readFileSync(file()); peers.resetForTests();
  expect(tracker().capture('introduced').key).toBe(captured.key);
  expect(stamp).toMatch(/^[a-f0-9]{32}$/);
  expect(savedPairingIncarnation(peers.getPeer('introduced')!)).toBe(stamp); expect(fs.readFileSync(file())).toEqual(bytes);
  const publicResult = JSON.stringify([membership.currentView(), vi.mocked(channel.broadcast).mock.calls, vi.mocked(appLog).mock.calls]);
  expect(publicResult).not.toContain(stamp!); expect(publicResult).not.toContain(captured.key!);
});
it('existing copied observations keep the minted owner, but explicit equal-scalar PIN replacement retires it', () => {
  membership.vouchFromPhone('introducer', [member()]);
  const live = tracker(), original = live.capture('introduced'), stamp = savedPairingIncarnation(peers.getPeer('introduced')!);
  const copy = { ...peers.getPeer('introduced')!, alias: 'Renamed' };
  peers.addPeer(copy); peers.recordLastSeen('introduced', new Date('2026-02-01'));
  expect(live.capture('introduced').key).toBe(original.key); expect(original.current()).toBe(true);
  expect(savedPairingIncarnation(peers.getPeer('introduced')!)).toBe(stamp);
  peers.addPeer(freshSavedPairing(peers.getPeer('introduced')!));
  expect(original.current()).toBe(false); const replacement = live.capture('introduced'); expect(replacement.key).not.toBe(original.key);
  peers.resetForTests(); expect(tracker().capture('introduced').key).toBe(replacement.key);
  const session = new HumanPairingLifetimes(() => ({ peer: copy, session: true }), peers.trustOf).capture('introduced');
  expect(session.key).not.toBe(replacement.key);
  expect(new HumanPairingLifetimes(() => undefined, peers.trustOf).capture('introduced').key).toBeUndefined();
});
it('failed pre-rename membership admission exposes no new peer or owner and preserves original main bytes', () => {
  const before = fs.readFileSync(file()), rename = fs.renameSync;
  vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => { if (String(to) === file()) throw new Error('inert rename failure'); rename(from, to); });
  syncBuiltinESMExports();
  expect(() => membership.vouchFromPhone('introducer', [member()])).toThrow('inert rename failure');
  expect(peers.getPeer('introduced')).toBeUndefined(); expect(tracker().capture('introduced').key).toBeUndefined();
  expect(fs.readFileSync(file())).toEqual(before);
});
