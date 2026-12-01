import { describe, expect, it } from 'vitest';
import { acceptsSnapshotVersion, negotiateSnapshotVersion, parseSnapshotVersions, SNAPSHOT_VERSIONS, snapshotVersionProblem } from './annex-snapshot-protocol';
import { ANNEX_PROTOCOL_VERSION } from './types';

describe('snapshot wire negotiation', () => {
  it('advertises only implemented shapes without bumping the current protocol', () => {
    expect(ANNEX_PROTOCOL_VERSION).toBe(2);
    expect(SNAPSHOT_VERSIONS).toEqual({ min: 2, max: 2 });
  });
  it('selects the common shape for adjacent builds in both directions', () => {
    const old = { min: 2, max: 2 }, next = { min: 2, max: 3 };
    expect(negotiateSnapshotVersion(next, old)).toBe(2);
    expect(negotiateSnapshotVersion(old, next)).toBe(2);
    expect(negotiateSnapshotVersion(next, next)).toBe(3);
    expect(acceptsSnapshotVersion(2, next)).toBe(true);
    expect(acceptsSnapshotVersion(3, next)).toBe(false);
  });
  it('treats absent legacy offers as shape 2, not an arbitrary current version', () => {
    expect(negotiateSnapshotVersion(undefined)).toBe(2);
    expect(negotiateSnapshotVersion(undefined, { min: 3, max: 4 })).toBeNull();
    expect(acceptsSnapshotVersion(2)).toBe(true);
    expect(acceptsSnapshotVersion(1)).toBe(false);
    expect(acceptsSnapshotVersion(3)).toBe(false);
  });
  it.each([null, [], {}, { min: 0, max: 2 }, { min: 3, max: 2 }, { min: '2', max: 2 }, { min: 2.5, max: 3 }, { min: 2, max: Infinity }, { min: 2, max: Number.MAX_SAFE_INTEGER + 1 }])('rejects malformed offers %j', (offer) => {
    expect(parseSnapshotVersions(offer)).toBeNull();
    expect(negotiateSnapshotVersion(offer)).toBeNull();
    expect(acceptsSnapshotVersion(2, offer)).toBe(false);
  });
  it('diagnoses the side behind only for ordered disjoint ranges', () => {
    expect(snapshotVersionProblem({ min: 3, max: 4 })).toBe('incompatible-local');
    expect(snapshotVersionProblem({ min: 1, max: 1 })).toBe('incompatible-remote');
    expect(snapshotVersionProblem({ min: 2, max: 3 })).toBe('incompatible');
    expect(snapshotVersionProblem(null)).toBe('incompatible');
  });
});
