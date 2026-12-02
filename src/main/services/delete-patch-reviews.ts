/** Human reviewed-command admission. Main-owned host adapters supply execution; no route/capability is registered here. */
import { createHash, randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { DeleteAgentsReview } from '../../shared/delete-agents';
import { deletePatchReviewCanonical, type DeletePatchPreview, type DeletePatchSelection, type DeletePatchSubmit, type DeletePatchOutcome, type DeletePatchRetainedOutput, type DeletePatchOutputSummary } from '../../shared/delete-patch-command';
import { DELETE_PATCH_LIMITS, type PatchArtifactOwner } from './delete-patch-artifacts';
import { PatchPreparationError, DELETE_PATCH_PREPARATION_LIMITS } from './delete-patch-preparation';
import { canonical } from '../../shared/canonical';

export interface HumanPatchReviewCaller {
  owner: PatchArtifactOwner;
  /** Main-captured original pairing/host lifetime, independent of a healthy preview HTTP response closing. */
  current(): void;
}
/** Main-private execution admission; never serialized or supplied by a controller. */
export interface AdmittedPatchReviewCaller extends HumanPatchReviewCaller { checkReviewAdmission(): void; admitFirstEffect(): void }
export const DELETE_PATCH_TRANSACTION_MS = DELETE_PATCH_PREPARATION_LIMITS.transactionMs;
interface RetainedBatch {
  artifacts: DeletePatchRetainedOutput[];
  assertBeforeFirstEffect(): Promise<void>;
  assertBeforeFirstEffectSync(): void;
}
interface PreparedBatch {
  summary: DeletePatchOutputSummary[];
  dispose(): void;
  retain(reviewedDigest: string): Promise<RetainedBatch>;
  /** Read-only original-intent disposition; never prepare/retain/execute from this port. */
  reconcile?(): Promise<DeletePatchOutcome | undefined>;
}
interface Ports {
  epoch(): string;
  prepare(selection: DeletePatchSelection, original: HumanPatchReviewCaller, commandId: string): Promise<{ review: DeleteAgentsReview; batch: PreparedBatch }>;
  /** Main-owned execution adapter, reached once only after exact review and all-target retention. */
  complete(selection: DeletePatchSelection, retained: RetainedBatch, original: AdmittedPatchReviewCaller): Promise<Omit<DeletePatchOutcome, 'artifacts'>>;
  monotonicNow?(): number;
  wallNow?(): number;
}
interface Entry {
  key: string; preview: DeletePatchPreview; digest: string; batch: PreparedBatch; caller: HumanPatchReviewCaller;
  deadline: number; receiptDeadline?: number; used: boolean; pending: boolean; outcome?: DeletePatchOutcome;
  retained?: DeletePatchRetainedOutput[];
}
export class DeletePatchReviewError extends Error {
  constructor(readonly code: string) { super(code); }
}
const fail = (code: string): never => { throw new DeletePatchReviewError(code); };
const ownerKey = (owner: PatchArtifactOwner) => JSON.stringify([owner.host, owner.requester, owner.pairing]);
const sameSelection = (a: DeletePatchSelection, b: DeletePatchSelection) =>
  a.projectId === b.projectId && a.agentId === b.agentId && a.helpers === b.helpers && a.force === b.force;
const validSelection = (s: DeletePatchSelection) => !!s && [s.projectId, s.agentId].every(x => typeof x === 'string' && x.length > 0 && x.length <= 256)
  && ['dispose', 'keep'].includes(s.helpers) && typeof s.force === 'boolean';

/** Review is read/prepare only. A separate human submission consumes one exact command identity before retention. */
export class DeletePatchReviews {
  private readonly entries = new Map<string, Entry>();
  private readonly admitted = new Set<string>();
  constructor(private readonly ports: Ports) {}
  private now() { return this.ports.monotonicNow?.() ?? performance.now(); }
  private current(entry: Entry, caller: HumanPatchReviewCaller) {
    caller.current(); entry.caller.current();
    if (entry.key !== ownerKey(caller.owner) || entry.preview.epoch !== this.ports.epoch()) fail('delete_patch_original_scope_retired');
  }
  private response(entry: Entry): DeletePatchPreview {
    // Reproject the original deadline, never the stored response budget or wall clock.
    const remainingMs = Math.min(entry.preview.remainingMs ?? 300_000, Math.max(0, Math.floor(entry.deadline - this.now())));
    entry.preview.remainingMs = remainingMs;
    if (!remainingMs) fail('delete_patch_review_expired');
    return { ...structuredClone(entry.preview), remainingMs };
  }
  private entryKey(caller: HumanPatchReviewCaller, commandId: string) { return JSON.stringify([this.ports.epoch(), ownerKey(caller.owner), commandId]); }
  private sweep() {
    for (const [id, entry] of this.entries) if (!entry.pending && (entry.receiptDeadline ?? entry.deadline) <= this.now()) { entry.batch.dispose(); this.entries.delete(id); }
  }
  async prepare(caller: HumanPatchReviewCaller, selection: DeletePatchSelection, commandId: string): Promise<DeletePatchPreview> {
    caller.current(); this.sweep();
    if (!validSelection(selection) || typeof commandId !== 'string' || !commandId || commandId.length > 128
      || !caller.owner || !Object.values(caller.owner).every(x => typeof x === 'string' && x.length > 0 && x.length <= 256)) fail('invalid_delete_patch_review');
    const epoch = this.ports.epoch(), key = ownerKey(caller.owner), admission = JSON.stringify([epoch, key, commandId]);
    if (this.admitted.has(admission)) fail('delete_patch_intent_status_only');
    if (this.entries.size >= 32 || this.admitted.size >= 128) fail('delete_patch_review_capacity');
    this.admitted.add(admission); // Reserve before any async source lookup; failures need a distinct explicit intent.
    const original = { owner: { host: caller.owner.host, requester: caller.owner.requester, pairing: caller.owner.pairing }, current: caller.current.bind(caller) }, selected = { ...selection };
    const deadline = this.now() + 5 * 60_000;
    const { review, batch } = await this.ports.prepare(selected, original, commandId);
    try {
      original.current();
      if (this.ports.epoch() !== epoch || this.now() >= deadline) fail('delete_patch_review_expired');
      const preview: DeletePatchPreview = { version: 1, reviewId: randomUUID(), commandId, epoch,
        expiresAt: (this.ports.wallNow?.() ?? Date.now()) + Math.max(0, deadline - this.now()),
        selection: selected, deleteReview: structuredClone(review), outputs: structuredClone(batch.summary) };
      const canonical = deletePatchReviewCanonical(preview);
      const row = preview.deleteReview.items[0];
      const affected = [row.target!.agentId, ...(row.helpers === 'dispose' ? row.helperTargets.map(target => target.agentId) : [])];
      const rootOutput = preview.outputs.find(output => output.target.agentId === selected.agentId);
      if (!preview.outputs.length || preview.outputs.length > DELETE_PATCH_PREPARATION_LIMITS.targets
        || new Set(affected).size !== affected.length || preview.outputs.length !== affected.length
        || affected.some(id => preview.outputs.filter(output => output.target.agentId === id).length !== 1)
        || rootOutput?.target.projectId !== selected.projectId
        || preview.outputs.some(output => !/^[a-f0-9]{64}$/.test(output.sourceVersion) || !/^[a-f0-9]{40}$/.test(output.base) || !/^[a-f0-9]{40}$/.test(output.head)
          || output.plain.scope !== 'base-to-working' || !/^[a-f0-9]{64}$/.test(output.exact.sha256) || !/^[a-f0-9]{64}$/.test(output.plain.sha256)
          || !Number.isSafeInteger(output.exact.bytes) || output.exact.bytes <= 0 || !Number.isSafeInteger(output.plain.bytes) || output.plain.bytes <= 0 || output.plain.bytes > 8 * 1024 ** 2)
        || preview.outputs.reduce((sum, output) => sum + output.exact.bytes + output.plain.bytes, 0) > DELETE_PATCH_PREPARATION_LIMITS.bytes) fail('delete_patch_outputs_unavailable');
      const digest = createHash('sha256').update(canonical).digest('hex');
      const entry = { key, preview, digest, batch, caller: original, deadline, used: false, pending: false };
      this.entries.set(admission, entry);
      return this.response(entry);
    } catch (error) { batch.dispose(); throw error; }
  }
  preview(caller: HumanPatchReviewCaller, commandId: string): DeletePatchPreview {
    this.sweep(); const entry = this.entries.get(this.entryKey(caller, commandId));
    if (!entry) fail('delete_patch_review_unknown');
    this.current(entry, caller);
    if (entry.used) fail('delete_patch_intent_status_only');
    return this.response(entry);
  }
  async submit(caller: HumanPatchReviewCaller, commandId: string, input: DeletePatchSubmit): Promise<DeletePatchOutcome> {
    caller.current(); this.sweep(); const entry = this.entries.get(this.entryKey(caller, commandId));
    if (!entry) fail('delete_patch_review_unknown');
    this.current(entry, caller);
    if (entry.used) fail('delete_patch_intent_status_only');
    if (this.now() >= entry.deadline || input?.reviewId !== entry.preview.reviewId || input.reviewedDigest !== entry.digest || !sameSelection(input, entry.preview.selection)) fail('delete_patch_review_mismatch');
    entry.used = true; entry.pending = true; // A lost result can only be observed by this command ID.
    let transactionDeadline: number | undefined;
    const current = () => {
      this.current(entry, caller); if (!entry.pending) fail('delete_patch_task_retired');
    };
    // Time bounds admit new stops/targets; they cannot interrupt observation,
    // branch disposition or membership settlement of an admitted target.
    const checkReviewAdmission = () => {
      current();
      if (transactionDeadline === undefined ? this.now() >= entry.deadline : this.now() >= transactionDeadline) {
        fail(transactionDeadline === undefined ? 'delete_patch_review_expired' : 'delete_patch_transaction_expired');
      }
    };
    const original: AdmittedPatchReviewCaller = { owner: { ...entry.caller.owner }, current, checkReviewAdmission,
      admitFirstEffect: () => {
        checkReviewAdmission(); if (transactionDeadline !== undefined) return;
        transactionDeadline = this.now() + DELETE_PATCH_TRANSACTION_MS;
      },
    };
    let artifacts: DeletePatchRetainedOutput[] = [], started = false;
    try {
      const retained = await entry.batch.retain(entry.digest); artifacts = structuredClone(retained.artifacts); original.current();
      if (this.now() >= entry.deadline) fail('delete_patch_review_expired');
      const expected = entry.preview.outputs.flatMap(output => [
        { format: 'exact-restore', target: output.target, bytes: output.exact.bytes, sha256: output.exact.sha256 },
        { format: 'plain-patch', target: output.target, bytes: output.plain.bytes, sha256: output.plain.sha256 },
      ]);
      if (artifacts.length !== expected.length || new Set(artifacts.map(item => item.artifact.id)).size !== artifacts.length || expected.some(wanted => !artifacts.some(item =>
        item.format === wanted.format && item.target.projectId === wanted.target.projectId && item.target.agentId === wanted.target.agentId
        && item.artifact.bytes === wanted.bytes && item.artifact.sha256 === wanted.sha256))) fail('delete_patch_outputs_unavailable');
      entry.retained = structuredClone(artifacts);
      await retained.assertBeforeFirstEffect(); original.current(); retained.assertBeforeFirstEffectSync(); original.current();
      original.checkReviewAdmission(); started = true;
      const observed = await this.ports.complete({ ...entry.preview.selection }, retained, original);
      entry.outcome = structuredClone({ ...observed, artifacts });
      this.current(entry, caller); return structuredClone(entry.outcome);
    } catch (error) {
      // The model cannot infer an effect's disposition from a rejected/lost reply. Never call complete again.
      if (error instanceof PatchPreparationError) artifacts = structuredClone([...error.retained]);
      entry.outcome ??= { state: started ? 'unknown' : 'refused', artifacts, reason: started ? 'delete_patch_disposition_unknown' : 'delete_patch_preparation_refused' };
      throw error;
    } finally {
      if (entry.outcome?.artifacts.length) entry.receiptDeadline = this.now() + DELETE_PATCH_LIMITS.ttlMs;
      entry.pending = false; entry.batch.dispose();
    }
  }
  status(caller: HumanPatchReviewCaller, commandId: string): DeletePatchOutcome {
    caller.current(); this.sweep(); const entry = this.entries.get(this.entryKey(caller, commandId));
    if (!entry) return { state: 'unknown', artifacts: [], reason: 'delete_patch_review_unknown_or_expired' };
    this.current(entry, caller);
    return structuredClone(entry.outcome ?? { state: 'unknown', artifacts: [], reason: entry.used ? 'delete_patch_disposition_pending' : 'delete_patch_not_submitted' });
  }
  /** GET-only reconciliation, including unknown results. A new reviewed command is always a distinct explicit intent. */
  async reconcile(caller: HumanPatchReviewCaller, commandId: string): Promise<DeletePatchOutcome> {
    caller.current(); this.sweep(); const key = this.entryKey(caller, commandId), entry = this.entries.get(key);
    if (!entry) return { state: 'unknown', artifacts: [], reason: 'delete_patch_review_unknown_or_expired' };
    this.current(entry, caller);
    if (!entry.used || !entry.batch.reconcile) return this.status(caller, commandId);
    try {
      const observed = await entry.batch.reconcile(); this.current(entry, caller); this.sweep();
      if (this.entries.get(key) !== entry) return { state: 'unknown', artifacts: [], reason: 'delete_patch_review_unknown_or_expired' };
      if (!observed) return this.status(caller, commandId);
      const refs = entry.retained ?? entry.outcome?.artifacts ?? [];
      const identity = (item: DeletePatchRetainedOutput) => canonical([item.target, item.format, item.artifact]);
      if (observed.artifacts.length !== refs.length || new Set(observed.artifacts.map(identity)).size !== refs.length
        || observed.artifacts.some(item => !refs.some(original => identity(original) === identity(item)))) fail('delete_patch_status_reference_mismatch');
      const artifacts = refs.map(item => {
        const state = observed.artifacts.find(value => identity(value) === identity(item))!.availability;
        return { ...structuredClone(item), ...(['available', 'expired', 'unknown'].includes(state ?? '') && { availability: state }) };
      });
      const result: DeletePatchOutcome = { ...structuredClone(observed), artifacts };
      this.current(entry, caller); return result;
    } catch {
      this.current(entry, caller); this.sweep();
      if (this.entries.get(key) !== entry) return { state: 'unknown', artifacts: [], reason: 'delete_patch_review_unknown_or_expired' };
      return { ...structuredClone(entry.outcome ?? { artifacts: entry.retained ?? [] }), state: 'unknown', reason: 'delete_patch_status_unavailable' };
    }
  }
}
