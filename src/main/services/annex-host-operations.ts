import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { HOST_OPERATION_LIMITS as LIMIT, isHostOperationCommit, type HostOperationAdmission, type HostOperationReceipt } from '../../shared/remote-host-operation';

/** A typed refusal. `code` is `<prefix>_<reason>` and is the only text a controller ever sees. */
export class HostOperationError extends Error { constructor(readonly code: string) { super(code); } }

/** What a host adapter returns after validating one request against the host's current state. */
export interface PreparedHostOperation<Subject, Summary, Result = never> {
  subject: Subject;
  summary: Summary;
  /**
   * Apply the reviewed change. `fence` throws when authority, the pairing or the admission lifetime
   * has ended; call it immediately before the effect. Throw a HostOperationError only before any
   * effect. After the effect starts, return `applied: null` if the outcome cannot be confirmed.
   */
  apply(fence: () => void): Promise<{ applied: boolean | null; error?: string; result?: Result }>;
  close(): Promise<void>;
}
export interface HostOperationAdapter<Request, Subject, Summary, Result = never> {
  parse(raw: unknown): Request;
  prepare(request: Request, current: () => void): Promise<PreparedHostOperation<Subject, Summary, Result>>;
}

interface Entry<Subject, Summary, Result> {
  owner: string; token: string; expires: number; preparing: boolean;
  prepared?: PreparedHostOperation<Subject, Summary, Result>; receipt?: HostOperationReceipt<Subject, Result>; work?: Promise<void>;
}
/** Constant-time for equal lengths. Lengths are not secret: a token is a fixed 64 hex characters, and one of another length never matches. */
export function sameAdmissionToken(a: string, b: string): boolean {
  const left = Buffer.from(a, 'utf8'), right = Buffer.from(b, 'utf8');
  return left.length === right.length && timingSafeEqual(left, right);
}
async function release(prepared?: { close(): Promise<void> }) {
  try { await prepared?.close(); } catch { /* telemetry-exempt: lease cleanup cannot reinterpret an accepted effect. */ }
}

/**
 * Bounded, original-owner admissions. An expired or forgotten id can never be admitted again,
 * a submit runs at most once, and `status` never applies, retries or restores anything.
 */
export class AnnexHostOperations<Request, Subject, Summary, Result = never> {
  private readonly entries = new Map<string, Entry<Subject, Summary, Result>>();
  private time: number; private elapsed: number; private timer?: ReturnType<typeof setTimeout>; private closed = false;
  constructor(
    private readonly prefix: string,
    private readonly adapter: HostOperationAdapter<Request, Subject, Summary, Result>,
    private readonly options: { onSettled?: (receipt: HostOperationReceipt<Subject, Result>) => void; limits?: { records: number; perOwner: number }; wall?: () => number; clock?: () => number } = {},
  ) {
    this.time = (options.wall ?? Date.now)(); this.elapsed = (options.clock ?? (() => performance.now()))();
  }
  private fail(reason: string): never { throw new HostOperationError(`${this.prefix}_${reason}`); }
  private now() {
    const wall = (this.options.wall ?? Date.now)(), elapsed = (this.options.clock ?? (() => performance.now()))();
    if (!Number.isSafeInteger(wall) || !Number.isFinite(elapsed)) return this.fail('unavailable');
    this.time = Math.max(wall, this.time + Math.max(0, elapsed - this.elapsed)); this.elapsed = Math.max(this.elapsed, elapsed);
    return this.time;
  }
  private open() { if (this.closed) this.fail('unavailable'); }
  private prune() {
    const now = this.now();
    for (const [id, r] of this.entries) if (!r.preparing && r.receipt?.state !== 'pending' && r.expires <= now) { this.entries.delete(id); void release(r.prepared); }
    clearTimeout(this.timer);
    const deadlines = [...this.entries.values()].filter(r => !r.preparing && r.receipt?.state !== 'pending').map(r => r.expires);
    if (deadlines.length && !this.closed) {
      this.timer = setTimeout(() => { try { this.prune(); } catch { this.close(); /* telemetry-exempt: the registry closes itself and releases its leases */ } }, Math.max(1, Math.min(...deadlines) - this.now()));
      this.timer.unref();
    }
  }
  close() { this.closed = true; clearTimeout(this.timer); for (const r of this.entries.values()) if (r.receipt?.state !== 'pending') void release(r.prepared); }

