import { expect, it, vi } from 'vitest';
import type { PairingRecoveryCode } from '../../shared/annex-pairing-recovery';
import { recoverPairing, removeOwnPairing, type PairingRecoveryDependencies,
  type SelfPairingRemovalDependencies, type SelfPairingWitness, SelfPairingReviews } from './annex-pairing-recovery';

it('one read admits one attempt only against the original effective pairing', () => {
  const reviews = new SelfPairingReviews(() => 0), current = () => {};
  const token = reviews.issue('original', current);
  expect(reviews.consume(token, 'replacement-with-equal-pin', current)).toBe(false);
  expect(reviews.consume(token, 'original', current)).toBe(true);
  expect(reviews.consume(token, 'original', current)).toBe(false);
  expect(reviews.consume(reviews.issue('original', current), 'original', current)).toBe(true);
});
it('bounded reviews expire without evicting live original intent', () => {
  let time = 0; const reviews = new SelfPairingReviews(() => time), current = () => {};
  const token = reviews.issue('original', current);
  for (let index = 1; index < 128; index++) reviews.issue('original', current);
  expect(() => reviews.issue('another', current)).toThrow('pairing_review_busy');
  time = 60_000;
  expect(reviews.consume(token, 'original', current)).toBe(false);
  expect(reviews.consume(reviews.issue('new', current), 'new', current)).toBe(true);
});

function removal(mode: 'session' | 'persistent' = 'persistent', member = false) {
  let active = true;
  const current = vi.fn(() => { if (!active) throw new Error('retired'); });
  const original: SelfPairingWitness = mode === 'session' ? { mode, current } : { mode, member, current };
  const effects: string[] = [];
  const deps: SelfPairingRemovalDependencies = {
    capture: vi.fn(() => original), current,
    assertWritable: vi.fn(() => { effects.push('writable'); }),
    noteMemberRemoval: vi.fn(() => { effects.push('member-removal'); }),
    removeSaved: vi.fn(() => { effects.push('saved-removal'); active = false; return 'removed'; }),
    removeSession: vi.fn(() => { effects.push('session-removal'); active = false; }),
    finish: vi.fn(() => { effects.push('finish'); }),
  };
  return { deps, original, effects, retire: () => { active = false; } };
}

it('refuses a blocked #4017 store before member tombstones, peer changes or disconnect', () => {
  const { deps, effects } = removal('persistent', true);
  vi.mocked(deps.assertWritable).mockImplementation(() => { throw new Error('unreadable pairing files'); });
  expect(removeOwnPairing(deps)).toEqual({ outcome: 'refused', reason: 'unavailable' });
  expect(effects).toEqual([]);
});
it('uses the still-present original member before removal and does not reauthorize a removed peer for cleanup', () => {
  const { deps, original, effects } = removal('persistent', true);
  expect(removeOwnPairing(deps)).toEqual({ outcome: 'revoked', pairingMode: 'persistent' });
  expect(effects).toEqual(['writable', 'member-removal', 'saved-removal', 'finish']);
  expect(deps.noteMemberRemoval).toHaveBeenCalledWith(original);
  expect(deps.removeSaved).toHaveBeenCalledWith(original);
  expect(deps.finish).toHaveBeenCalledWith(original);
  expect(() => original.current()).toThrow('retired');
});
it('a session shadow removes only its effective session, preserving saved pairing and network membership', () => {
  const { deps, original, effects } = removal('session');
  expect(removeOwnPairing(deps)).toEqual({ outcome: 'revoked', pairingMode: 'session' });
  expect(effects).toEqual(['session-removal', 'finish']);
  expect(deps.assertWritable).not.toHaveBeenCalled();
  expect(deps.removeSaved).not.toHaveBeenCalled();
  expect(deps.noteMemberRemoval).not.toHaveBeenCalled();
  expect(deps.finish).toHaveBeenCalledWith(original);
});
it('retirement between preflight and the first effect refuses without removing a replacement pairing', () => {
  const { deps, retire } = removal();
  vi.mocked(deps.assertWritable).mockImplementation(retire);
  expect(removeOwnPairing(deps)).toEqual({ outcome: 'refused', reason: 'retired' });
  expect(deps.removeSaved).not.toHaveBeenCalled();
  expect(deps.finish).not.toHaveBeenCalled();
});
it.each(['throws', 'retired', 'not-removed'] as const)('does not report refusal or success after member partial effect: %s', mode => {
  const { deps, retire } = removal('persistent', true);
  if (mode === 'throws') vi.mocked(deps.noteMemberRemoval).mockImplementation(() => { throw new Error('after network journal'); });
  if (mode === 'retired') vi.mocked(deps.noteMemberRemoval).mockImplementation(retire);
  if (mode === 'not-removed') vi.mocked(deps.removeSaved).mockReturnValue('not-removed');
  expect(removeOwnPairing(deps)).toEqual({ outcome: 'unconfirmed', pairingMode: 'persistent' });
  expect(deps.finish).not.toHaveBeenCalled();
});
it('only an adapter-proven unchanged save can produce a definitive pre-commit refusal', () => {
  const { deps } = removal();
  vi.mocked(deps.removeSaved).mockReturnValue('not-removed');
  expect(removeOwnPairing(deps)).toEqual({ outcome: 'refused', reason: 'not-removed' });
  expect(deps.finish).not.toHaveBeenCalled();
});
it('an unexpected save exception may follow atomic rename: preserve uncertainty without a replay', () => {
  const { deps } = removal();
  vi.mocked(deps.removeSaved).mockImplementation(() => { throw new Error('directory sync failed'); });
  expect(removeOwnPairing(deps)).toEqual({ outcome: 'unconfirmed', pairingMode: 'persistent' });
  expect(deps.removeSaved).toHaveBeenCalledTimes(1);
  expect(deps.finish).not.toHaveBeenCalled();
});
it('a proven renamed but undurable removal still cleans up its original sockets without claiming success', () => {
  const { deps, original } = removal();
  vi.mocked(deps.removeSaved).mockReturnValue('removed-unconfirmed');
  expect(removeOwnPairing(deps)).toEqual({ outcome: 'unconfirmed', pairingMode: 'persistent' });
  expect(deps.finish).toHaveBeenCalledWith(original);
  expect(deps.removeSaved).toHaveBeenCalledTimes(1);
});
it('cleanup failure after a removed session is unconfirmed and never falls through to saved removal', () => {
  const { deps } = removal('session');
  vi.mocked(deps.finish).mockImplementation(() => { throw new Error('closed transport'); });
  expect(removeOwnPairing(deps)).toEqual({ outcome: 'unconfirmed', pairingMode: 'session' });
  expect(deps.removeSession).toHaveBeenCalledTimes(1);
  expect(deps.removeSaved).not.toHaveBeenCalled();
});

