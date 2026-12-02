/** Red integration oracle against the original controller; inert host response/ports only. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { DeletePatchControllerSession, type DeletePatchControllerPort } from './delete-patch-controller';
import { deletePatchPreviewFixture, deletePatchOutcomeFixture } from '../../../shared/__test-utils__/delete-patch-fixture';
const target = { projectId: 'host-project', agentId: 'original' }, options = { helpers: 'dispose' as const, force: true };
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_800_000_000_000); });
afterEach(() => vi.useRealTimers());
function fixture(hostSkew: number) {
  const port: DeletePatchControllerPort = { prepare: vi.fn(async (_selection, id) => ({ ...deletePatchPreviewFixture(id, Date.now() + hostSkew + 300_000), remainingMs: 300_000 })),
    submit: vi.fn(async preview => deletePatchOutcomeFixture(preview)), status: vi.fn(async preview => deletePatchOutcomeFixture(preview)) };
  const session = new DeletePatchControllerSession(target), view = session.attach(port, () => true); return { session, view, port };
}
it('accepts a positive host-relative budget when host wall clock is one day behind; preparation alone sends nothing', async () => {
  const f = fixture(-86400000); await f.view.review(options); expect(f.session.getSnapshot().records).toHaveLength(1); expect(f.port.submit).not.toHaveBeenCalled();
});
it('expires the original five-minute budget when host wall clock is one day ahead; never submits after expiry', async () => {
  const f = fixture(86400000); await f.view.review(options); await vi.advanceTimersByTimeAsync(300000);
  await expect(f.view.submit()).rejects.toThrow('review_expired'); expect(f.port.submit).not.toHaveBeenCalled();
});
