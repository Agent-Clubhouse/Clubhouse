import { expect, it } from 'vitest';
import { parsePairingRecoveryRequest } from './annex-pairing-recovery';

it.each(['show-code', 'allow-pairing'] as const)('preserves the explicit human %s choice', action => {
  expect(parsePairingRecoveryRequest({ version: 1, action })).toEqual({ version: 1, action });
});
it.each([
  null, [], { version: 1 }, { version: 2, action: 'show-code' }, { version: 1, action: ['show-code'] },
  { version: 1, action: 'show-code', fingerprint: 'caller-selected-target' },
  { version: 1, action: 'show-code', pin: 'caller-chosen-secret' },
])('refuses unknown authority/secret inputs or an implicit allow-pairing choice', raw => {
  expect(parsePairingRecoveryRequest(raw)).toBeNull();
});