  /** Validate one request against current host state and reserve a single-use admission. */
  async admit(owner: string, raw: unknown, current: () => void): Promise<HostOperationAdmission<Summary>> {
    this.open(); current(); this.prune();
    const request = this.adapter.parse(raw);
    const { records, perOwner } = this.options.limits ?? LIMIT;
    if (!owner || this.entries.size >= records) return this.fail('busy');
    // Every admission and retained receipt the owner holds counts, so one owner cannot take all the slots.
    let held = 0;
    for (const r of this.entries.values()) if (r.owner === owner) held++;
    if (held >= perOwner) return this.fail('busy');
    const operation = randomUUID(), entry: Entry<Subject, Summary, Result> = { owner, token: randomBytes(32).toString('hex'), expires: this.now() + LIMIT.admissionMs, preparing: true };
    this.entries.set(operation, entry); // Reserve BEFORE asynchronous host resolution.
    try {
      const prepared = entry.prepared = await this.adapter.prepare(request, current); this.open(); current();
      if (this.now() >= entry.expires) return this.fail('expired');
      return { operation, admission: entry.token, summary: structuredClone(prepared.summary) };
    } catch (error) { this.entries.delete(operation); await release(entry.prepared); throw error; }
    finally { entry.preparing = false; this.prune(); }
  }

  /** Apply an admission at most once. A repeated submit returns the original receipt. */
  async submit(owner: string, raw: unknown, current: () => void, track?: (work: Promise<void>) => void): Promise<HostOperationReceipt<Subject, Result>> {
    this.open(); current(); this.prune();
    if (!isHostOperationCommit(raw)) return this.fail('invalid');
    const entry = this.entries.get(raw.operation);
    if (!entry || entry.owner !== owner || !sameAdmissionToken(entry.token, raw.admission) || entry.preparing) return this.fail('admission_invalid');
    if (entry.receipt) { if (entry.work) track?.(entry.work); return structuredClone(entry.receipt); }
    if (this.now() >= entry.expires || !entry.prepared) return this.fail('expired');
    const receipt: HostOperationReceipt<Subject, Result> = { operation: raw.operation, subject: structuredClone(entry.prepared.subject), state: 'pending', applied: null };
    entry.receipt = receipt;
    entry.work = Promise.resolve().then(async () => {
      try {
        const fence = () => { this.open(); current(); if (this.now() >= entry.expires) this.fail('expired'); };
        const result = await entry.prepared!.apply(fence);
        if (result.result !== undefined) receipt.result = structuredClone(result.result);
        receipt.applied = result.applied; if (result.error) receipt.error = result.error;
      } catch (error) {
        // telemetry-exempt: recorded on the receipt as a typed refusal or outcome_unknown.
        // Only a typed pre-effect refusal proves nothing was applied.
        receipt.applied = error instanceof HostOperationError ? false : null;
        receipt.error = error instanceof HostOperationError ? error.code : `${this.prefix}_outcome_unknown`;
      } finally {
        receipt.state = 'settled'; entry.expires = this.now() + LIMIT.receiptMs;
        try { this.options.onSettled?.(structuredClone(receipt)); } catch { /* telemetry-exempt: a notification failure never changes the outcome. */ }
        await release(entry.prepared); delete entry.prepared; this.prune();
      }
    });
    track?.(entry.work);
    return structuredClone(receipt);
  }

  status(owner: string, operation: string, current: () => void): HostOperationReceipt<Subject, Result> {
    this.open(); current(); this.prune();
    const entry = this.entries.get(operation);
    if (!entry || entry.owner !== owner || !entry.receipt) return this.fail('outcome_unknown');
    return structuredClone(entry.receipt);
  }
}
