import { expect, it, vi } from 'vitest';
import { HumanPairingLifetimes } from './annex-human-pairing';
import { HostAvailabilityService } from './host-availability';
import type { AnnexPeer } from '../../shared/types';

it.each(['same-pin-session', 'session-to-saved', 'saved-to-session'] as const)('carries original %s authority to the actual queued OS setter', async transition => {
  let peer = { fingerprint: 'human', pairedAt: 'same-time', role: 'controller', tlsCertificateFingerprint: 'same-pin' } as AnnexPeer;
  let session = transition !== 'saved-to-session';
  const lifetimes = new HumanPairingLifetimes(() => ({ peer, session }), p => [p.pairedAt, p.role, p.tlsCertificateFingerprint]);
  const pairing = lifetimes.capture('human');
  const set = vi.fn();
  const service = new HostAvailabilityService({ platform: 'win32', power: { start: vi.fn(), stop: vi.fn(), isStarted: vi.fn() },
    login: { read: () => ({ openAtLogin: false, executableWillLaunchAtLogin: false }), set } });
  const change = { version: 1, expectedRevision: service.read().revision, key: 'startAtLogin', value: true };
  const pending = service.change(change, () => { if (!pairing.current()) throw new Error('original pairing retired'); });
  peer = { ...peer }; session = transition !== 'session-to-saved'; lifetimes.observe();
  await expect(pending).rejects.toMatchObject({ code: 'availability_authorization_changed' });
  expect(set).not.toHaveBeenCalled();
});
