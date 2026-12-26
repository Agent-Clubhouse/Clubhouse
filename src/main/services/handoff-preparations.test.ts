import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { removeTestTempDirSync } from '../../../test/temp-dir';
import { canonicalHandoffManifest, HANDOFF_TRANSFER_DEFAULTS, type HandoffWorktreeManifest } from '../../shared/handoff-manifest';
import type { Handoff, HandoffManifestSummary } from '../../shared/handoffs';
import { callerHandoffSource } from './handoff-preflight-host';
import { handoffDataFolder } from './handoff-private-folder';
import { prepareHandoffTransfer } from './handoff-transfer-preparation';
import {
  _resetHandoffPreparationsForTesting, assertPreparedHandoffSelection, bindPreparedHandoff, prepareCallerHandoff,
  preparedSourceForRecord, pruneHandoffPreparations, selectPreparedHandoff, settleHandoffPreparationBinding,
  type HandoffPreparationSource,
} from './handoff-preparations';

const disk = vi.hoisted(() => ({ read: vi.fn(), save: vi.fn() }));
vi.mock('./replica-store', () => ({ createGuardedDisk: () => disk }));
vi.mock('./handoff-preflight-host', () => ({ callerHandoffSource: vi.fn() }));
vi.mock('./handoff-transfer-preparation', () => ({ prepareHandoffTransfer: vi.fn() }));
vi.mock('./handoff-private-folder', () => ({ handoffDataFolder: vi.fn() }));

const ttl = 15 * 60_000;
const now = 1_750_000_000_000;
const owner = 'owner';
let root: string;
let source: HandoffPreparationSource;

function record(manifest?: HandoffManifestSummary): Handoff {
  return {
    schemaVersion: 1, version: 1, id: randomUUID(), createdAt: now, updatedAt: now,
    from: { agentId: owner, machine: Array(16).fill('ab').join(':') },
    to: { agentId: 'receiver', machine: Array(16).fill('cd').join(':') },
    task: { title: 'Task', brief: 'Continue' }, mode: 'worktree', state: 'offered', history: [], manifest,
  };
}

function entry() {
  return {
    id: randomUUID(), owner, project: 'project', mode: 'worktree', at: now, boundTo: [] as string[],
    summary: { totalBytes: 1, fileCount: 1, sha256: 'a'.repeat(64) },
  };
}

const select = (summary?: HandoffManifestSummary) => selectPreparedHandoff(owner, 'worktree', summary, source, vi.fn());

beforeEach(async () => {
  _resetHandoffPreparationsForTesting();
  root = await fs.promises.realpath(fs.mkdtempSync(path.join(os.tmpdir(), 'preparations-unit-')));
  vi.spyOn(Date, 'now').mockReturnValue(now);
  vi.mocked(handoffDataFolder).mockResolvedValue(root);
  source = {
    project: { id: 'project', path: '/project', name: 'Project' }, worktreeRoot: '/worktree',
    bounds: HANDOFF_TRANSFER_DEFAULTS, secretPolicy: undefined,
  };
  vi.mocked(callerHandoffSource).mockResolvedValue(source);
  disk.read.mockReturnValue({ v: 1, entries: [] });
  disk.save.mockImplementation(async (value) => disk.read.mockReturnValue(structuredClone(value)));
  // Different staging ids can hold the same manifest. Leave validation of
  // the on-disk manifest and the agreement summary to the real reader.
  vi.mocked(prepareHandoffTransfer).mockImplementation(async ({ handoffId, stagingRoot }) => {
    const folder = path.join(stagingRoot, handoffId);
    fs.mkdirSync(folder);
    const manifest: HandoffWorktreeManifest = {
      v: 1, repo: { base: 'a'.repeat(40), remote: null, branch: 'main' },
      include: { tracked_changes: false, untracked: false, ignored: [] },
      exclude: [], files: [], deletions: [], bundle: { size: 2, sha256: 'b'.repeat(64) },
      total_bytes: 2, manifest_sha256: '0'.repeat(64),
    };
    manifest.manifest_sha256 = createHash('sha256').update(canonicalHandoffManifest(manifest)).digest('hex');
    fs.writeFileSync(path.join(folder, 'manifest.json'), JSON.stringify(manifest));
    return { root: folder, manifest };
  });
});
afterEach(() => {
  _resetHandoffPreparationsForTesting();
  vi.restoreAllMocks();
  removeTestTempDirSync(root);
});

