import { expect, it, vi } from 'vitest';
vi.mock('electron', () => ({ app: { getPath: () => '/inert/helper-pairing-fixture', isPackaged: false } }));
import { trustOf } from './annex-peers';
import { HumanPairingLifetimes } from './annex-human-pairing';
import { AnnexHelperSettings, HelperSettingsError } from './annex-helper-settings';
import type { AnnexPeer } from '../../shared/types';

it.each(['same-pin-session', 'session-to-saved', 'saved-to-session'] as const)('retires helper admission and queued commit on %s without renderer refresh', async transition => {
  let peer: AnnexPeer = { fingerprint: 'person', publicKey: 'public', role: 'controller', alias: 'Person', icon: 'phone', color: 'blue', pairedAt: '2026-11-30T00:00:00Z', lastSeen: '', tlsCertificateFingerprint: 'same-pin' };
  let session = transition !== 'saved-to-session';
  const lifetimes = new HumanPairingLifetimes(() => ({ peer, session }), trustOf);
  const capture = () => {
    const pairing = lifetimes.capture(peer.fingerprint);
    return { owner: `host-generation:1:${pairing.key}`, current: () => { if (!pairing.current()) throw new HelperSettingsError('helper_settings_authorization_revoked'); } };
  };
  const effect = vi.fn(); let release!: () => void;
  const service = new AnnexHelperSettings({ read: vi.fn(), change: async (_change, current) => {
    await new Promise<void>(resolve => { release = resolve; }); current(); effect();
  } });
  const original = capture(), change = { key: 'templateChoice' as const, value: true, expected: false };
  const used = { ...service.admission(original.owner, original.current), change };
  const unused = { ...service.admission(original.owner, original.current), change };
  // Display edits preserve the reviewed authority; effective pairing changes do not.
  peer.alias = 'New display name'; peer.lastSeen = 'later'; lifetimes.observe(); original.current();
  const pending = service.submit(original.owner, used, original.current);
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  peer = { ...peer }; session = transition !== 'session-to-saved'; lifetimes.observe(); release();
  expect(await pending).toMatchObject({ state: 'rejected', error: 'helper_settings_authorization_revoked' });
  expect(effect).not.toHaveBeenCalled();
  const fresh = capture();
  expect(() => service.status(fresh.owner, used.operation, fresh.current)).toThrow('helper_settings_outcome_unknown');
  await expect(service.submit(fresh.owner, unused, fresh.current)).rejects.toThrow('helper_settings_admission_invalid');
  const intent = { ...service.admission(fresh.owner, fresh.current), change };
  const accepted = service.submit(fresh.owner, intent, fresh.current); await Promise.resolve(); release();
  expect(await accepted).toMatchObject({ state: 'completed' });
  expect(service.status(fresh.owner, intent.operation, fresh.current)).toMatchObject({ state: 'completed' });
  await service.submit(fresh.owner, intent, fresh.current); expect(effect).toHaveBeenCalledTimes(1);
});
