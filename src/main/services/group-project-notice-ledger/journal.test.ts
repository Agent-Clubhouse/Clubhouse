import type { NoticeRecipient } from './state';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { NoticeJournalOwner, type NoticeJournalOptions, type NoticeOwnerDelta } from './journal';
import { NoticeFramedJournal } from './framed-journal';
import { sparseRootCodec, noticeHeaderDigest } from './root-codec';
import { PreparedNoticeState } from './sparse-state';
import { noticeRecipientKey } from './state';
import { NoticePageIndex } from './pages';

const recipient: NoticeRecipient = { groupId: 'synthetic-group', host: null, agentId: 'synthetic-agent', generation: 'synthetic-generation' };
const installationId = '11111111-2222-3333-4444-555555555555';
type Owner = Awaited<ReturnType<typeof NoticeJournalOwner.openLegacy>> | Awaited<ReturnType<typeof NoticeJournalOwner.openSparse>>;
const owners: Owner[] = []; const homes: string[] = [];
async function home() { const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'q5-owner-')); homes.push(dir); return dir; }
async function open(profile: 'legacy' | 'sparse', directory: string, extra: Pick<NoticeJournalOptions, 'testFailure'> = {}) {
  const options = { directory, recipient, installationId, ...extra };
  const owner = profile === 'legacy' ? await NoticeJournalOwner.openLegacy(options) : await NoticeJournalOwner.openSparse(options);
  owners.push(owner); return owner;
}
async function initialized(profile: 'legacy' | 'sparse', extra: Pick<NoticeJournalOptions, 'testFailure'> = {}) {
  const directory = await home(); const owner = await open(profile, directory, extra);
  await owner.append({ kind: 'initialize', recipient, baseline: 0 }); return { directory, owner };
}
async function intent(owner: Owner, seq: number) {
  await owner.append({ kind: 'scan', through: seq, eligible: [{ seq, postId: `synthetic-${seq}` }] });
  await owner.append({ kind: 'intent', attemptId: `attempt-${seq}`, posts: [{ seq, postId: `synthetic-${seq}` }], startedAt: 1 });
  return owner.captureLiveHandoff(`attempt-${seq}`);
}
afterEach(async () => {
  vi.restoreAllMocks();
  for (const owner of owners.splice(0)) await owner.close();
  await Promise.all(homes.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

describe.each(['legacy', 'sparse'] as const)('shared journal ownership: %s', (profile) => {
  it('keeps entered coverage uncertain after released handles, while later useful work continues', async () => {
    const { directory, owner } = await initialized(profile);
    const handle = await intent(owner, 1); const sibling = await owner.captureLiveHandoff('attempt-1');
    expect(owner.tryMarkHandoffEntered(handle)).toBe('entered');
    expect(owner.tryMarkHandoffEntered(sibling)).toBe('journal_owned');
    const revision = owner.committedRevision;
    expect(owner.claimLoss(sibling, 'unknown')).toEqual({ kind: 'journal_owned' });
    expect(owner.committedRevision).toBe(revision);
    owner.releaseLiveHandoff(handle);
    await owner.append({ kind: 'settle', attemptId: 'attempt-1', outcome: 'unsubmitted' });
    expect(owner.retention.activeAnchors).toBe(0); expect(owner.admitting).toBe(true);
    await expect(owner.captureLiveHandoff('attempt-1')).rejects.toThrow('No exact');
    const later = await intent(owner, 2); expect(owner.tryMarkHandoffEntered(later)).toBe('entered');
    // Synthetic main-sink receipt capability, not a live provider ACK mapper.
    await owner.acknowledgeLiveHandoff(later); expect(owner.snapshot()!.acceptedCount).toBe(1);
    await owner.close(); const reopened = await open(profile, directory);
    expect(reopened.snapshot()!.acceptedCount).toBe(1);
    await expect(reopened.captureLiveHandoff('attempt-1')).rejects.toThrow('No exact');
  });

  it('reports actual unsubmitted for persisted intent with no runtime hook/entry', async () => {
    const { owner } = await initialized(profile); const handle = await intent(owner, 1);
    const revision = owner.committedRevision; // Intent already durable before a createHandoff refusal.
    const claim = owner.claimLoss(handle, 'unsubmitted'); expect(claim.kind).toBe('claimed');
    expect(owner.tryMarkHandoffEntered(handle)).toBe('journal_owned');
    if (claim.kind !== 'claimed') throw new Error('Expected exact loss producer');
    expect(await claim.committed).toEqual({ committedOutcome: 'unsubmitted' });
    expect(owner.committedRevision).toBe(revision + 1); expect(owner.retention).toEqual({ activeAnchors: 0, pendingClaims: 0 });
    expect(owner.tryMarkHandoffEntered(handle)).toBe('journal_owned');
  });

  it('registers ACK synchronously before loss and preserves unrelated entered attempts', async () => {
    let hold = false; let arrived!: () => void; let release!: () => void;
    const held = new Promise<void>((r) => { arrived = r; }); const released = new Promise<void>((r) => { release = r; });
    const { owner } = await initialized(profile, { testFailure: async (point) => { if (hold && point === 'beforeAppend') { arrived(); await released; } } });
    const first = await intent(owner, 1); const second = await intent(owner, 2);
    expect(owner.tryMarkHandoffEntered(first)).toBe('entered');
    hold = true; const revision = owner.committedRevision; const ack = owner.acknowledgeLiveHandoff(first);
    expect(owner.claimLoss(first, 'unknown')).toEqual({ kind: 'journal_owned' });
    try { await held; expect(owner.tryMarkHandoffEntered(second)).toBe('entered'); }
    finally { hold = false; release(); }
    await ack; expect(owner.committedRevision).toBe(revision + 1); expect(owner.snapshot()!.acceptedCount).toBe(1);
    const loss = owner.claimLoss(second, 'unsubmitted');
    if (loss.kind !== 'claimed') throw new Error('Expected second loss producer');
    expect(await loss.committed).toEqual({ committedOutcome: 'uncertain' });
  });

  it('serializes loss first and genuine historical ACK second without a fictional loss disposition', async () => {
    const { owner } = await initialized(profile); const handle = await intent(owner, 1);
    expect(owner.tryMarkHandoffEntered(handle)).toBe('entered'); const revision = owner.committedRevision;
    const loss = owner.claimLoss(handle, 'unsubmitted'); const ack = owner.acknowledgeLiveHandoff(handle);
    expect(owner.claimLoss(handle, 'unknown')).toEqual({ kind: 'journal_owned' });
    if (loss.kind !== 'claimed') throw new Error('Expected first loss producer');
    expect(await loss.committed).toEqual({ committedOutcome: 'uncertain' }); await ack;
    expect(owner.committedRevision).toBe(revision + 2);
    expect(owner.snapshot()).toMatchObject({ acceptedCount: 1, lateAcknowledgementCount: 1 });
    expect(owner.retention).toEqual({ activeAnchors: 0, pendingClaims: 0 });
  });

  it('releases no-effect validation but never revives blocked candidate handles', async () => {
    const { owner } = await initialized(profile); const handle = await intent(owner, 1);
    const invalid = owner.append({ kind: 'settle', attemptId: 'attempt-1', outcome: 'invalid' } as unknown as NoticeOwnerDelta);
    expect(owner.tryMarkHandoffEntered(handle)).toBe('journal_owned');
    await expect(invalid).rejects.toThrow('settlement');
    expect(owner.healthy).toBe(true); expect(owner.retention.pendingClaims).toBe(0);
    expect(owner.tryMarkHandoffEntered(handle)).toBe('journal_owned');
    expect(owner.claimLoss(handle, 'unknown')).toEqual({ kind: 'journal_owned' });
    const later = await intent(owner, 2); expect(owner.tryMarkHandoffEntered(later)).toBe('entered');
  });

  it('keeps ambiguous failed ownership until close and reopens persisted uncertainty without minting ACK', async () => {
    let enabled = false;
    const { owner, directory } = await initialized(profile, { testFailure: (point) => { if (enabled && point === 'afterSync') throw new Error('synthetic-owner-sync-unknown'); } });
    const handle = await intent(owner, 1); expect(owner.tryMarkHandoffEntered(handle)).toBe('entered'); enabled = true;
    const loss = owner.claimLoss(handle, 'unknown'); if (loss.kind !== 'claimed') throw new Error('Expected owned loss');
    await expect(loss.committed).rejects.toThrow('synthetic-owner-sync-unknown');
    expect(owner.healthy).toBe(false); expect(owner.retention.pendingClaims).toBe(1);
    expect(owner.tryMarkHandoffEntered(handle)).toBe('journal_owned');
    await owner.close(); expect(owner.retention).toEqual({ activeAnchors: 0, pendingClaims: 0 });
    const reopened = await open(profile, directory); expect(reopened.admitting).toBe(true);
    await expect(reopened.captureLiveHandoff('attempt-1')).rejects.toThrow('No exact');
    await expect(reopened.acknowledgeLiveHandoff(handle)).rejects.toThrow('historical');
  });

  it('retirement drains already-admitted intent before releasing its anchor, with no new handoff capability', async () => {
    let hold = false; let arrived!: () => void; let release!: () => void;
    const held = new Promise<void>((r) => { arrived = r; }); const released = new Promise<void>((r) => { release = r; });
    const { owner } = await initialized(profile, { testFailure: async (point) => { if (hold && point === 'beforeFinalBookkeeping') { arrived(); await released; } } });
    await owner.append({ kind: 'scan', through: 1, eligible: [{ seq: 1, postId: 'synthetic-1' }] });
    const revision = owner.committedRevision; hold = true;
    const writing = owner.append({ kind: 'intent', attemptId: 'retiring-intent', posts: [{ seq: 1, postId: 'synthetic-1' }], startedAt: 1 });
    let retirement: Promise<void> | undefined; let duplicate: Promise<void> | undefined;
    let retirementFinished = false;
    let captured: Promise<unknown> | undefined;
    try {
      await held;
      captured = owner.captureLiveHandoff('retiring-intent').then((handle) => ({ handle }), (error: unknown) => ({ error }));
      retirement = owner.retire(); duplicate = owner.retire();
      void retirement.then(() => { retirementFinished = true; }, () => { retirementFinished = true; });
      await new Promise<void>((r) => setImmediate(r));
      expect.soft(retirementFinished).toBe(false);
      expect(owner.admitting).toBe(false); expect(owner.retention.activeAnchors).toBe(0);
    } finally { hold = false; release(); }
    await writing; await Promise.all([retirement, duplicate]);
    expect(await captured).toHaveProperty('error');
    expect.soft(owner.committedRevision).toBe(revision + 2); // durable intent, then one conservative retirement loss
    expect.soft(owner.retention).toEqual({ activeAnchors: 0, pendingClaims: 0 });
    const state = owner.snapshot()!;
    if ('roots' in state) { expect.soft(state.roots.active).toBeUndefined(); expect.soft(state.roots.ready).toBeUndefined(); expect(state.roots.attempts?.count).toBe(1); }
    else expect.soft(state.attempts).toMatchObject([{ attemptId: 'retiring-intent', status: 'uncertain', reason: 'handoff_unknown' }]);
    expect(() => owner.captureLiveHandoff('retiring-intent')).toThrow('admission');
  });

  it('releases strong anchors on retire while keeping exact historical receipt isolated', async () => {
    const { owner } = await initialized(profile); const handle = await intent(owner, 1);
    expect(owner.tryMarkHandoffEntered(handle)).toBe('entered'); await owner.retire();
    expect(owner.admitting).toBe(false); expect(owner.retention.activeAnchors).toBe(0);
    expect(owner.tryMarkHandoffEntered(handle)).toBe('journal_owned');
    await owner.acknowledgeLiveHandoff(handle); expect(owner.snapshot()!.acceptedCount).toBe(1);
    expect(owner.retention.pendingClaims).toBe(0);
  });
});

async function priorActive(directory: string, count: number) {
  const store = await NoticeFramedJournal.open({ directory, recipientKey: noticeRecipientKey(recipient), installationId, codec: sparseRootCodec(directory, recipient) });
  try {
    await store.append({ expectedHeaderDigest: null, delta: { kind: 'initialize', recipient, baseline: 0 } });
    for (let seq = 1; seq <= count; seq++) {
      await store.append({ expectedHeaderDigest: noticeHeaderDigest(store.current!.header), delta: { kind: 'scan', through: seq, eligible: [{ seq, postId: `synthetic-${seq}` }] } });
      await store.append({ expectedHeaderDigest: noticeHeaderDigest(store.current!.header), delta: { kind: 'intent', attemptId: `attempt-${seq}`, posts: [{ seq, postId: `synthetic-${seq}` }], startedAt: 1, handoffProcess: 'synthetic-prior-process-not-live-proof' } });
    }
    return store.committedRevision;
  } finally { await store.close(); }
}
async function cutProcess(directory: string, fault: string, profile: 'legacy' | 'sparse') {
  let result: { code?: unknown; stdout?: string } | undefined;
  try { await promisify(execFile)(process.execPath, ['test/research/q5-journal-process.cjs', directory, fault, profile], { cwd: process.cwd() }); }
  catch (error) { result = error as typeof result; }
  expect(result?.code).toBe(77);
  const trace = JSON.parse(result?.stdout?.trim() ?? '{}'); expect(trace).toMatchObject({ profile, fault, exit: 77 });
  console.info('Q5 actual child cut', JSON.stringify(trace));
}
async function attemptState(owner: Owner, directory: string, id: string) {
  const state = owner.snapshot()!;
  return 'roots' in state
    ? (await PreparedNoticeState.openPrepared(await NoticePageIndex.open(path.join(directory, 'index')), state)).lookupAttempt(id)
    : state.attempts.find((attempt) => attempt.attemptId === id);
}
describe.each(['legacy', 'sparse'] as const)('real child cut and reopen: %s', (profile) => {
  it.each(['beforeAppend', 'partial-tail', 'afterAppendBeforeSync', 'afterSync', 'beforeFinalBookkeeping', 'afterPages', 'beforeManifest', 'afterManifest'])(
    'reconciles %s without manufacturing receipt authority or replaying old uncertain work', async (fault) => {
      const directory = await home(); await cutProcess(directory, fault, profile);
      const names = (await fs.readdir(directory)).filter((name) => /^journal-\d+\.log$/.test(name)).sort();
      const partialBytes = fault === 'partial-tail' ? await fs.readFile(path.join(directory, names[names.length - 1])) : undefined;
      const owner = await open(profile, directory); expect(owner.admitting).toBe(true);
      const hasIntent = !['beforeAppend', 'partial-tail'].includes(fault);
      const state = owner.snapshot()!;
      expect(state.acceptedCount).toBe(0);
      const previous = await attemptState(owner, directory, 'attempt-1');
      if (hasIntent) expect(previous).toMatchObject({ status: 'uncertain' }); else expect(previous).toBeUndefined();
      if ('roots' in state) {
        expect(state.roots.active).toBeUndefined(); expect(state.roots.ready?.count ?? 0).toBe(hasIntent ? 0 : 1);
      } else expect(state.pending.filter((post) => !post.attemptId)).toHaveLength(hasIntent ? 0 : 1);
      await expect(owner.captureLiveHandoff('attempt-1')).rejects.toThrow('No exact');
      expect(owner.retention).toEqual({ activeAnchors: 0, pendingClaims: 0 });
      const preserved = (await fs.readdir(directory)).filter((name) => name.startsWith('incomplete-tail-'));
      if (partialBytes) { expect(preserved).toHaveLength(1); expect((await fs.readFile(path.join(directory, preserved[0]))).equals(partialBytes)).toBe(true); }
      else expect(preserved).toEqual([]);
      const before = owner.committedRevision; await owner.close(); const again = await open(profile, directory);
      expect(again.committedRevision).toBe(before); expect((await fs.readdir(directory)).filter((name) => name.startsWith('incomplete-tail-'))).toEqual(preserved);
      const later = await intent(again, 2); expect(again.tryMarkHandoffEntered(later)).toBe('entered');
      await again.acknowledgeLiveHandoff(later); expect(again.snapshot()!.acceptedCount).toBe(1);
    }, 30000);
});
describe('root owner complete recovery', () => {
  it('bridges frozen legacy source and new canonical record bytes in both directions', async () => {
    const directory = await home();
    const result = await promisify(execFile)(process.execPath, ['test/research/q5-legacy-byte-bridge.cjs', directory], { cwd: process.cwd() });
    const evidence = JSON.parse(result.stdout);
    expect(evidence).toMatchObject({ records: 3, oldToNew: true, newToOld: true, openBytesUnchanged: true,
      payloadBytesExact: true, optionalFieldsRetained: true, acceptedCount: 2, uncertainCount: 1 });
    console.info('Q5 frozen legacy byte bridge', JSON.stringify(evidence));
  }, 30000);

  it('walks51 active attempts as two committed batches, preserves holes and later useful work', async () => {
    const directory = await home(); const before = await priorActive(directory, 51);
    const owner = await open('sparse', directory);
    expect(owner.committedRevision).toBe(before + 2); expect(owner.admitting).toBe(true);
    const state = owner.snapshot()!; if (!('roots' in state)) throw new Error('Expected sparse profile');
    expect(state.roots.active).toBeUndefined(); expect(state.roots.attempts?.count).toBe(51);
    expect(owner.retention.activeAnchors).toBe(0);
    await expect(owner.captureLiveHandoff('attempt-1')).rejects.toThrow('No exact');
    const handle = await intent(owner, 52); expect(owner.tryMarkHandoffEntered(handle)).toBe('entered');
    await owner.acknowledgeLiveHandoff(handle); expect(owner.snapshot()!.acceptedCount).toBe(1);
  }, 60000);

  it('typed-refuses a forced no-progress recovery instead of spinning or admitting a send', async () => {
    const directory = await home(); await priorActive(directory, 1);
    const original = PreparedNoticeState.prototype.prepare; let calls = 0;
    const spy = vi.spyOn(PreparedNoticeState.prototype, 'prepare').mockImplementation(async function (this: PreparedNoticeState, input) {
      if (input.kind === 'recover') {
        calls++; if (calls > 2) throw new Error('bounded no-progress simulation did not stop');
        return this;
      }
      return original.call(this, input);
    });
    await expect(open('sparse', directory)).rejects.toMatchObject({ code: 'notice_ledger_reconciliation' });
    expect(calls).toBe(1); spy.mockRestore();
    const recovered = await open('sparse', directory); expect(recovered.admitting).toBe(true);
    await expect(recovered.captureLiveHandoff('attempt-1')).rejects.toThrow('No exact');
  });

  it('resumes after actual exit before recovery batch two without skipping the remaining active attempt', async () => {
    const directory = await home(); const before = await priorActive(directory, 51);
    await cutProcess(directory, 'recovery-before-second', 'sparse');
    const raw = await NoticeFramedJournal.open({ directory, recipientKey: noticeRecipientKey(recipient), installationId, codec: sparseRootCodec(directory, recipient) });
    try {
      expect(raw.committedRevision).toBe(before + 1); expect(raw.current!.header.roots.active?.count).toBe(1);
      expect((await raw.current!.prepared!.listActive({ limit: 50 })).attemptIds).toHaveLength(1);
    } finally { await raw.close(); }
    const owner = await open('sparse', directory); expect(owner.committedRevision).toBe(before + 2);
    expect(owner.admitting).toBe(true); expect(owner.retention).toEqual({ activeAnchors: 0, pendingClaims: 0 });
    const state = owner.snapshot()!; if (!('roots' in state)) throw new Error('Expected sparse profile');
    expect(state.roots.active).toBeUndefined(); expect(state.roots.ready).toBeUndefined(); expect(state.roots.attempts?.count).toBe(51);
    for (let seq = 1; seq <= 51; seq++) expect(await attemptState(owner, directory, `attempt-${seq}`)).toMatchObject({ status: 'uncertain' });
    await expect(owner.captureLiveHandoff('attempt-51')).rejects.toThrow('No exact');
    await owner.close(); const again = await open('sparse', directory); expect(again.committedRevision).toBe(before + 2);
    const later = await intent(again, 52); expect(again.tryMarkHandoffEntered(later)).toBe('entered');
    await again.acknowledgeLiveHandoff(later); expect(again.snapshot()!.acceptedCount).toBe(1);
  }, 60000);
});
