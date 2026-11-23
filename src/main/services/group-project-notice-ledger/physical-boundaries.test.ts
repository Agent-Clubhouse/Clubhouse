import type { NoticeRecipient } from './state';
/** Private extraction controls. Real synthetic files; no app/runtime/caller binding. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { NoticeFramedJournal, NOTICE_SEGMENT_TARGET, type NoticePhysicalFailurePoint } from './framed-journal';
import { legacyNoticeCodec } from './legacy-codec';
import { noticeRecipientKey, type NoticeDelta, type SequencedNoticeState } from './state';

const ioFault = vi.hoisted(() => ({ original: undefined as Error | undefined, injected: 0 }));
vi.mock('fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs/promises')>();
  return { ...actual, open: async (...args: Parameters<typeof actual.open>) => {
    const handle = await actual.open(...args);
    if (ioFault.original && typeof args[0] === 'string' && /\/page-[a-f0-9-]+\.tmp$/.test(args[0].split('\\').join('/'))) {
      ioFault.injected++; const original = ioFault.original;
      handle.writeFile = async () => { throw original; };
    }
    return handle;
  } };
});

const recipient: NoticeRecipient = { groupId: 'synthetic-group', host: null, agentId: 'synthetic-agent', generation: 'synthetic-generation' };
type Store = NoticeFramedJournal<SequencedNoticeState, NoticeDelta, NoticeDelta>;
const stores: Store[] = []; const homes: string[] = [];
async function home() { const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'q5-physical-')); homes.push(dir); return dir; }
async function open(directory: string, extra: { testFailure?: (point: NoticePhysicalFailurePoint) => void | Promise<void> } = {}): Promise<Store> {
  const store = await NoticeFramedJournal.open({ directory, recipientKey: noticeRecipientKey(recipient), codec: legacyNoticeCodec(recipient), ...extra });
  stores.push(store); return store;
}
async function initialized(extra: { testFailure?: (point: NoticePhysicalFailurePoint) => void | Promise<void> } = {}) {
  const directory = await home(); const store = await open(directory, extra);
  await store.append({ kind: 'initialize', recipient, baseline: 0 }); return { directory, store };
}
const scan = (seq: number): NoticeDelta => ({ kind: 'scan', through: seq, eligible: [{ seq, postId: `synthetic-${seq}` }] });
afterEach(async () => {
  ioFault.original = undefined; ioFault.injected = 0;
  vi.restoreAllMocks();
  const closed = await Promise.allSettled(stores.splice(0).map((store) => store.close()));
  const removed = await Promise.allSettled(homes.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
  const failures = [...closed, ...removed].filter((r): r is PromiseRejectedResult => r.status === 'rejected');
  if (failures.length) throw Object.assign(new Error('Synthetic physical cleanup failed'), { failures: failures.map((r) => r.reason) });
});

describe('private physical publication and file-set boundaries', () => {
  it('poisons an unexpected post-preparation invariant error without publishing a candidate or masking the original', async () => {
    const directory = await home(); const codec = legacyNoticeCodec(recipient); const validate = codec.validate;
    const original = new Error('synthetic-post-prepare-invariant'); let fail = false;
    codec.validate = (state) => { if (fail) throw original; validate(state); };
    const store = await NoticeFramedJournal.open({ directory, recipientKey: noticeRecipientKey(recipient), codec }); stores.push(store);
    await store.append({ kind: 'initialize', recipient, baseline: 0 });
    const before = JSON.stringify(store.current); const revision = store.committedRevision; const position = store.committedPosition;
    fail = true; await expect(store.append(scan(1))).rejects.toBe(original);
    expect(store.healthy).toBe(false); expect(store.committedRevision).toBe(revision);
    expect(JSON.stringify(store.current)).toBe(before); expect(store.committedPosition).toEqual(position);
    await expect(store.append(scan(2))).rejects.toMatchObject({ code: 'notice_ledger_unavailable' });
    await store.close(); const reopened = await open(directory);
    expect(reopened.current?.scannedThrough).toBe(0); expect(reopened.committedRevision).toBe(revision);
  });

  it('poisons an unexpected record-encoding invariant failure before IO without publishing or hiding the original error', async () => {
    const directory = await home(); const codec = legacyNoticeCodec(recipient); const prepare = codec.prepare;
    const original = new Error('synthetic-record-encoding-invariant'); let fail = false;
    codec.prepare = async (current, input) => {
      const candidate = await prepare(current, input);
      if (candidate && fail) Object.defineProperty(candidate.record, 'toJSON', { value: () => { throw original; } });
      return candidate;
    };
    const store = await NoticeFramedJournal.open({ directory, recipientKey: noticeRecipientKey(recipient), codec }); stores.push(store);
    await store.append({ kind: 'initialize', recipient, baseline: 0 });
    const before = { state: structuredClone(store.current), revision: store.committedRevision, position: store.committedPosition };
    fail = true; await expect(store.append(scan(1))).rejects.toBe(original);
    expect(store.healthy).toBe(false); expect(store.current).toEqual(before.state); expect(store.committedRevision).toBe(before.revision);
    expect(store.committedPosition).toEqual(before.position); await store.close(); const reopened = await open(directory);
    expect(reopened.current).toEqual(before.state); expect(reopened.committedRevision).toBe(before.revision);
  });

  it('keeps no-effect validation usable but refuses a stale expected revision after an in-queue checkpoint', async () => {
    let hold = false; let arrive!: () => void; let release!: () => void;
    const held = new Promise<void>((r) => { arrive = r; }); const released = new Promise<void>((r) => { release = r; });
    const { store, directory } = await initialized({ testFailure: async (point) => { if (hold && point === 'beforeFinalBookkeeping') { arrive(); await released; } } });
    await expect(store.append({ kind: 'scan', through: -1, eligible: [] })).rejects.toThrow();
    expect(store.healthy).toBe(true);
    const expected = { revision: store.committedRevision, digest: store.committedDigest }; hold = true;
    const writing = store.append(scan(1)); let checkpoint: Promise<void> | undefined; let stale: Promise<unknown> | undefined;
    try {
      await held; checkpoint = store.checkpoint();
      stale = store.append(scan(2), expected).then((state) => ({ state }), (error: unknown) => ({ error }));
      expect(store.committedRevision).toBe(expected.revision); expect(store.current?.scannedThrough).toBe(0);
    } finally { hold = false; release(); }
    await writing; await checkpoint;
    expect(await stale).toMatchObject({ error: { code: 'notice_ledger_conflict' } });
    expect(store.healthy).toBe(true); expect(store.committedRevision).toBe(expected.revision + 1);
    expect(store.current?.scannedThrough).toBe(1); const committed = structuredClone(store.current);
    await store.close(); expect((await open(directory)).current).toEqual(committed);
  });

  it('stages non-checkpoint segment rollover locally until final bookkeeping succeeds', async () => {
    let hold = false; let arrive!: () => void; let release!: () => void;
    const held = new Promise<void>((r) => { arrive = r; }); const released = new Promise<void>((r) => { release = r; });
    const { store } = await initialized({ testFailure: async (point) => { if (hold && point === 'beforeFinalBookkeeping') { arrive(); await released; } } });
    let seq = 0;
    // Each bounded50-post frame is about14KiB; never grow a fixture until an unbounded condition.
    for (let batch = 0; store.committedPosition.segmentBytes < NOTICE_SEGMENT_TARGET && batch < 30; batch++) {
      const eligible = Array.from({ length: 50 }, () => { const n = ++seq; return { seq: n, postId: `synthetic-${n}`.padEnd(250, 'x') }; });
      await store.append({ kind: 'scan', through: seq, eligible });
    }
    expect(store.committedPosition.segment).toBe(0); expect(store.committedPosition.segmentBytes).toBeGreaterThanOrEqual(NOTICE_SEGMENT_TARGET);
    const before = { revision: store.committedRevision, digest: store.committedDigest, state: JSON.stringify(store.current), position: store.committedPosition };
    hold = true; const writing = store.append(scan(++seq));
    try {
      await held; expect(store.committedRevision).toBe(before.revision); expect(store.committedDigest).toBe(before.digest);
      expect(JSON.stringify(store.current)).toBe(before.state); expect(store.committedPosition).toEqual(before.position);
    } finally { hold = false; release(); }
    await writing; expect(store.committedRevision).toBe(before.revision + 1); expect(store.committedPosition.segment).toBe(1);
    expect(store.current?.scannedThrough).toBe(seq);
  });

  it('preserves a provably partial final frame before trimming, then reopens idempotently', async () => {
    const { store, directory } = await initialized(); await store.append(scan(1)); await store.close();
    const location = path.join(directory, 'journal-0000000000.log'); const prefix = await fs.readFile(location);
    await fs.appendFile(location, Buffer.from([0, 0, 1])); const damaged = await fs.readFile(location);
    const reopened = await open(directory); expect(reopened.current?.scannedThrough).toBe(1);
    expect((await fs.readFile(location)).equals(prefix)).toBe(true);
    const saved = (await fs.readdir(directory)).filter((n) => n.startsWith('incomplete-tail-'));
    expect(saved).toHaveLength(1); expect((await fs.readFile(path.join(directory, saved[0]))).equals(damaged)).toBe(true);
    await reopened.close(); const again = await open(directory); expect(again.committedRevision).toBe(reopened.committedRevision);
    expect((await fs.readdir(directory)).filter((n) => n.startsWith('incomplete-tail-'))).toEqual(saved);
  });

  it.each(['page-write', 'manifest-rename'] as const)('cleans only its own current temporary on %s failure, preserves the original error and reopens unchanged committed state', async (fault) => {
    let enabled = false; const original = Object.assign(new Error(`synthetic-${fault}-ENOSPC`), { code: 'ENOSPC' });
    const { store, directory } = await initialized({ testFailure: (point) => { if (enabled && fault === 'manifest-rename' && point === 'beforeManifest') throw original; } });
    await store.append(scan(1)); const before = structuredClone(store.current); const manifest = await fs.readFile(path.join(directory, 'manifest.json'));
    const residue = path.join(directory, 'page-11111111-2222-3333-4444-555555555555.tmp'); const retained = Buffer.from('synthetic prior-process residue');
    await fs.writeFile(residue, retained);
    if (fault === 'page-write') ioFault.original = original;
    enabled = true; await expect(store.checkpoint()).rejects.toBe(original); enabled = false; ioFault.original = undefined;
    expect(ioFault.injected).toBe(fault === 'page-write' ? 1 : 0); expect(store.healthy).toBe(false);
    expect(store.current).toEqual(before); expect((await fs.readFile(path.join(directory, 'manifest.json'))).equals(manifest)).toBe(true);
    expect((await fs.readdir(directory)).filter((name) => name.endsWith('.tmp'))).toEqual([path.basename(residue)]);
    expect((await fs.readFile(residue)).equals(retained)).toBe(true);
    await store.close(); const reopened = await open(directory); expect(reopened.current).toEqual(before);
    await reopened.checkpoint(); expect(reopened.healthy).toBe(true);
    expect((await fs.readFile(residue)).equals(retained)).toBe(true);
  });

  it.each(['checksum', 'zero-frame', 'interior'] as const)('retains complete %s damage exactly and refuses without tail repair', async (mode) => {
    const { store, directory } = await initialized(); await store.append(scan(1)); await store.close();
    const location = path.join(directory, 'journal-0000000000.log'); let damaged = await fs.readFile(location);
    if (mode === 'zero-frame') damaged = Buffer.concat([damaged, Buffer.alloc(4)]);
    else damaged[mode === 'interior' ? 4 : damaged.length - 1] ^= 1;
    await fs.writeFile(location, damaged);
    await expect(open(directory)).rejects.toMatchObject({ code: 'notice_ledger_corrupt' });
    expect((await fs.readFile(location)).equals(damaged)).toBe(true);
    expect((await fs.readdir(directory)).filter((n) => n.startsWith('incomplete-tail-'))).toEqual([]);
  });

  it('refuses changed storage before appending and releases failed-open registry ownership without repairing bytes', async () => {
    const { store, directory } = await initialized(); const location = path.join(directory, 'manifest.json');
    const valid = await fs.readFile(location); const invalid = Buffer.from(JSON.stringify({ ...JSON.parse(valid.toString()), minWriterVersion: 99 }));
    await fs.writeFile(location, invalid);
    await expect(store.append(scan(1))).rejects.toMatchObject({ code: 'notice_ledger_changed' }); expect(store.healthy).toBe(false);
    await store.close(); await expect(open(directory)).rejects.toMatchObject({ code: 'notice_ledger_version' });
    expect((await fs.readFile(location)).equals(invalid)).toBe(true);
    // Explicit offline fixture restoration, not application corruption repair.
    await fs.writeFile(location, valid); expect((await open(directory)).current?.baselineThrough).toBe(0);
  });

  it('rejects real-path aliases and keeps process ownership until queued IO and close settle', async ({ skip }) => {
    let hold = false; let arrive!: () => void; let release!: () => void;
    const held = new Promise<void>((r) => { arrive = r; }); const released = new Promise<void>((r) => { release = r; });
    const { store, directory } = await initialized({ testFailure: async (point) => { if (hold && point === 'beforeFinalBookkeeping') { arrive(); await released; } } });
    const alias = path.join(await home(), 'alias');
    try { await fs.symlink(directory, alias, process.platform === 'win32' ? 'junction' : 'dir'); }
    catch (error) { if (['EPERM', 'EACCES', 'ENOTSUP'].includes((error as NodeJS.ErrnoException).code ?? '')) { skip(); return; } throw error; }
    await expect(open(alias)).rejects.toMatchObject({ code: 'notice_ledger_open' });
    hold = true; const writing = store.append(scan(1)); let closing: Promise<void> | undefined; let closed = false;
    try {
      await held; closing = store.close(); void closing.then(() => { closed = true; });
      await new Promise<void>((r) => setImmediate(r)); expect(closed).toBe(false);
      await expect(open(alias)).rejects.toMatchObject({ code: 'notice_ledger_open' });
      await expect(store.append(scan(2))).rejects.toMatchObject({ code: 'notice_ledger_unavailable' });
    } finally { hold = false; release(); }
    await writing; await closing; expect((await open(alias)).current?.scannedThrough).toBe(1);
  });
});
