/** Main-only preservation preparation. It contains no approval, delete, stop, route or capability writer. */
import { createHash } from 'node:crypto';
import * as path from 'node:path';
import * as fs from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { resolveRealPath } from './path-sandbox';
import { generateDeletePatch } from './delete-patch-generator';
import { DELETE_PATCH_LIMITS, type DeletePatchArtifacts, type PatchArtifactOwner, type PatchArtifactReference } from './delete-patch-artifacts';

export const DELETE_PATCH_PREPARATION_LIMITS = { targets: 8, bytes: 64 * 1024 ** 2, lifetimeMs: 5 * 60 * 1000, transactionMs: 5 * 60 * 1000, usedIntents: 64 } as const;
export interface PatchTargetRef { projectId: string; agentId: string }
/** Resolver must derive this from actual host registration, never a renderer's asserted root/current function. */
export interface RegisteredPatchTarget {
  root: string; base: string; registration: string;
  expectedHead?: string;
  expectedSourceVersion?: string;
  /** Original pre-effect review witness. Never replace it after an owned removal. */
  assertReviewCurrent?(): void;
  /** Original registration/incarnation lifetime, including same-id replacement. */
  current(): void;
}
export interface RetainedTargetPatch { format: 'exact-restore' | 'plain-patch'; target: PatchTargetRef; artifact: PatchArtifactReference }
export class PatchPreparationError extends Error {
  constructor(readonly code: string, readonly retained: readonly RetainedTargetPatch[] = []) { super(code); }
}
interface Ports {
  resolve(target: PatchTargetRef): Promise<RegisteredPatchTarget | undefined>;
  store: Pick<DeletePatchArtifacts, 'publish' | 'status' | 'assertAvailable'>;
  artifactRoot: string;
  monotonicNow?(): number;
  /** Inert capacity/fault fixtures only; production uses the independently replayed producer. */
  generate?: typeof generateDeletePatch;
}
interface OriginalIntent { owner: PatchArtifactOwner; epoch: string; id: string; current(): void }
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const key = (target: PatchTargetRef) => JSON.stringify([target.projectId, target.agentId]);
const under = (child: string, parent: string) => child === parent || child.startsWith(parent + path.sep);
type Generated = Awaited<ReturnType<typeof generateDeletePatch>>;
interface PreparedRow { target: PatchTargetRef; registered: RegisteredPatchTarget; root: string; generated: Generated }

/** One bounded active batch, including its wait for human review and eventual effect integration. */
export class DeletePatchPreparation {
  private active?: symbol;
  private readonly used = new Set<string>();
  constructor(private readonly ports: Ports) {}