describe('persisted catalog validation', () => {
  const item = entry();
  it.each([
    ['unknown version', { v: 2, entries: [] }],
    ['unknown key', { v: 1, entries: [], extra: true }],
    ['duplicate id', { v: 1, entries: [item, item] }],
    ['duplicate binding', { v: 1, entries: [item, entry()].map((e) => ({ ...e, boundTo: [item.id] })) }],
    ['invalid binding', { v: 1, entries: [{ ...item, boundTo: ['bad'] }] }],
  ])('never rewrites a catalog with %s', async (_case, raw) => {
    disk.read.mockReturnValue(raw);
    await expect(pruneHandoffPreparations([])).rejects.toThrow('Invalid handoff preparation');
    expect(disk.save).not.toHaveBeenCalled();
  });

  it.each([
    ['extra key', { extra: true }], ['path as id', { id: '../project' }], ['no owner', { owner: '' }],
    ['bad mode', { mode: 'copy' }], ['unexpected summary field', { summary: { ...item.summary, extra: true } }],
    ['bad digest', { summary: { ...item.summary, sha256: 'A'.repeat(64) } }],
  ])('rejects an entry with %s', async (_case, fields) => {
    disk.read.mockReturnValue({ v: 1, entries: [{ ...item, ...fields }] });
    await expect(pruneHandoffPreparations([])).rejects.toThrow('Invalid handoff preparation entry');
    expect(disk.save).not.toHaveBeenCalled();
  });

  it('allows the exact entry, binding and storage limits and a timestamp of zero', async () => {
    const entries = Array.from({ length: 512 }, (_, index) => ({
      ...entry(), owner: 'a'.repeat(128), project: 'b'.repeat(128), at: index === 511 ? 0 : now,
      boundTo: index === 0 ? Array.from({ length: 512 }, () => randomUUID()) : [],
      summary: { ...item.summary, totalBytes: index < 4 ? 16 * 1024 ** 3 : 0, fileCount: index < 4 ? 10_000 : 0 },
    }));
    disk.read.mockReturnValue({ v: 1, entries });
    await pruneHandoffPreparations([]);
    const saved = disk.save.mock.calls[0][0].entries;
    expect(saved).toHaveLength(511);
    expect(saved[0].boundTo).toHaveLength(512);
  });

  it('enforces aggregate storage capacity even when each preparation fits', async () => {
    const entries = Array.from({ length: 5 }, () => ({ ...entry(), summary: { ...item.summary, totalBytes: 16 * 1024 ** 3 } }));
    disk.read.mockReturnValue({ v: 1, entries });
    await expect(pruneHandoffPreparations([])).rejects.toThrow('storage capacity reached');
    expect(disk.save).not.toHaveBeenCalled();
  });
});

