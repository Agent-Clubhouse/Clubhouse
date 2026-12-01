import { createHash, randomUUID } from 'crypto';
import { OPERATION_RECEIPT_FIELD, type OperationReceiptClaim, type OperationReceiptWire, type OperationReply } from '../../shared/operation-receipt';

/** Canonical JSON of the actual route and named request fields, excluding the receipt claim. */
export function operationIntentHash(path: string, body: Record<string, unknown>): string {
  const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical)
    : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, canonical(v)])) : value;
  const { [OPERATION_RECEIPT_FIELD]: _claim, ...intent } = body;
  return createHash('sha256').update(JSON.stringify([path, canonical(intent)])).digest('hex');
}
interface Entry {
  owner: string; hash: string; createdAt: number; settled: boolean;
  response?: OperationReply;
  finished: Promise<void>;
}
const TTL_MS = 30 * 60_000;
const MAX_ENTRIES = 2048;
const MAX_PENDING = 64;
const MAX_RESULT_BYTES = 64 * 1024;
const WAIT_MS = 250;

/** Process-lifetime ledger. Live claims and expired tombstones are never evicted to make room. */
export class OperationReceipts {
  epoch = randomUUID();
  private entries = new Map<string, Entry>();
  constructor(private now = Date.now, private limits = { ttlMs: TTL_MS, maxEntries: MAX_ENTRIES, maxPending: MAX_PENDING, waitMs: WAIT_MS }) {}
  reset(): void { this.entries.clear(); this.epoch = randomUUID(); }
  capabilities(): { version: 1; epoch: string } {
    // Once every claim is expired and settled, rotate rather than forgetting replay protection in the same epoch.
    if (this.entries.size && [...this.entries.values()].every(e => e.settled && this.now() - e.createdAt >= this.limits.ttlMs)) this.reset();
    return { version: 1, epoch: this.epoch };
  }
  private receipt(id: string, entry: Entry): OperationReceiptWire {
    const expired = this.now() - entry.createdAt >= this.limits.ttlMs;
    if (expired) entry.response = undefined;
    return { version: 1, epoch: this.epoch, intentId: id, intentHash: entry.hash,
      state: expired || (entry.settled && !entry.response) ? 'unknown' : entry.settled ? 'completed' : 'pending',
      ...(!expired && entry.response && { response: entry.response }) };
  }
  lookup(owner: string | undefined, epoch: string | null, id: string | null, hash: string | null): OperationReply {
    const entry = id ? this.entries.get(id) : undefined;
    if (!owner || epoch !== this.epoch || !entry || entry.owner !== owner || entry.hash !== hash) {
      return { status: 404, body: { error: 'operation_receipt_unknown' } };
    }
    return { status: 200, body: this.receipt(id!, entry) };
  }
  async execute(owner: string, claim: unknown, hash: string, run: () => Promise<OperationReply>, track?: (work: Promise<void>) => void): Promise<OperationReply> {
    const input = claim as OperationReceiptClaim | null;
    if (!input || typeof input !== 'object' || input.version !== 1 || typeof input.intentId !== 'string'
      || !/^[0-9a-f-]{36}$/i.test(input.intentId) || typeof input.epoch !== 'string'
      || Object.keys(input).some(k => !['version', 'intentId', 'epoch'].includes(k))) {
      return { status: 400, body: { error: 'invalid_operation_receipt' }, notDispatched: true };
    }
    if (input.epoch !== this.epoch) return { status: 409, body: { error: 'operation_epoch_mismatch' }, notDispatched: true };
    let entry = this.entries.get(input.intentId);
    if (entry && (entry.owner !== owner || entry.hash !== hash)) return { status: 409, body: { error: 'operation_intent_conflict' }, notDispatched: true };
    if (!entry) {
      if (this.entries.size >= this.limits.maxEntries || [...this.entries.values()].filter(e => !e.settled).length >= this.limits.maxPending) {
        return { status: 503, body: { error: 'operation_receipts_full' }, notDispatched: true };
      }
      entry = { owner, hash, createdAt: this.now(), settled: false, finished: Promise.resolve() };
      this.entries.set(input.intentId, entry); // Provenance is retained before invoking the effect, including synchronous throws.
      const admitted = entry;
      admitted.finished = Promise.resolve().then(run).then(response => {
        const encoded = JSON.stringify(response);
        if (Buffer.byteLength(encoded) <= MAX_RESULT_BYTES) admitted.response = JSON.parse(encoded) as OperationReply;
      }).catch(() => { /* telemetry-exempt: an exceptional/partial effect is retained as unknown, never replayed. */ })
        .finally(() => { admitted.settled = true; });
      track?.(admitted.finished);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([entry.finished, new Promise<void>(resolve => { timer = setTimeout(resolve, this.limits.waitMs); })]);
    if (timer) clearTimeout(timer);
    const receipt = this.receipt(input.intentId, entry);
    // Normal terminal responses keep their existing shape. Only uncertainty has a receipt envelope.
    return receipt.state === 'completed' ? receipt.response! : { status: 202, body: receipt };
  }
}