  async prepare(targets: readonly PatchTargetRef[], original: OriginalIntent) {
    original.current();
    const validId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 256;
    if (!original.owner || ![original.owner.host, original.owner.requester, original.owner.pairing, original.epoch, original.id].every(validId)
      || !Array.isArray(targets) || !targets.length || targets.length > Math.min(DELETE_PATCH_PREPARATION_LIMITS.targets, Math.floor(DELETE_PATCH_LIMITS.artifacts / 2))
      || targets.some(t => !t || !validId(t.projectId) || !validId(t.agentId)) || new Set(targets.map(key)).size !== targets.length) throw new PatchPreparationError('patch_plan_invalid');
    const selected = targets.map(target => ({ projectId: target.projectId, agentId: target.agentId }));
    const intent = { owner: { ...original.owner }, epoch: original.epoch, id: original.id, current: original.current.bind(original) };
    const intentKey = digest(JSON.stringify([intent.owner.host, intent.owner.requester, intent.owner.pairing, intent.epoch, intent.id]));
    if (this.used.has(intentKey)) throw new PatchPreparationError('patch_intent_status_only');
    if (this.active) throw new PatchPreparationError('patch_preparation_busy');
    if (this.used.size >= DELETE_PATCH_PREPARATION_LIMITS.usedIntents) throw new PatchPreparationError('patch_preparation_intent_capacity');
    this.used.add(intentKey);
    const token = Symbol('patch-preparation'); this.active = token;
    const now = () => this.ports.monotonicNow?.() ?? performance.now();
    const started = now();
    let deadline = started + DELETE_PATCH_PREPARATION_LIMITS.lifetimeMs, executionAdmitted = false;
    const rows: PreparedRow[] = [], retained: RetainedTargetPatch[] = [];
    let bytes = 0, released = false, retentionStarted = false, executing = false, disposalPending = false;
    const dispose = () => {
      if (executing) { disposalPending = true; clearTimeout(timer); return; }
      released = true; clearTimeout(timer);
      for (const row of rows) { row.generated.bytes.fill(0); row.generated.plainPatch.bytes.fill(0); }
      rows.length = 0;
      if (this.active === token) this.active = undefined;
    };
    const check = () => {
      const elapsed = (this.ports.monotonicNow?.() ?? performance.now()) - started;
      if (released || this.active !== token || elapsed < 0 || !executionAdmitted && started + elapsed >= deadline) throw new PatchPreparationError('patch_preparation_expired');
      intent.current();
      for (const row of rows) row.registered.current();
    };
    let timer = setTimeout(dispose, DELETE_PATCH_PREPARATION_LIMITS.lifetimeMs); timer.unref();
    const sourceCheckSync = () => {
      check();
      for (const row of rows) {
        row.generated.assertCurrentSync();
        const result: unknown = row.registered.assertReviewCurrent?.();
        if (result && typeof (result as { then?: unknown }).then === 'function') {
          void Promise.resolve(result).catch(() => {}); // telemetry-exempt: an async callback is not a final no-await review witness.
          throw new PatchPreparationError('patch_review_fence_async');
        }
      }
      check();
    };
    const sourceCheck = async () => {
      check();
      for (const row of rows) {
        const fresh = await this.ports.resolve(row.target); check();
        if (!fresh || fresh.root !== row.registered.root || fresh.base !== row.registered.base || fresh.registration !== row.registered.registration
          || fresh.expectedHead !== row.registered.expectedHead || fresh.expectedSourceVersion !== row.registered.expectedSourceVersion) throw new PatchPreparationError('patch_registered_target_changed');
        fresh.current(); await row.generated.assertCurrent(); check();
      }
      sourceCheckSync(); // Recheck every source after the final asynchronous target/read lookup.
    };
    const retainedCheckSync = () => {
      sourceCheckSync();
      for (const item of retained) this.ports.store.assertAvailable(intent.owner, item.artifact, check);
      check();
    };
    const retainedCheck = async () => {
      await sourceCheck();
      for (const item of retained) {
        const status = await this.ports.store.status(intent.owner, item.artifact.id, check); check();
        if (status.state !== 'available' || JSON.stringify(status.artifact) !== JSON.stringify(item.artifact)) throw new PatchPreparationError('patch_retained_artifact_unavailable');
      }
      retainedCheckSync();
    };
    try {
      const artifactRoot = await resolveRealPath(this.ports.artifactRoot); check();
      for (const input of selected) {
        const target = { projectId: input.projectId, agentId: input.agentId };
        const resolved = await this.ports.resolve(target); check();
        if (!resolved || !path.isAbsolute(resolved.root) || !/^[a-f0-9]{40}$/.test(resolved.base) || !/^[a-f0-9]{64}$/.test(resolved.registration)) throw new PatchPreparationError('patch_registered_target_unsupported');
        const registered: RegisteredPatchTarget = { root: resolved.root, base: resolved.base, registration: resolved.registration, current: resolved.current.bind(resolved),
          expectedHead: resolved.expectedHead, expectedSourceVersion: resolved.expectedSourceVersion, assertReviewCurrent: resolved.assertReviewCurrent?.bind(resolved) };
        registered.current();
        const root = await fs.realpath(registered.root); check(); registered.current();
        if (under(artifactRoot, root) || under(root, artifactRoot) || rows.some(row => under(root, row.root) || under(row.root, root))) throw new PatchPreparationError('patch_storage_or_targets_overlap');
        const generated = await (this.ports.generate ?? generateDeletePatch)(root, () => { check(); registered.current(); }, registered.base); check(); registered.current();
        const total = generated.bytes.length + generated.plainPatch.bytes.length;
        if (registered.expectedHead !== undefined && generated.head !== registered.expectedHead
          || registered.expectedSourceVersion !== undefined && generated.version !== registered.expectedSourceVersion) {
          generated.bytes.fill(0); generated.plainPatch.bytes.fill(0); throw new PatchPreparationError('patch_review_source_changed');
        }
        if (!generated.bytes.length || !generated.plainPatch.bytes.length || generated.roundTrip.sha256 !== digest(generated.bytes)
          || generated.plainPatch.sha256 !== digest(generated.plainPatch.bytes) || generated.plainPatch.base !== registered.base
          || generated.plainPatch.scope !== 'base-to-working' || bytes + total > DELETE_PATCH_PREPARATION_LIMITS.bytes) {
          generated.bytes.fill(0); generated.plainPatch.bytes.fill(0); throw new PatchPreparationError('patch_plan_bytes_exceeded_or_unverified');
        }
        bytes += total; rows.push({ target, registered, root, generated });
      }
      await sourceCheck();
      const summary = rows.map(row => ({ target: { ...row.target }, sourceVersion: row.generated.version,
        base: row.generated.roundTrip.base, head: row.generated.head, exact: { bytes: row.generated.bytes.length, sha256: row.generated.roundTrip.sha256 },
        plain: { bytes: row.generated.plainPatch.bytes.length, sha256: row.generated.plainPatch.sha256, scope: row.generated.plainPatch.scope } }));
      return {
        summary, dispose,
        /** Keep timer cleanup out of an active stop/target's settlement. Authority still fences every call. */
        holdExecution() {
          check(); if (executing) throw new PatchPreparationError('patch_execution_already_held'); executing = true;
          let held = true;
          return () => { if (!held) return; held = false; executing = false; if (disposalPending) dispose(); };
        },
        /** One fixed execution budget replaces the preparation budget only at the first effect. */
        beginExecution() {
          check(); if (executionAdmitted) return; executionAdmitted = true;
          deadline = now() + DELETE_PATCH_PREPARATION_LIMITS.transactionMs;
          clearTimeout(timer); timer = setTimeout(dispose, DELETE_PATCH_PREPARATION_LIMITS.transactionMs); timer.unref();
        },
        /** Storage preparation only. The caller still needs the real host human review/answer and effect gates. */
        retain: async (reviewedDigest: string) => {
          if (retentionStarted) throw new PatchPreparationError('patch_retention_status_only', [...retained]);
          retentionStarted = true;
          try {
            check();
            if (!/^[a-f0-9]{64}$/.test(reviewedDigest)) throw new PatchPreparationError('patch_review_digest_invalid');
            await sourceCheck();
            for (const row of rows) {
              const outputs = [
                { format: 'exact-restore' as const, data: row.generated.bytes, sha256: row.generated.roundTrip.sha256 },
                { format: 'plain-patch' as const, data: row.generated.plainPatch.bytes, sha256: row.generated.plainPatch.sha256 },
              ];
              for (const output of outputs) {
                const artifact = await this.ports.store.publish(intent.owner, {
                  operationEpoch: intent.epoch, intentId: digest(JSON.stringify([intent.id, row.target.projectId, row.target.agentId, output.format])),
                  reviewedDigest, worktreeVersion: row.generated.version, output: { format: output.format, target: { ...row.target } },
                }, output.data, check);
                check();
                if (artifact.sha256 !== output.sha256 || artifact.bytes !== output.data.length) throw new PatchPreparationError('patch_retained_bytes_mismatch');
                retained.push({ format: output.format, target: { ...row.target }, artifact: { ...artifact } });
              }
            }
            // Availability/expiry is independent from deletion, including between awaited status replies.
            await retainedCheck();
            return { artifacts: structuredClone(retained), dispose, assertBeforeFirstEffect: retainedCheck, assertBeforeFirstEffectSync: retainedCheckSync };
          } catch (error) {
            const available = structuredClone(retained); dispose();
            throw new PatchPreparationError(error instanceof Error ? error.message : 'patch_retention_failed', available);
          }
        },
      };
    } catch (error) { dispose(); throw error; }
  }
}
