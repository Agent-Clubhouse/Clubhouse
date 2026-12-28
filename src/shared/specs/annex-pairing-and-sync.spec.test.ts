import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import cases from '../../../specs/fixtures/annex-pairing-and-sync.json';
import { describeHostAvailability } from '../annex-host-availability';
import type { AnnexProblemCode } from '../annex-problems';
import { acceptsSnapshotVersion, negotiateSnapshotVersion, snapshotVersionsFromQuery } from '../annex-snapshot-protocol';

it('binds the named fixtures to the pairing and sync scenarios', () => {
  const { schemaVersion, confirmedPairing, differentCertificate, removedPairing, olderPairing, unreachable, ...sync } = cases;
  expect(schemaVersion).toBe(1);
  function titles(file: string) {
    return Array.from(readFileSync(file, 'utf8').matchAll(/^ {2}Scenario: (.+)$/gm), ([, title]) => title).sort();
  }
  expect([confirmedPairing, differentCertificate, removedPairing, olderPairing, unreachable].map(c => c.scenario).sort())
    .toEqual(titles('specs/annex-pairing-and-trust.feature'));
  expect(Object.values(sync).map(c => c.scenario).sort()).toEqual(titles('specs/annex-sync-and-reconnect.feature'));
});

it.each([
  { ...cases.differentCertificate, problem: 'cert-mismatch' },
  { ...cases.removedPairing, problem: 'removed-there' },
  { ...cases.olderPairing, problem: 'old-pairing' },
] as const)('$scenario calls for renewed trust', ({ problem, expected }) => {
  expect(describeHostAvailability({ state: 'disconnected', problem: { code: problem } }, 'Studio'))
    .toMatchObject({ kind: expected.availability, action: 'settings', actionLabel: 'Pair again' });
});

it(cases.unreachable.scenario, () => {
  const { inputs, expected } = cases.unreachable;
  expect(describeHostAvailability({ state: 'disconnected', problem: { code: inputs.problem as AnnexProblemCode } }, inputs.host))
    .toMatchObject({ kind: expected.availability, action: expected.action });
  expect(describeHostAvailability({ state: 'connected' }, inputs.host)).toMatchObject({ kind: 'connected' });
});

it(cases.snapshotVersions.scenario, () => {
  const { inputs, expected } = cases.snapshotVersions;
  const offer = snapshotVersionsFromQuery(new URLSearchParams());
  expect(offer !== undefined).toBe(inputs.offersVersionRange);
  expect(negotiateSnapshotVersion(offer)).toBe(expected.selectedVersion);
  expect(acceptsSnapshotVersion(expected.selectedVersion, offer)).toBe(true);
});
