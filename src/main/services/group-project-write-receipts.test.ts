import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const h = vi.hoisted(() => ({ file: '', holdNextRead: null as Promise<void> | null, onRead: () => {} }));
vi.mock('fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('fs/promises')>();
  return {
    ...real,
    readFile: async (file: string, encoding: 'utf-8') => {
      const text = await real.readFile(file, encoding);
      const hold = h.holdNextRead;
      h.holdNextRead = null;
      h.onRead();
      await hold;
      return text;
    },
  };
});
vi.mock('./group-project-paths', () => ({ networkAppliedPath: () => h.file }));

import { APPLIED_TTL_MS, WriteReceipts, type WriteReceipt } from './group-project-write-receipts';

const NOW = Date.parse('2026-06-01T00:00:00Z');
const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();
const applied = (id: string, msAgo: number, more: Partial<WriteReceipt> = {}): WriteReceipt =>
  ({ machine: 'aa', id, at: at(msAgo), queuedAt: at(msAgo), result: { id, status: 'applied', seq: 1 }, ...more });
const claimed: Partial<WriteReceipt> = { provenance: { version: 1, authorityKey: 'k', payloadHash: 'p', phase: 'claimed' } };
const onDisk = () => JSON.parse(fs.readFileSync(h.file, 'utf8')) as { items: WriteReceipt[]; watermarks: Record<string, number> };
const seed = (items: WriteReceipt[], watermarks?: unknown) => fs.writeFileSync(h.file, JSON.stringify({ version: 1, items, ...(watermarks !== undefined && { watermarks }) }));

let dir: string;
beforeEach(() => {
  h.holdNextRead = null;
  h.onRead = () => {};
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'write-receipts-'));
  h.file = path.join(dir, 'network-applied.json');
  vi.spyOn(Date, 'now').mockReturnValue(NOW);
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('WriteReceipts', () => {
  it('finds a saved answer after a restart, by its sender as well as its id', async () => {
    await new WriteReceipts().save(applied('w1', 0));
    const receipts = new WriteReceipts();
    expect(await receipts.find('aa', 'w1')).toEqual(applied('w1', 0));
    expect(await receipts.find('bb', 'w1')).toBeUndefined();
  });

  it('replaces the receipt of a write that got its answer', async () => {
    const receipts = new WriteReceipts();
    await receipts.save(applied('w1', 0, claimed));
    await receipts.save(applied('w1', 0));
    expect(onDisk().items).toEqual([applied('w1', 0)]);
  });

  it('keeps both of two receipts saved at the same time', async () => {
    const receipts = new WriteReceipts();
    await Promise.all([receipts.save(applied('w1', 0)), receipts.save(applied('w2', 0, { machine: 'bb' }))]);
    const later = new WriteReceipts();
    expect(await later.find('aa', 'w1')).toBeDefined();
    expect(await later.find('bb', 'w2')).toBeDefined();
  });

  it('keeps a receipt saved while the first read was still under way', async () => {
    seed([applied('w1', 1000)]);
    let finishRead!: () => void;
    h.holdNextRead = new Promise((resolve) => { finishRead = resolve; });
    const hasOldText = new Promise<void>((resolve) => { h.onRead = resolve; });
    const receipts = new WriteReceipts();

    const slow = receipts.find('aa', 'w1');
    await hasOldText;
    await receipts.save(applied('w2', 0, { machine: 'bb' }));
    finishRead();
    expect(await slow).toBeDefined();

    expect(await receipts.find('bb', 'w2')).toBeDefined();
    await receipts.save(applied('w3', 0));
    expect(onDisk().items.map((item) => item.id)).toEqual(['w1', 'w2', 'w3']);
  });

  it('makes room by dropping the oldest answer, and from then on refuses writes that old from its sender', async () => {
    seed(Array.from({ length: 2000 }, (_, i) => applied(`w${i}`, 10_000 - i)));
    const receipts = new WriteReceipts();
    await receipts.save(applied('new', 0));

    expect(onDisk().items).toHaveLength(2000);
    expect(onDisk().watermarks).toEqual({ aa: NOW - 10_000 });
    for (const known of [receipts, new WriteReceipts()]) {
      expect(await known.find('aa', 'w0')).toBeUndefined();
      expect(await known.find('aa', 'w1')).toBeDefined();
      expect(known.predates('aa', at(10_000))).toBe(true);
      expect(known.predates('aa', at(9_999))).toBe(false);
      expect(known.predates('bb', at(10_000))).toBe(false);
    }
    await expect(receipts.save(applied('w0', 10_000))).rejects.toMatchObject({ code: 'outcome_unknown' });
    expect(await receipts.find('aa', 'w0')).toBeUndefined();
  });

  it('never drops a write whose outcome is open, even the oldest', async () => {
    seed([applied('open', 20_000, claimed), ...Array.from({ length: 1999 }, (_, i) => applied(`w${i}`, 10_000 - i))]);
    const receipts = new WriteReceipts();
    await receipts.save(applied('new', 0));
    expect(await receipts.find('aa', 'open')).toBeDefined();
    expect(await receipts.find('aa', 'w0')).toBeUndefined();
  });

  it('takes no more once every receipt is open, and leaves the file as it was', async () => {
    seed(Array.from({ length: 2000 }, (_, i) => applied(`w${i}`, i, claimed)));
    const before = fs.readFileSync(h.file, 'utf8');
    await expect(new WriteReceipts().save(applied('new', 0))).rejects.toMatchObject({ code: 'queue_full' });
    expect(fs.readFileSync(h.file, 'utf8')).toBe(before);
  });

  it('drops an answer once a write that old would not be made', async () => {
    seed([applied('old', APPLIED_TTL_MS), applied('recent', APPLIED_TTL_MS - 1)]);
    const receipts = new WriteReceipts();
    await receipts.save(applied('new', 0));
    expect(onDisk().items.map((item) => item.id)).toEqual(['recent', 'new']);
    expect(receipts.predates('aa', at(APPLIED_TTL_MS))).toBe(true);
  });

  it('saves nothing when the check fails', async () => {
    const receipts = new WriteReceipts();
    await expect(receipts.save(applied('w1', 0), () => { throw new Error('authority ended'); })).rejects.toThrow('authority ended');
    expect(fs.existsSync(h.file)).toBe(false);
    expect(await receipts.find('aa', 'w1')).toBeUndefined();
  });

  it.each([[[]], [{ aa: 'soon' }], [7]])('refuses a file whose watermarks it cannot read (%j)', async (watermarks) => {
    seed([applied('w1', 0)], watermarks);
    await expect(new WriteReceipts().find('aa', 'w1')).rejects.toThrow('watermark is unreadable');
  });
});