describe('selection and durable binding', () => {
  it('prepares from captured authority, freezes the selection and does not resolve a new source', async () => {
    const before = vi.fn();
    const selected = await selectPreparedHandoff(owner, 'worktree', undefined, source, before);
    expect(before).toHaveBeenCalledBefore(vi.mocked(prepareHandoffTransfer));
    expect(callerHandoffSource).not.toHaveBeenCalled();
    expect(prepareHandoffTransfer).toHaveBeenCalledWith(expect.objectContaining({
      worktreeRoot: source.worktreeRoot, stagingRoot: root, handoffId: selected.id, bounds: source.bounds,
    }));
    expect(Object.isFrozen(selected)).toBe(true);
    expect(Object.isFrozen(selected.summary)).toBe(true);
    expect(() => assertPreparedHandoffSelection(selected)).not.toThrow();
  });

  it('checks persisted bytes again when selecting a preview', async () => {
    const preview = await prepareCallerHandoff(owner, 'worktree', { exclude: ['cache'] });
    expect(preview.ready).toBe(true);
    expect(prepareHandoffTransfer).toHaveBeenCalledWith(expect.objectContaining({ exclude: ['cache'] }));
    const selected = await select(preview.summary);
    expect(Object.isFrozen(selected.summary)).toBe(true);
    fs.writeFileSync(path.join(root, selected.id, 'manifest.json'), '{}');
    await expect(select(preview.summary)).rejects.toThrow();
  });

  it('cannot substitute a newer selection with an identical summary', async () => {
    const first = await select();
    const next = await select();
    expect(next.summary).toEqual(first.summary);
    expect(next.id).not.toBe(first.id);
    expect(fs.readdirSync(root)).toEqual([next.id]);
    expect(() => assertPreparedHandoffSelection(first)).toThrow('changed or expired');
    await expect(bindPreparedHandoff(record(first.summary), first)).rejects.toThrow('expired');
  });

  it.each(['owner', 'project', 'mode', 'fileCount', 'totalBytes', 'sha256'])('checks %s at selection, binding and retrieval', async (field) => {
    const selected = await select();
    const offer = record(selected.summary);
    await bindPreparedHandoff(offer, selected);
    settleHandoffPreparationBinding(offer.id);
    const changed = { ...selected, summary: { ...selected.summary } };
    if (field === 'owner') changed.owner = 'other';
    if (field === 'project') changed.source = { ...source, project: { ...source.project, id: 'other' } };
    if (field === 'mode') changed.mode = 'branch';
    if (field === 'fileCount') changed.summary.fileCount++;
    if (field === 'totalBytes') changed.summary.totalBytes++;
    if (field === 'sha256') changed.summary.sha256 = 'b'.repeat(64);
    const { owner: agentId, mode, summary } = changed;
    vi.mocked(callerHandoffSource).mockResolvedValue(changed.source);
    const mismatch = { ...offer, from: { ...offer.from, agentId }, mode, manifest: summary };
    await expect(selectPreparedHandoff(agentId, mode, summary, changed.source, vi.fn())).rejects.toThrow('Prepare this selection');
    expect(() => assertPreparedHandoffSelection(changed)).toThrow('changed or expired');
    await expect(bindPreparedHandoff(mismatch)).rejects.toThrow('expired');
    await expect(preparedSourceForRecord(mismatch)).rejects.toThrow('unavailable');
    if (field !== 'project') await expect(bindPreparedHandoff(offer, changed)).rejects.toThrow('selection changed');
  });

  it('rejects an agreement without a manifest before resolving the caller', async () => {
    await expect(bindPreparedHandoff(record())).rejects.toThrow('no prepared manifest');
    await expect(preparedSourceForRecord(record())).rejects.toThrow('must be prepared');
    expect(callerHandoffSource).not.toHaveBeenCalled();
  });

  it('binds idempotently and preserves the original bytes across replacement and restart', async () => {
    const first = await select();
    const offer = record(first.summary);
    await bindPreparedHandoff(offer, first);
    await bindPreparedHandoff(offer, first);
    settleHandoffPreparationBinding(offer.id);
    await select();
    _resetHandoffPreparationsForTesting();
    const result = await preparedSourceForRecord(offer);
    expect(result.snapshot.root).toBe(path.join(root, first.id));
    expect(result.snapshot.manifest.manifest_sha256).toBe(first.summary.sha256);
    await expect(preparedSourceForRecord({ ...offer, id: randomUUID() })).rejects.toThrow('unavailable');
  });

  it('serializes three overlapping preparations even when the first fails', async () => {
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const secondGate = new Promise<void>((resolve) => { releaseSecond = resolve; });
    const transfer = vi.mocked(prepareHandoffTransfer);
    transfer.mockImplementationOnce(async () => { await firstGate; throw new Error('first failed'); });
    transfer.mockImplementationOnce(async () => { await secondGate; throw new Error('second failed'); });
    const first = expect(select()).rejects.toThrow('first failed');
    const second = expect(select()).rejects.toThrow('second failed');
    await new Promise<void>((resolve) => setImmediate(resolve));
    const beforeFirstSettles = transfer.mock.calls.length;
    releaseFirst();
    await first;
    const third = select();
    await new Promise<void>((resolve) => setImmediate(resolve));
    const beforeSecondSettles = transfer.mock.calls.length;
    releaseSecond();
    await second;
    const result = await third;
    expect([beforeFirstSettles, beforeSecondSettles]).toEqual([1, 2]);
    expect(fs.readdirSync(root)).toEqual([result.id]);
  });

  it('keeps the committed selection and removes only the failed replacement on a save error', async () => {
    const first = await select();
    disk.save.mockRejectedValueOnce(new Error('full'));
    await expect(select()).rejects.toThrow('full');
    expect(fs.readdirSync(root)).toEqual([first.id]);
    expect(() => assertPreparedHandoffSelection(first)).not.toThrow();
  });
});

