import { describe, expect, it } from 'vitest';
import { acceptsSnapshotVersion, negotiateSnapshotVersion, parseSnapshotVersions, readSnapshotErrorFrameCode, snapshotErrorFramePayload, SNAPSHOT_VERSIONS, snapshotVersionProblem, snapshotVersionsFromQuery } from './annex-snapshot-protocol';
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
  it.each(['snapshotMin=2', 'snapshotMax=2', 'snapshotMin=2&snapshotMin=3&snapshotMax=2', 'snapshotMin=0x2&snapshotMax=2', 'snapshotMin=2e0&snapshotMax=2', 'snapshotMin=02&snapshotMax=2', 'snapshotMin=2&snapshotMax=9007199254740992', 'snapshotMin=2&snapshotMax=', 'snapshotMin=+2&snapshotMax=2'])('refuses ambiguous or noncanonical URL offer %s', (query) => {
    expect(snapshotVersionsFromQuery(new URLSearchParams(query))).toBeNull();
  });
  it('distinguishes absent URL offers from valid and invalid offers', () => {
    expect(snapshotVersionsFromQuery(new URLSearchParams('client=desktop'))).toBeUndefined();
    expect(snapshotVersionsFromQuery(new URLSearchParams('snapshotMin=2&snapshotMax=3'))).toEqual({ min: 2, max: 3 });
  });
  it('diagnoses the side behind only for ordered disjoint ranges', () => {
    expect(snapshotVersionProblem({ min: 3, max: 4 })).toBe('incompatible-local');
    expect(snapshotVersionProblem({ min: 1, max: 1 })).toBe('incompatible-remote');
    expect(snapshotVersionProblem({ min: 2, max: 3 })).toBe('incompatible');
    expect(snapshotVersionProblem(null)).toBe('incompatible');
  });
});

describe('snapshot error frame code', () => {
  it('encodes the shipped wire shape exactly, so older peers read it unchanged', () => {
    expect(JSON.stringify({ type: 'error', payload: snapshotErrorFramePayload('snapshot_failed') }))
      .toBe('{"type":"error","payload":{"message":"snapshot_failed"}}');
    expect(readSnapshotErrorFrameCode(snapshotErrorFramePayload('snapshot_failed'))).toBe('snapshot_failed');
  });
  it('decodes only the known code, from the payload itself', () => {
    expect(readSnapshotErrorFrameCode({ message: 'snapshot_failed', op: 'anything' })).toBe('snapshot_failed');
    for (const payload of [
      undefined, null, 'snapshot_failed', ['snapshot_failed'], {}, { message: undefined }, { message: 'project_not_found' },
      { message: 'snapshot_failed_later' }, { message: 'Snapshot_Failed' }, { code: 'snapshot_failed' },
      Object.create({ message: 'snapshot_failed' }),
    ]) {
      expect(readSnapshotErrorFrameCode(payload), JSON.stringify(payload)).toBeUndefined();
    }
  });
});
