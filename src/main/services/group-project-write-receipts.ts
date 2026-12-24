/**
 * What this computer answered each write another computer sent to a group project it holds, saved so that a write
 * sent again gets the same answer and is never made twice. Only the group project host uses it.
 *
 * The list is bounded. When a receipt is dropped, its sender's watermark moves up to it: a write that old and with no
 * receipt may have been one of the dropped ones, so it is refused instead of made.
 */
import type { WriteResult } from '../../shared/group-project-network';
import { keyedSerialQueue } from '../util/serial-queue';
import { GroupProjectHostError, outcomeUnknown } from './group-project-host-error';
import { NETWORK_STATE, checkedWrite, listFileRows, readJsonFile, writeJsonFile } from './group-project-json-file';
import { networkAppliedPath } from './group-project-paths';

export interface WriteProvenance {
  version: 1; authorityKey: string; payloadHash: string; phase: 'claimed' | 'settled' | 'uncertain';
  policy?: string; policyRevision?: string; memberWitness?: string;
}
export interface WriteReceipt { machine: string; id: string; result: WriteResult; at: string; queuedAt?: string; provenance?: WriteProvenance }
interface ReceiptFile { version: 1; items: WriteReceipt[]; watermarks?: Record<string, number> }

const APPLIED_MAX = 2000;
/** A write older than this is not made, so a receipt is needed no longer. */
export const APPLIED_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const WRITE_FUTURE_SKEW_MS = 30_000;
// Admission uses sender queuedAt; receipts use host admission time. Retain beyond
// the latest accepted future timestamp's entire request window before pruning.
const APPLIED_RETENTION_MS = APPLIED_TTL_MS + 2 * WRITE_FUTURE_SKEW_MS;

/** An in-flight or uncertain receipt is never an eviction candidate. */
function protectedReceipt(record: WriteReceipt, now: number): boolean {
  if (record.provenance && record.provenance.phase !== 'settled') return true;
  if (record.result?.status === 'needs_approval') return !Number.isFinite(Date.parse(record.result.expiresAt)) || Date.parse(record.result.expiresAt) > now;
  return record.result?.status !== 'applied' && record.result?.status !== 'refused';
}
function receiptQueueTime(record: WriteReceipt): number {
  const queued = Date.parse(record.queuedAt ?? '');
  // Older private records lack queuedAt. Admission allowed at most 30s future skew.
  return Number.isFinite(queued) ? queued : Date.parse(record.at) + WRITE_FUTURE_SKEW_MS;
}

export class WriteReceipts {
  private items: WriteReceipt[] | null = null;
  private watermarks: Record<string, number> = {};
  private queue = keyedSerialQueue();

  async find(machine: string, id: string): Promise<WriteReceipt | undefined> {
    return (await this.load()).find((item) => item.machine === machine && item.id === id);
  }

  /** Whether a write is old enough that its receipt may have been dropped. Read after `find`, which loads the file. */
  predates(machine: string, queuedAt: string): boolean {
    return Date.parse(queuedAt) <= (this.watermarks[machine] ?? -Infinity);
  }

  private async load(): Promise<WriteReceipt[]> {
    if (!this.items) {
      const stored = await readJsonFile(networkAppliedPath(), (): ReceiptFile => ({ version: 1, items: [], watermarks: {} }), (value): ReceiptFile => {
        const items = listFileRows<WriteReceipt>(value, NETWORK_STATE);
        const watermarks = (value as ReceiptFile).watermarks ?? {};
        if (!watermarks || typeof watermarks !== 'object' || Array.isArray(watermarks)
          || Object.values(watermarks).some(time => typeof time !== 'number' || !Number.isFinite(time))) throw new Error('The write receipt watermark is unreadable.');
        return { version: 1, items, watermarks };
      });
      // Another sender's write may have read the file and saved a receipt meanwhile: that list is newer.
      if (!this.items) {
        this.items = stored.items;
        this.watermarks = stored.watermarks;
      }
    }
    return this.items;
  }

  /** Atomically make bounded room and advance each evicted sender's replay barrier. */
  async save(record: WriteReceipt, check?: () => void): Promise<void> {
    await this.queue('applied', async () => {
      const now = Date.now(), current = await this.load();
      const replacing = current.some(item => item.machine === record.machine && item.id === record.id);
      const marks = { ...this.watermarks };
      const advance = (item: WriteReceipt) => {
        const time = receiptQueueTime(item);
        if (!Number.isFinite(time)) throw new Error('The old receipt cannot be safely retired.');
        marks[item.machine] = Math.max(marks[item.machine] ?? -Infinity, time);
      };
      const items = current.filter(item => {
        if (item.machine === record.machine && item.id === record.id) return false;
        if (!protectedReceipt(item, now) && now - Date.parse(item.at) >= (item.provenance ? APPLIED_RETENTION_MS : APPLIED_TTL_MS)) { advance(item); return false; }
        return true;
      });
      while (items.length >= APPLIED_MAX) {
        let oldest = -1;
        for (let index = 0; index < items.length; index++) {
          if (protectedReceipt(items[index], now)) continue;
          if (oldest < 0 || Date.parse(items[index].at) < Date.parse(items[oldest].at)) oldest = index;
        }
        if (oldest < 0) throw new GroupProjectHostError('queue_full', 'All native write receipts are pending or uncertain; this write was not started.');
        advance(items[oldest]); items.splice(oldest, 1);
      }
      if (!replacing && receiptQueueTime(record) <= (marks[record.machine] ?? -Infinity)) throw outcomeUnknown('This request predates the sender replay watermark. It was not repeated; its old outcome is unavailable.');
      // Once a watermark's entire original request window is expired, the age fence suffices.
      for (const [machine, time] of Object.entries(marks)) if (now - time > APPLIED_TTL_MS + WRITE_FUTURE_SKEW_MS) delete marks[machine];
      await writeJsonFile(networkAppliedPath(), { version: 1, items: [...items, record], watermarks: marks } satisfies ReceiptFile, { precondition: checkedWrite(check) });
      this.items = [...items, record]; this.watermarks = marks;
    });
  }
}
