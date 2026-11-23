import type { NoticeRecipient } from './state';
/** Exact local ownership controls; no provider/runtime/catalog authority. */
import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { NoticeJournalOwner, type NoticeJournalOptions } from './journal';

const recipient: NoticeRecipient = { groupId: 'synthetic-group', host: null, agentId: 'synthetic-agent', generation: 'synthetic-generation' };
const installationId = '11111111-2222-3333-4444-555555555555';
type Owner = Awaited<ReturnType<typeof NoticeJournalOwner.openLegacy>> | Awaited<ReturnType<typeof NoticeJournalOwner.openSparse>>;
const owners: Owner[] = []; const homes: string[] = [];
async function open(profile: 'legacy' | 'sparse', directory: string, extra: Pick<NoticeJournalOptions, 'testFailure'> = {}) {
  const options = { directory, recipient, installationId, ...extra };
  const owner = await (profile === 'legacy' ? NoticeJournalOwner.openLegacy(options) : NoticeJournalOwner.openSparse(options));
  owners.push(owner); return owner;
}
async function initialized(profile: 'legacy' | 'sparse', extra: Pick<NoticeJournalOptions, 'testFailure'> = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'q5-owner-publication-')); homes.push(directory);
  const owner = await open(profile, directory, extra); await owner.append({ kind: 'initialize', recipient, baseline: 0 }); return { owner, directory };
}
async function intent(owner: Owner, seq: number) {
  await owner.append({ kind: 'scan', through: seq, eligible: [{ seq, postId: `synthetic-${seq}` }] });
  await owner.append({ kind: 'intent', attemptId: `attempt-${seq}`, posts: [{ seq, postId: `synthetic-${seq}` }], startedAt: 1 });
  return owner.captureLiveHandoff(`attempt-${seq}`);
}
afterEach(async () => {
  const closed = await Promise.allSettled(owners.splice(0).map((owner) => owner.close()));
  const removed = await Promise.allSettled(homes.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })));
  const failed = [...closed, ...removed].filter((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failed.length) throw Object.assign(new Error('Synthetic owner cleanup failed'), { failures: failed.map((r) => r.reason) });
});

describe.each(['legacy', 'sparse'] as const)('active-anchor recovery and failed publication: %s', (profile) => {
  it('releases previously live anchors on recovery and never restores original entry or historical ACK authority', async () => {
    const { owner } = await initialized(profile); const entered = await intent(owner, 1); const unentered = await intent(owner, 2);
    expect(owner.tryMarkHandoffEntered(entered)).toBe('entered'); expect(owner.retention.activeAnchors).toBe(2);
    const revision = owner.committedRevision; const recovering = owner.recover(); expect(owner.admitting).toBe(false);
    expect(owner.tryMarkHandoffEntered(unentered)).toBe('journal_owned'); await recovering;
    expect(owner.committedRevision).toBe(revision + 1); expect(owner.admitting).toBe(true);
    expect(owner.retention).toEqual({ activeAnchors: 0, pendingClaims: 0 });
    expect(owner.tryMarkHandoffEntered(entered)).toBe('journal_owned'); expect(owner.claimLoss(entered, 'unknown')).toEqual({ kind: 'journal_owned' });
    await expect(owner.acknowledgeLiveHandoff(entered)).rejects.toThrow('historical');
    await expect(owner.captureLiveHandoff('attempt-1')).rejects.toThrow('No exact');
    const state = owner.snapshot()!;
    if ('roots' in state) { expect(state.roots.active).toBeUndefined(); expect(state.roots.ready).toBeUndefined(); expect(state.roots.attempts?.count).toBe(2); }
    else expect(state.attempts).toMatchObject([{ status: 'uncertain', reason: 'recovered' }, { status: 'uncertain', reason: 'recovered' }]);
    const later = await intent(owner, 3); expect(owner.tryMarkHandoffEntered(later)).toBe('entered'); await owner.acknowledgeLiveHandoff(later);
    expect(owner.snapshot()!.acceptedCount).toBe(1);
  });

  it('preserves original final-bookkeeping failure, old publication and zero capability, then reconciles the durable frame on reopen', async () => {
    let enabled = false; let arrive!: () => void; let release!: () => void;
    const held = new Promise<void>((r) => { arrive = r; }); const released = new Promise<void>((r) => { release = r; });
    const original = new Error('synthetic-final-bookkeeping-refusal');
    const { owner, directory } = await initialized(profile, { testFailure: async (point) => {
      if (enabled && point === 'afterFinalBookkeeping') { arrive(); await released; throw original; }
    } });
    await owner.append({ kind: 'scan', through: 1, eligible: [{ seq: 1, postId: 'synthetic-1' }] });
    const before = { state: owner.snapshot(), revision: owner.committedRevision, digest: owner.committedDigest, position: owner.committedPosition };
    enabled = true;
    const writing = owner.append({ kind: 'intent', attemptId: 'attempt-1', posts: [{ seq: 1, postId: 'synthetic-1' }], startedAt: 1 }).then((value) => ({ value }), (error: unknown) => ({ error }));
    let captured: Promise<unknown> | undefined; let minted = false;
    try {
      await held; captured = owner.captureLiveHandoff('attempt-1').then((handle) => { minted = true; return { handle }; }, (error: unknown) => ({ error }));
      await new Promise<void>((r) => setImmediate(r)); expect(minted).toBe(false); expect(owner.retention.activeAnchors).toBe(0);
      expect(owner.snapshot()).toEqual(before.state); expect(owner.committedRevision).toBe(before.revision);
      expect(owner.committedDigest).toBe(before.digest); expect(owner.committedPosition).toEqual(before.position);
    } finally { enabled = false; release(); }
    expect(await writing).toEqual({ error: original }); expect(await captured).toHaveProperty('error'); expect(minted).toBe(false);
    expect(owner.healthy).toBe(false); expect(owner.snapshot()).toEqual(before.state); expect(owner.retention.activeAnchors).toBe(0);
    await owner.close(); const reopened = await open(profile, directory); expect(reopened.admitting).toBe(true);
    expect(reopened.committedRevision).toBe(before.revision + 2); // intent bytes plus conservative recovery
    expect(reopened.snapshot()!.acceptedCount).toBe(0); await expect(reopened.captureLiveHandoff('attempt-1')).rejects.toThrow('No exact');
    const later = await intent(reopened, 2); expect(reopened.tryMarkHandoffEntered(later)).toBe('entered'); await reopened.acknowledgeLiveHandoff(later);
    expect(reopened.snapshot()!.acceptedCount).toBe(1);
  });
});
