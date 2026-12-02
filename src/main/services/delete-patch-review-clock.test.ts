/** Actual host review response -> pinned client timing. Transport, retention and effects are inert. */
import { expect, it, vi } from 'vitest';
import { DeletePatchReviews } from './delete-patch-reviews';
import { RemoteDeletePatchClient } from './remote-delete-patch-client';
import { deletePatchPreviewFixture } from '../../shared/__test-utils__/delete-patch-fixture';
import { DELETE_PATCH_CAPABILITY, DELETE_PATCH_REVIEW_PATH, DELETE_PATCH_SUBMIT_PATH, DELETE_PATCH_OUTCOME_PATH } from '../../shared/delete-patch-wire';
const reply = (value: unknown, status = 200) => ({ status, body: Buffer.from(JSON.stringify(value)) });
function setup(skew = 0, prepareElapsed = 0, missing = false) {
  let hostMono = 100, clientMono = 0, hostWall = 1_800_000_000_000 + skew, clientWall = 1_800_000_000_000, live = true;
  const dto = deletePatchPreviewFixture(), retain = vi.fn(async () => { throw new Error('retention forbidden'); }), complete = vi.fn(async () => { throw new Error('effect forbidden'); });
  const caller = { owner: { host: 'host', requester: 'human', pairing: 'original' }, current: () => { if (!live) throw new Error('original_retired'); } };
  const reviews = new DeletePatchReviews({ epoch: () => 'host-epoch', monotonicNow: () => hostMono, wallNow: () => hostWall,
    prepare: vi.fn(async () => { hostMono += prepareElapsed; clientMono += prepareElapsed; return { review: dto.deleteReview, batch: { summary: dto.outputs, retain, dispose: vi.fn() } }; }), complete });
  const request = vi.fn(async (method: string, path: string, input?: unknown) => {
    if (path === '/api/v1/mobile/capabilities') return reply({ epoch: 'host-epoch', controlAvailable: true, commands: ['agent.deleteWithPatch'], deleteSavePatch: DELETE_PATCH_CAPABILITY });
    if (path === DELETE_PATCH_REVIEW_PATH) {
      const body = input as { commandId: string; selection: typeof dto.selection }, preview = await reviews.prepare(caller, body.selection, body.commandId);
      if (missing) delete preview.remainingMs; return reply(preview);
    }
    if (path === DELETE_PATCH_SUBMIT_PATH) return reply({ version: 1, epoch: 'host-epoch', commandId: 'intent-1', status: 'rejected', error: { code: 'delete_patch_executor_unavailable' } }, 409);
    if (path.startsWith(DELETE_PATCH_OUTCOME_PATH) && method === 'GET') {
      try { return reply(reviews.status(caller, 'intent-1')); } catch { return reply({}, 409); }
    }
    throw new Error('Unexpected clock-fixture request');
  });
  const client = new RemoteDeletePatchClient({ current: () => live, request, monotonicNow: () => clientMono, now: () => clientWall });
  return { client, reviews, request, caller, dto, retain, complete, prepare: () => client.prepare(dto.selection, 'intent-1'),
    advance: (ms: number) => { hostMono += ms; clientMono += ms; }, wall: (delta: number) => { hostWall += delta; clientWall -= delta; }, retire: () => { live = false; } };
}
it.each([-86400000, 86400000])('uses the actual host response with wall skew %d and preserves its original nonrenewable budget', async skew => {
  const f = setup(skew, 12_345), preview = await f.prepare(); expect(preview.remainingMs).toBe(287_655); const absolute = preview.expiresAt;
  f.advance(10_000); f.wall(-2 * skew);
  expect(f.reviews.preview(f.caller, preview.commandId)).toMatchObject({ expiresAt: absolute, remainingMs: 277_655 });
  expect(f.client.projectReview({ ...preview, remainingMs: 300_000 }).remainingMs).toBe(277_655); expect(f.client.projectReview(preview).expiresAt).toBe(absolute);
  f.advance(277_655); expect(f.client.projectReview(preview).remainingMs).toBe(0);
  await expect(f.client.submit({ ...preview, remainingMs: 300_000 })).rejects.toThrow('changed_or_expired');
  expect(f.request.mock.calls.filter(([, path]) => path === DELETE_PATCH_SUBMIT_PATH)).toHaveLength(0);
  expect((await f.client.status({ ...preview, remainingMs: undefined })).state).toBe('unknown'); expect(f.retain).not.toHaveBeenCalled(); expect(f.complete).not.toHaveBeenCalled();
});
it('keeps the separate human submit/gate while a healthy original budget remains, independent of wall jumps', async () => {
  const f = setup(-86400000), preview = await f.prepare(); f.wall(7 * 86400000);
  expect(f.request.mock.calls.filter(([, path]) => path === DELETE_PATCH_SUBMIT_PATH)).toHaveLength(0);
  expect((await f.client.submit(preview)).state).toBe('refused'); expect(f.request.mock.calls.filter(([, path]) => path === DELETE_PATCH_SUBMIT_PATH)).toHaveLength(1);
  f.advance(300_000); await expect(f.client.submit(preview)).rejects.toThrow('status_only'); expect(f.complete).not.toHaveBeenCalled();
});
it('missing host timing evidence cannot prepare or submit, but original-ID status remains GET-only', async () => {
  const f = setup(0, 0, true); await expect(f.prepare()).rejects.toThrow('changed_or_expired');
  const old = f.reviews.preview(f.caller, 'intent-1'); delete old.remainingMs;
  await expect(f.client.submit(old)).rejects.toThrow('changed_or_expired'); await f.client.status(old);
  expect(f.request.mock.calls.filter(([, path]) => path === DELETE_PATCH_SUBMIT_PATH)).toHaveLength(0); expect(f.request.mock.calls.at(-1)![0]).toBe('GET'); expect(f.retain).not.toHaveBeenCalled();
});
it('retirement of original principal still refuses projection and submission regardless of positive time', async () => {
  const f = setup(), preview = await f.prepare(); f.retire(); expect(() => f.client.projectReview(preview)).toThrow('original_host_retired');
  await expect(f.client.submit(preview)).rejects.toThrow('original_host_retired'); expect(f.complete).not.toHaveBeenCalled();
});
