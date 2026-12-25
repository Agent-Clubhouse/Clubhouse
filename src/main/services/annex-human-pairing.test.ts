import { createHash } from 'crypto';
import { expect, it, vi } from 'vitest';
vi.mock('electron', () => ({ app: { getPath: () => '/inert/pairing-fixture', isPackaged: false } }));
import { trustOf } from './annex-peers';
import { HumanPairingLifetimes } from './annex-human-pairing';
import { copySavedPairing, freshSavedPairing, savedPairingIncarnation } from './annex-pairing-incarnation';
import { AnnexActions, AnnexActionsError } from './annex-actions';
import type { AnnexPeer } from '../../shared/types';

const peer = (): AnnexPeer => ({ fingerprint: 'paired-person', publicKey: 'public', role: 'controller', alias: 'Person', icon: 'phone', color: 'blue', pairedAt: '2026-11-30T00:00:00Z', lastSeen: '', tlsCertificateFingerprint: 'same-pin' });
function fixture(session = true) {
  let selected: AnnexPeer | undefined = peer(), mode = session;
  const lifetimes = new HumanPairingLifetimes(() => selected ? { peer: selected, session: mode } : undefined, trustOf);
  return { lifetimes, get: () => selected!, replace: (next: AnnexPeer | undefined, nextMode = mode) => { selected = next; mode = nextMode; lifetimes.observe(); } };
}
it('preserves ordinary alias/lastSeen/route edits while retiring same-pin session replacement', () => {
  const f = fixture(), original = f.lifetimes.capture('paired-person');
  Object.assign(f.get(), { alias: 'Renamed', lastSeen: 'later', typedHost: 'friendly.local' }); f.lifetimes.observe();
  expect(original.current()).toBe(true);
  f.replace({ ...f.get() }); expect(original.current()).toBe(false);
});
it.each(['session-to-saved', 'saved-to-session', 'saved-remove-readd', 'same-scalar-new-PIN-pairing'] as const)('retires the effective original pairing on %s even without renderer refresh', change => {
  const f = fixture(change === 'session-to-saved'), original = f.lifetimes.capture('paired-person');
  const same = { ...f.get() };
  if (change === 'session-to-saved') f.replace(same, false);
  if (change === 'saved-to-session') f.replace(same, true);
  if (change === 'saved-remove-readd') { f.replace(undefined, false); f.replace(same, false); }
  if (change === 'same-scalar-new-PIN-pairing') f.lifetimes.renew('paired-person');
  expect(original.current()).toBe(false); expect(f.lifetimes.capture('paired-person').key).not.toBe(original.key);
});
it('preserves saved lifetime when a display edit replaces the record without changing trust', () => {
  const f = fixture(false), original = f.lifetimes.capture('paired-person');
  f.replace({ ...f.get(), alias: 'New alias', lastSeen: 'later' }, false); expect(original.current()).toBe(true);
});
it.each(['same-pin-session', 'session-to-saved', 'saved-to-session'] as const)('refuses original admission and a deferred original commit after %s, then accepts one fresh human intent', async change => {
  const f = fixture(change !== 'saved-to-session'), effect = vi.fn();
  let release!: () => void;
  const service = new AnnexActions({ catalog: vi.fn(), history: vi.fn(() => []), change: vi.fn(async (_change, current) => { await new Promise<void>(resolve => { release = resolve; }); current(); effect(); return { runId: 'inert-run' }; }) });
  const original = f.lifetimes.capture('paired-person'), owner = `host-generation:1:${original.key}`;
  const current = () => { if (!original.current()) throw new AnnexActionsError('action_authorization_revoked'); };
  const intent = { ...service.admission(owner, current), change: { type: 'run' as const, id: 'inert-action', expected: 'a'.repeat(64) } };
  const unused = { ...service.admission(owner, current), change: intent.change };
  const deferred = service.submit(owner, intent, current); await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  f.replace({ ...f.get() }, change === 'session-to-saved' ? false : true);
  release(); expect(await deferred).toMatchObject({ state: 'rejected', error: 'action_authorization_revoked' }); expect(effect).not.toHaveBeenCalled();
  const freshPair = f.lifetimes.capture('paired-person'), freshOwner = `host-generation:1:${freshPair.key}`, freshCurrent = () => { if (!freshPair.current()) throw new AnnexActionsError('action_authorization_revoked'); };
  await expect(service.submit(freshOwner, unused, freshCurrent)).rejects.toThrow('action_admission_invalid');
  const fresh = { ...service.admission(freshOwner, freshCurrent), change: intent.change }, accepted = service.submit(freshOwner, fresh, freshCurrent);
  await Promise.resolve(); release(); expect(await accepted).toMatchObject({ state: 'completed' });
  await service.submit(freshOwner, fresh, freshCurrent); expect(effect).toHaveBeenCalledTimes(1);
});

it('derives a deterministic v1 saved owner key across instances while keeping session keys process-local', () => {
  const saved = freshSavedPairing({ ...peer(), kind: 'phone' });
  const incarnation = savedPairingIncarnation(saved)!;
  expect(incarnation).toMatch(/^[a-f0-9]{32}$/);

  let selected: AnnexPeer = saved;
  const first = new HumanPairingLifetimes(() => ({ peer: selected, session: false }), trustOf);
  const reloaded = new HumanPairingLifetimes(() => ({ peer: selected, session: false }), trustOf);
  const expectedKey = createHash('sha256')
    .update('saved-pairing-v1\0')
    .update(JSON.stringify(['saved', trustOf(saved), saved.kind, incarnation]))
    .digest('hex');

  const captured = first.capture('paired-person');
  expect(captured.key).toBe(expectedKey);
  expect(reloaded.capture('paired-person').key).toBe(expectedKey);

  // Display edit preserving the saved incarnation keeps the lifetime current.
  selected = copySavedPairing(saved, { ...saved, alias: 'Display Edit' });
  first.observe();
  expect(captured.current()).toBe(true);

  // Changing peer kind retires the saved lifetime and changes the derived owner key.
  selected = copySavedPairing(saved, { ...saved, kind: 'desktop' });
  first.observe();
  expect(captured.current()).toBe(false);
  expect(first.capture('paired-person').key).not.toBe(expectedKey);

  // A session pairing never derives the deterministic saved hash, even on a peer carrying an incarnation.
  const sessionA = new HumanPairingLifetimes(() => ({ peer: saved, session: true }), trustOf).capture('paired-person').key;
  const sessionB = new HumanPairingLifetimes(() => ({ peer: saved, session: true }), trustOf).capture('paired-person').key;
  expect(sessionA).toBeDefined();
  expect(sessionA).not.toBe(expectedKey);
  expect(sessionA).not.toBe(sessionB);
  expect(sessionA).not.toMatch(/^[a-f0-9]{64}$/);
});

it('fails closed when the peer reader throws during capture or observation', () => {
  let failRead = true;
  const target = peer();
  const lifetimes = new HumanPairingLifetimes(() => {
    if (failRead) throw new Error('store unreadable');
    return { peer: target, session: false };
  }, trustOf);

  const failed = lifetimes.capture('paired-person');
  expect(failed.key).toBeUndefined();
  expect(failed.current()).toBe(false);

  failRead = false;
  const valid = lifetimes.capture('paired-person');
  expect(valid.key).toBeDefined();
  expect(valid.current()).toBe(true);

  failRead = true;
  lifetimes.observe();
  failRead = false;
  expect(valid.current()).toBe(false);
});
