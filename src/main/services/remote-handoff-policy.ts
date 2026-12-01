import { randomUUID } from 'crypto';
import { performance } from 'perf_hooks';
import { canonical } from '../../shared/canonical';
import { parseHandoffPolicyChange, parseHandoffPolicyIntent, policyProjectId,
  type HandoffPolicyChange, type HandoffPolicyIntent, type HandoffPolicyOutcome, type HandoffPolicyView } from '../../shared/remote-handoff-policy';
import type { SettingsCommitPrecondition } from './settings-store';

export class HandoffPolicyError extends Error {
  constructor(readonly code: string, readonly status = 409) { super(code); }
}
export interface HandoffPolicySnapshot {
  view: Omit<HandoffPolicyView, 'intent'>;
  revision: string;
  /** Native adapter's opaque original target/publication witness. */
  original: unknown;
}
export interface HandoffPolicyHost {
  read(projectId: string): Promise<HandoffPolicySnapshot>;
  prepare(original: HandoffPolicySnapshot): Promise<void>;
  check(original: HandoffPolicySnapshot): void;
  commit(original: HandoffPolicySnapshot, change: HandoffPolicyChange, fence: SettingsCommitPrecondition): Promise<void>;
}
interface Entry { owner: string; original: HandoffPolicySnapshot; expires: number; hash?: string; outcome?: HandoffPolicyOutcome; finished?: number }
const ADMISSION_MS = 5 * 60_000, RECEIPT_MS = 15 * 60_000, MAX_ENTRIES = 128;
/** A read issues a single-use, owner-bound save intent. Unknown/status never submits. */
export class RemoteHandoffPolicy {
  readonly epoch = randomUUID();
  private readonly entries = new Map<string, Entry>();
  private wallAt: number;
  private elapsedAt: number;
  constructor(private readonly host: HandoffPolicyHost, private readonly wall = Date.now, private readonly elapsed = () => performance.now()) {
    this.wallAt = wall(); this.elapsedAt = elapsed();
  }
  private now() {
    const elapsed = this.elapsed();
    this.wallAt = Math.max(this.wall(), this.wallAt + Math.max(0, elapsed - this.elapsedAt));
    this.elapsedAt = Math.max(this.elapsedAt, elapsed); return this.wallAt;
  }
  private prune() {
    const now = this.now();
    for (const [id, row] of this.entries) if (row.finished !== undefined ? now >= row.finished + RECEIPT_MS : !row.outcome && now >= row.expires) this.entries.delete(id);
  }
  async read(owner: string, rawId: unknown, current: () => void): Promise<HandoffPolicyView> {
    current(); const projectId = policyProjectId(rawId);
    const original = await this.host.read(projectId); current(); this.host.check(original);
    if (original.view.projectId !== projectId) throw new HandoffPolicyError('handoff_policy_target_changed');
    this.prune(); if (this.entries.size >= MAX_ENTRIES) throw new HandoffPolicyError('handoff_policy_busy', 429);
    const id = randomUUID();
    this.entries.set(id, { owner, original, expires: this.now() + ADMISSION_MS });
    return structuredClone({ ...original.view, intent: { epoch: this.epoch, id } });
  }
  private entry(owner: string, raw: unknown): Entry | undefined {
    const intent = parseHandoffPolicyIntent(raw); this.prune();
    if (intent.epoch !== this.epoch) return undefined;
    const row = this.entries.get(intent.id);
    if (row && row.owner !== owner) throw new HandoffPolicyError('handoff_policy_authorization_changed', 403);
    return row;
  }
  status(owner: string, intent: HandoffPolicyIntent, current: () => void): HandoffPolicyOutcome {
    current(); const row = this.entry(owner, intent); current();
    return structuredClone(row?.outcome ?? { state: 'unknown' });
  }
  async submit(owner: string, intent: HandoffPolicyIntent, raw: unknown, current: () => void): Promise<HandoffPolicyOutcome> {
    current(); const change = parseHandoffPolicyChange(raw), row = this.entry(owner, intent);
    if (!row) return { state: 'unknown' };
    const hash = canonical(change);
    if (row.hash !== undefined && row.hash !== hash) throw new HandoffPolicyError('handoff_policy_intent_conflict');
    if (row.outcome) { current(); return structuredClone(row.outcome); }
    // Reserve before discovery or durable audit; duplicate requests cannot repeat either.
    row.hash = hash; row.outcome = { state: 'pending' };
    let entered = false;
    const check = () => {
      current();
      if (this.now() >= row.expires) throw new HandoffPolicyError('handoff_policy_review_expired');
      this.host.check(row.original);
    };
    try {
      const fence: SettingsCommitPrecondition = {
        prepare: async () => { check(); await this.host.prepare(row.original); check(); }, check,
      };
      await fence.prepare(); check(); entered = true;
      await this.host.commit(row.original, change, fence);
      row.outcome = { state: 'completed' };
    } catch (error) {
      // telemetry-exempt: public disposition only; OS paths and audit details stay private.
      row.outcome = entered ? { state: 'unknown' } : { state: 'refused', notDispatched: true,
        code: error instanceof HandoffPolicyError ? error.code : 'handoff_policy_not_dispatched' };
    } finally { row.finished = this.now(); }
    current(); return structuredClone(row.outcome);
  }
}
