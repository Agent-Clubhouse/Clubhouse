import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createHash, randomUUID } from 'node:crypto';
import { ManagedPayloadStaging } from './managed-payload-staging';
import { HostOperationError } from './annex-host-operations';
import { MANAGED_PAYLOAD_LIMITS, MANAGED_SKILL_LIMITS } from '../../shared/remote-managed-payloads';
import { MAX_SKILL_FILE_BYTES, MAX_SKILL_BUNDLE_BYTES, MAX_SKILL_FILES } from './asset-catalog/validation';
const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
let stages: ManagedPayloadStaging, now: number, authority: boolean, source: boolean;
const current = () => { if (!authority) throw new HostOperationError('managed_skills_authorization_revoked'); };
const witness = () => { if (!source) throw new HostOperationError('managed_skills_stale'); };
const owner = 'original-human', subject = 'original-target';
beforeEach(() => { now = 0; authority = true; source = true; stages = new ManagedPayloadStaging({ clock: () => now, limits: { payloadBytes: 32, reservedBytes: 128, chunkBytes: 8, sessions: 4, perOwner: 2, records: 8, ttlMs: 100 } }); });
afterEach(() => stages.close());
const begin = (bytes = Buffer.from('literal draft'), who = owner, target = subject) => stages.begin(who, target, bytes.length, hash(bytes), witness, current);
function seal(bytes = Buffer.from('literal draft'), who = owner, target = subject) {
  const r = begin(bytes, who, target);
  for (let offset = 0; offset < bytes.length; offset += 8) stages.append(who, target, r.session, offset, bytes.subarray(offset, offset + 8).toString('base64'), current);
  return stages.seal(who, target, r.session, current);
}
it('retains the full native decoded limits and a sufficient worst-case escaped envelope', () => {
  expect(MANAGED_SKILL_LIMITS).toEqual({ files: MAX_SKILL_FILES, fileBytes: MAX_SKILL_FILE_BYTES, bundleBytes: MAX_SKILL_BUNDLE_BYTES });
  expect(MANAGED_PAYLOAD_LIMITS.payloadBytes).toBeGreaterThan(6 * MAX_SKILL_BUNDLE_BYTES + MAX_SKILL_FILES * (6 * 200 + 128) + 6 * (200 + 2000 + 64));
  expect(MANAGED_PAYLOAD_LIMITS.reservedBytes).toBeGreaterThanOrEqual(4 * MANAGED_PAYLOAD_LIMITS.payloadBytes);
});
it('admits exactly the payload cap without allocating its claimed whole body, and rejects one byte over', () => {
  const r = begin(Buffer.alloc(32)); expect(r.offset).toBe(0); expect(stages.usage()).toEqual({ reservedBytes: 64, sessions: 1 });
  expect(() => begin(Buffer.alloc(33), 'other')).toThrow('managed_skills_invalid_stage'); expect(stages.usage().reservedBytes).toBe(64);
});
it('enforces aggregate byte reservations before accepting a different owner', () => {
  begin(Buffer.alloc(32)); begin(Buffer.alloc(32), 'other');
  expect(() => begin(Buffer.from('x'), 'third')).toThrow('managed_skills_staging_busy'); expect(stages.usage()).toEqual({ reservedBytes: 128, sessions: 2 });
});
it('reserves full native source capacity before preparing an upload, then shrinks to the declared body', async () => {
  let resolve: ((value: () => void) => void) | undefined;
  const prepare = vi.fn(() => new Promise<() => void>(r => { resolve = r; }));
  const pending = stages.beginFrom(owner, subject, 1, hash(Buffer.from('x')), prepare, current);
  expect(stages.usage()).toEqual({ reservedBytes: 64, sessions: 1 });
  begin(Buffer.alloc(32), 'other'); const refused = vi.fn(async () => witness);
  await expect(stages.beginFrom('third', subject, 0, hash(Buffer.alloc(0)), refused, current)).rejects.toThrow('staging_busy'); expect(refused).not.toHaveBeenCalled();
  resolve!(witness); const receipt = await pending; expect(receipt).toMatchObject({ bytes: 1, state: 'receiving' }); expect(stages.usage().reservedBytes).toBe(66);
});
it('keeps an expired upload source reservation charged until preparation returns, then releases it', async () => {
  let resolve: ((value: () => void) => void) | undefined;
  const pending = stages.beginFrom(owner, subject, 1, hash(Buffer.from('x')), () => new Promise<() => void>(r => { resolve = r; }), current);
  now = 101; stages.sweep(); expect(stages.usage().reservedBytes).toBe(64);
  resolve!(witness); await expect(pending).rejects.toThrow('stage_expired'); expect(stages.usage().reservedBytes).toBe(0);
});
it('enforces session and per-owner counts even when payloads are empty', () => {
  begin(Buffer.alloc(0)); begin(Buffer.alloc(0)); expect(() => begin(Buffer.alloc(0))).toThrow('staging_busy');
  begin(Buffer.alloc(0), 'other'); begin(Buffer.alloc(0), 'third'); expect(() => begin(Buffer.alloc(0), 'fourth')).toThrow('staging_busy');
});
it.each([NaN, Infinity, -1, 0.5, Number.MAX_SAFE_INTEGER])('rejects untrusted total %s before reserving', bytes => {
  expect(() => stages.begin(owner, subject, bytes, 'a'.repeat(64), witness, current)).toThrow('invalid_stage'); expect(stages.usage().reservedBytes).toBe(0);
});
it('checks authority before a reservation or source read and cleans a retired admission immediately', () => {
  authority = false; const read = vi.fn(); expect(() => stages.begin(owner, subject, 1, 'a'.repeat(64), read, current)).toThrow('authorization_revoked'); expect(read).not.toHaveBeenCalled();
  authority = true; let checks = 0; const changing = () => { if (++checks === 2) throw new HostOperationError('managed_skills_stale'); };
  expect(() => stages.begin(owner, subject, 1, 'a'.repeat(64), changing, current)).toThrow('stale'); expect(stages.usage().reservedBytes).toBe(0);
});
it('accepts only canonical bounded chunks at the exact original offset and refuses replacement after seal', () => {
  const bytes = Buffer.from('🙂\r\n\0literal'), r = begin(bytes);
  for (const [offset, data] of [[1, 'YQ=='], [0, 'YQ'], [0, Buffer.alloc(9).toString('base64')], [0, '']] as const) expect(() => stages.append(owner, subject, r.session, offset, data, current)).toThrow('invalid_chunk');
  expect(stages.status(owner, subject, r.session, current).offset).toBe(0);
  for (let offset = 0; offset < bytes.length; offset += 8) stages.append(owner, subject, r.session, offset, bytes.subarray(offset, offset + 8).toString('base64'), current);
  expect(stages.seal(owner, subject, r.session, current)).toMatchObject({ state: 'sealed', digest: hash(bytes), offset: bytes.length });
  expect(() => stages.append(owner, subject, r.session, bytes.length, 'YQ==', current)).toThrow('invalid_chunk');
});
it('refuses an incomplete or digest-mismatched stage without catalog work, retaining only a bounded aborted status', () => {
  const r = begin(Buffer.from('expected')); expect(() => stages.seal(owner, subject, r.session, current)).toThrow('invalid_stage');
  stages.append(owner, subject, r.session, 0, Buffer.from('mismatch').toString('base64'), current);
  expect(() => stages.seal(owner, subject, r.session, current)).toThrow('invalid_digest');
  expect(stages.status(owner, subject, r.session, current)).toMatchObject({ state: 'aborted', reason: 'digest_mismatch' }); expect(stages.usage().reservedBytes).toBe(0);
});
it('binds every stage method to its original owner and target', () => {
  const r = seal();
  for (const [who, target] of [['other', subject], [owner, 'other']]) {
    expect(() => stages.status(who, target, r.session, current)).toThrow('stage_unavailable');
    expect(() => stages.review(who, target, r.session, r.digest, current)).toThrow('stage_unavailable');
    expect(() => stages.discard(who, target, r.session, current)).toThrow('stage_unavailable');
  }
});
it('keeps the sealed bytes immutable across review, consumes one admission, and exposes only status after cleanup', () => {
  const r = seal(), review = stages.review(owner, subject, r.session, r.digest, current), original = Buffer.from(review.bytes);
  review.bytes.fill(0); expect(() => stages.review(owner, subject, r.session, r.digest, current)).toThrow('stage_not_sealed');
  const operation = randomUUID(); stages.bindOperation(owner, subject, r.session, review.hold, operation, current);
  const apply = stages.claim(owner, subject, r.session, review.hold, r.digest, current); expect(apply.bytes).toEqual(original);
  expect(() => stages.claim(owner, subject, r.session, review.hold, r.digest, current)).toThrow('stage_already_used');
  source = false; expect(() => apply.assertCurrent()).not.toThrow(); authority = false; expect(() => apply.assertCurrent()).toThrow('authorization_revoked');
  stages.finish(owner, subject, r.session, review.hold); authority = true;
  expect(stages.status(owner, subject, r.session, current)).toMatchObject({ state: 'consumed', operation }); expect(stages.usage().reservedBytes).toBe(0);
  expect(JSON.stringify(stages.status(owner, subject, r.session, current))).not.toContain(original.toString());
});
it('fences the original source until claim, then uses the independent native apply fence while that source evolves', () => {
  const r = seal(); source = false; expect(() => stages.review(owner, subject, r.session, r.digest, current)).toThrow('stale');
  source = true; const review = stages.review(owner, subject, r.session, r.digest, current); stages.bindOperation(owner, subject, r.session, review.hold, randomUUID(), current);
  source = false; expect(() => stages.claim(owner, subject, r.session, review.hold, r.digest, current)).toThrow('stale');
});
it.each(['receiving', 'sealed', 'reviewed'] as const)('expires and cleans abandoned %s buffers and allows the next full-size upload', state => {
  const r = state === 'receiving' ? begin() : seal(); if (state === 'reviewed') stages.review(owner, subject, r.session, r.digest, current);
  now = 100; stages.sweep(); expect(stages.status(owner, subject, r.session, current)).toMatchObject({ state: 'aborted', reason: 'expired' }); expect(stages.usage().reservedBytes).toBe(0);
  expect(begin(Buffer.alloc(32)).state).toBe('receiving'); now = 200; stages.sweep(); expect(() => stages.status(owner, subject, r.session, current)).toThrow('stage_unavailable');
});
it('keeps the byte quota of a live native apply after expiry until its finally cleans up, and never retries', () => {
  const r = seal(), review = stages.review(owner, subject, r.session, r.digest, current); stages.bindOperation(owner, subject, r.session, review.hold, randomUUID(), current);
  const apply = stages.claim(owner, subject, r.session, review.hold, r.digest, current); now = 100; stages.sweep();
  expect(() => apply.assertCurrent()).toThrow('stage_expired'); expect(stages.usage().reservedBytes).toBe(2 * r.bytes);
  stages.finish(owner, subject, r.session, review.hold); expect(stages.usage().reservedBytes).toBe(0);
});
it('admits a read before producing any bytes and retains final source assertions after releasing its completed body', async () => {
  const bytes = Buffer.from('private read'), answer = await stages.offerRead(owner, subject, async () => ({ bytes, data: { name: 'Skill' }, assertCurrent: witness }), current);
  const chunks: Buffer[] = []; for (let offset = 0; offset < bytes.length; offset += 8) {
    const result = stages.readChunk(owner, subject, answer.payload.session, offset, current); result.assertRecoveryCurrent(); chunks.push(Buffer.from(result.data.data, 'base64'));
  }
  expect(Buffer.concat(chunks)).toEqual(bytes); expect(stages.usage().reservedBytes).toBe(0); source = false;
  expect(() => answer.assertRecoveryCurrent()).toThrow('stale');
  const producer = vi.fn(async () => ({ bytes, data: {}, assertCurrent: witness })); source = true; begin(Buffer.alloc(32)); begin(Buffer.alloc(32), 'other');
  await expect(stages.offerRead('third', subject, producer, current)).rejects.toThrow('staging_busy'); expect(producer).not.toHaveBeenCalled();
});
it('withholds a delayed read after retirement, including one whose preparation expires without releasing unreturned producer quota', async () => {
  let release!: (value: { bytes: Buffer; data: object; assertCurrent(): void }) => void;
  const pending = stages.offerRead(owner, subject, () => new Promise(resolve => { release = resolve; }), current);
  now = 100; stages.sweep(); expect(stages.usage().reservedBytes).toBe(64);
  release({ bytes: Buffer.from('private'), data: {}, assertCurrent: witness }); await expect(pending).rejects.toThrow('stage_expired'); expect(stages.usage().reservedBytes).toBe(0);
});
it('does not move expiry backwards and close invalidates all stages without running a native effect', () => {
  const r = begin(); now = 50; stages.status(owner, subject, r.session, current); now = 0; expect(stages.status(owner, subject, r.session, current).expiresInMs).toBe(50);
  stages.close(); expect(stages.usage()).toEqual({ reservedBytes: 0, sessions: 0 }); expect(() => stages.status(owner, subject, r.session, current)).toThrow('unavailable');
});