describe('expiry and pruning', () => {
  it('expires an unbound preview at exactly fifteen minutes at each admission point', async () => {
    const selected = await select();
    vi.mocked(Date.now).mockReturnValue(now + ttl - 1);
    await expect(select(selected.summary)).resolves.toMatchObject({ id: selected.id });
    vi.mocked(Date.now).mockReturnValue(now + ttl);
    await expect(select(selected.summary)).rejects.toThrow('Prepare this selection');
    expect(() => assertPreparedHandoffSelection(selected)).toThrow('expired');
    await expect(bindPreparedHandoff(record(selected.summary), selected)).rejects.toThrow('expired');
    await pruneHandoffPreparations([]);
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it('enforces the current project limits when retrieving an earlier agreement', async () => {
    const selected = await select();
    const offer = record(selected.summary);
    await bindPreparedHandoff(offer, selected);
    settleHandoffPreparationBinding(offer.id);
    vi.mocked(callerHandoffSource).mockResolvedValue({ ...source, bounds: { maxFiles: 1, totalBytes: 1, perFileBytes: 1 } });
    await expect(preparedSourceForRecord(offer)).rejects.toMatchObject({ code: 'unsafe_entry' });
  });

  it('releases a failed rebinding so it cannot keep a terminal agreement alive', async () => {
    const selected = await select();
    const offer = record(selected.summary);
    await bindPreparedHandoff(offer, selected);
    settleHandoffPreparationBinding(offer.id);
    disk.save.mockRejectedValueOnce(new Error('full'));
    await expect(bindPreparedHandoff(offer, selected)).rejects.toThrow('full');
    await pruneHandoffPreparations([{ ...offer, state: 'declined' }]);
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it('retains an in-flight binding, then drops terminal records immediately after settlement', async () => {
    const selected = await select();
    const offer = record(selected.summary);
    await bindPreparedHandoff(offer, selected);
    const declined = { ...offer, state: 'declined' as const };
    await pruneHandoffPreparations([declined]);
    await expect(preparedSourceForRecord(offer)).resolves.toMatchObject({ source });
    settleHandoffPreparationBinding(offer.id);
    await pruneHandoffPreparations([declined]);
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it('retains a live agreement past expiry and releases a missing one at the deadline', async () => {
    const selected = await select();
    const offer = record(selected.summary);
    await bindPreparedHandoff(offer, selected);
    settleHandoffPreparationBinding(offer.id);
    vi.mocked(Date.now).mockReturnValue(now + ttl);
    const folder = path.join(root, selected.id);
    fs.utimesSync(folder, new Date(now), new Date(now));
    await pruneHandoffPreparations([offer]);
    await expect(select(selected.summary)).resolves.toMatchObject({ id: selected.id });
    await pruneHandoffPreparations([]);
    await expect(preparedSourceForRecord(offer)).rejects.toThrow('unavailable');
  });

  it('retires unbound bytes from another owner at the deadline when preparing a new selection', async () => {
    await prepareCallerHandoff('other', 'branch');
    vi.mocked(Date.now).mockReturnValue(now + ttl);
    const selected = await select();
    expect(fs.readdirSync(root)).toEqual([selected.id]);
  });

  it('sweeps expired UUIDs only after allocation ends, preserving fresh and unrelated directories', async () => {
    const fresh = randomUUID();
    const old = new Date(now - ttl);
    for (const name of [fresh, 'unrelated']) {
      const folder = path.join(root, name);
      fs.mkdirSync(folder);
      const date = name === fresh ? new Date(now) : old;
      fs.utimesSync(folder, date, date);
    }
    let active = '';
    vi.mocked(prepareHandoffTransfer).mockImplementationOnce(async ({ handoffId }) => {
      active = path.join(root, handoffId);
      fs.mkdirSync(active);
      fs.utimesSync(active, old, old);
      await pruneHandoffPreparations([]);
      throw new Error('interrupted');
    });
    await expect(select()).rejects.toThrow('interrupted');
    expect(fs.existsSync(active)).toBe(true);
    await pruneHandoffPreparations([]);
    expect(fs.readdirSync(root).sort()).toEqual([fresh, 'unrelated'].sort());
  });
});