function recovery() {
  let active = true;
  // Deliberately inert: no real URL, PIN, listener, credentials or helper is loaded.
  const code: PairingRecoveryCode = { version: 1, pairingUrl: 'inert-fixture-code', pairingHosts: ['fixture.invalid'], port: 7443, expiresAt: 600_000 };
  const deps: PairingRecoveryDependencies = {
    current: vi.fn(() => { if (!active) throw new Error('retired'); }),
    prepare: vi.fn(async () => ({ available: true, paused: false })),
    assertWritable: vi.fn(), issueCode: vi.fn(() => code),
  };
  return { deps, code, retire: () => { active = false; } };
}
it('discloses a new code only to the original current request after observation and store preflight', async () => {
  const { deps, code } = recovery();
  expect(await recoverPairing('show-code', deps)).toEqual({ outcome: 'ready', code });
  expect(deps.issueCode).toHaveBeenCalledExactlyOnceWith('show-code');
});
it.each(['unavailable', 'blocked', 'paused'] as const)('does not issue or unlock pairing when %s', async mode => {
  const { deps } = recovery();
  if (mode === 'unavailable') vi.mocked(deps.prepare).mockResolvedValue({ available: false, paused: false });
  if (mode === 'paused') vi.mocked(deps.prepare).mockResolvedValue({ available: true, paused: true });
  if (mode === 'blocked') vi.mocked(deps.assertWritable).mockImplementation(() => { throw new Error('store blocked'); });
  expect(await recoverPairing('show-code', deps)).toEqual({ outcome: 'refused', reason: mode === 'paused' ? 'paused' : 'unavailable' });
  expect(deps.issueCode).not.toHaveBeenCalled();
});
it('preserves the explicit Allow pairing human action rather than inferring it from a read', async () => {
  const { deps } = recovery();
  vi.mocked(deps.prepare).mockResolvedValue({ available: true, paused: true });
  expect((await recoverPairing('allow-pairing', deps)).outcome).toBe('ready');
  expect(deps.issueCode).toHaveBeenCalledExactlyOnceWith('allow-pairing');
});
it('a deferred readiness result cannot reveal a code after the original request or pairing retires', async () => {
  const { deps, retire } = recovery();
  let finish!: (ready: { available: boolean; paused: boolean }) => void;
  vi.mocked(deps.prepare).mockReturnValue(new Promise(resolve => { finish = resolve; }));
  const pending = recoverPairing('show-code', deps);
  retire(); finish({ available: true, paused: false });
  expect(await pending).toEqual({ outcome: 'refused', reason: 'retired' });
  expect(deps.issueCode).not.toHaveBeenCalled();
});
it('a listener observation failure does not start a listener or mint a code', async () => {
  const { deps } = recovery();
  vi.mocked(deps.prepare).mockRejectedValue(new Error('unavailable listener'));
  expect(await recoverPairing('show-code', deps)).toEqual({ outcome: 'refused', reason: 'unavailable' });
  expect(deps.issueCode).not.toHaveBeenCalled();
});
it.each(['retires', 'throws'] as const)('does not disclose a code or automatically repeat issuance if the issuer %s', async mode => {
  const { deps, code, retire } = recovery();
  vi.mocked(deps.issueCode).mockImplementation(() => { if (mode === 'throws') throw new Error('after PIN rotation'); retire(); return code; });
  expect(await recoverPairing('show-code', deps)).toEqual({ outcome: 'unconfirmed' });
  expect(deps.issueCode).toHaveBeenCalledTimes(1);
});
