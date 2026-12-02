/** Main-private observation/reconciliation only. This module contains no native execution or effect permit. */
import { isAbsolute } from 'node:path';
import { canonical } from '../../shared/canonical';
import type { DeletePatchOutputSummary, DeletePatchRetainedOutput, DeletePatchTargetOutcome } from '../../shared/delete-patch-command';
import type { OriginalPatchRemovalTarget, PatchMembershipTarget, PatchRemovalProgressReceipt } from './delete-patch-removal';
import { DELETE_PATCH_LIMITS, type DeletePatchArtifacts, type PatchArtifactOwner } from './delete-patch-artifacts';
import type { PatchScopedPublication } from './delete-patch-native-metadata';

export interface PatchOutcomeTarget {
  target: { projectId: string; agentId: string };
  original: Readonly<OriginalPatchRemovalTarget>;
  /** Host-built intended metadata scope, including cross-project helper release. */
  membership: readonly PatchMembershipTarget[];
}
interface OriginalIntent {
  owner: PatchArtifactOwner; epoch: string; id: string;
  /** Original owner/host read lifetime. The retained guards separately enforce active mutation admission. */
  current(): void;
}
interface RetainedBatch {
  artifacts: DeletePatchRetainedOutput[];
  assertBeforeFirstEffect(): Promise<void>;
  assertBeforeFirstEffectSync(): void;
}
export type PatchMembershipObservation = 'observed' | 'pending' | 'conflict' | 'unknown';
interface ReadPorts {
  store: Pick<DeletePatchArtifacts, 'status' | 'assertAvailable'>;
  /** Read both intended live/cache and persisted state; never flush, repair or mutate. */
  membership(target: Readonly<PatchOutcomeTarget>, current: () => void, observations: readonly PatchRemovalProgressReceipt[]): Promise<{ state: PatchMembershipObservation; check(): void }>;
  /** Original-intent publication evidence only; never invokes a writer or captures new cache/primary authority. */
  publications?(target: Readonly<PatchOutcomeTarget>): readonly PatchScopedPublication[];
}
export type PatchTargetDisposition = DeletePatchTargetOutcome;
export interface PatchBatchDisposition {
  state: 'refused' | 'completed' | 'partial' | 'unknown';
  targets: PatchTargetDisposition[];
  /** Availability is independent of deletion and never implies a controller Save. */
  artifacts: Array<DeletePatchRetainedOutput & { availability: 'available' | 'expired' | 'unknown' }>;
}
const key = (target: PatchOutcomeTarget['target']) => canonical([target.projectId, target.agentId]);
const scopeKey = (target: PatchMembershipTarget) => canonical([target.projectPath, [...target.agentIds].sort()]);
const validString = (value: unknown, max = 256): value is string => typeof value === 'string' && value.length > 0 && value.length <= max;
const fail = (): never => { throw new Error('patch_outcome_original_plan_mismatch'); };
function synchronous(check: () => unknown): void {
  const result = check();
  if (result && typeof (result as { then?: unknown }).then === 'function') {
    void Promise.resolve(result).catch(() => {}); // telemetry-exempt: a wrongly async proof cannot become a final synchronous witness.
    throw new Error('patch_outcome_async_check_refused');
  }
}
const keptReasons = new Set([
  'Clubhouse did not create it', 'its recorded start commit is not a commit id',
  'its recorded start commit could not be verified', 'it has moved since the agent was created',
  'original authority changed before branch deletion', 'git refused (checked out, or unmerged)',
]);

/** Each original command owns its own ledger; no shared cache can adopt a later intent. */
export class DeletePatchOutcomes {
  private readonly reports = new Map<string, PatchRemovalProgressReceipt>();
  private nativeSettled = false;
  private revision = 0;
  private reads: Promise<void> = Promise.resolve();
  private constructor(private readonly targets: PatchOutcomeTarget[], private readonly artifacts: DeletePatchRetainedOutput[],
    private readonly original: OriginalIntent, private readonly ports: ReadPorts) {}

  /** All dual outputs must be retained and guarded before even creating the observation sink. */
  static async prepare(targets: readonly PatchOutcomeTarget[], summaries: readonly DeletePatchOutputSummary[], retained: RetainedBatch,
    caller: OriginalIntent, ports: ReadPorts): Promise<DeletePatchOutcomes> {
    const capturedCurrent = caller.current.bind(caller), current = () => synchronous(capturedCurrent);
    current();
    const original = { owner: { ...caller.owner }, epoch: caller.epoch, id: caller.id, current };
    const plan = structuredClone(targets) as PatchOutcomeTarget[], outputs = structuredClone(retained.artifacts);
    const reads = { store: { status: ports.store.status.bind(ports.store), assertAvailable: ports.store.assertAvailable.bind(ports.store) }, membership: ports.membership.bind(ports), publications: ports.publications?.bind(ports) };
    const guards = { prepare: retained.assertBeforeFirstEffect.bind(retained), check: retained.assertBeforeFirstEffectSync.bind(retained) };
    if (!plan.length || plan.length > 8 || summaries.length !== plan.length || outputs.length !== plan.length * 2
      || ![original.owner.host, original.owner.requester, original.owner.pairing, original.epoch, original.id].every(v => validString(v))
      || new Set(plan.map(t => key(t.target))).size !== plan.length || new Set(outputs.map(o => o.artifact.id)).size !== outputs.length
      || outputs.reduce((bytes, output) => bytes + output.artifact.bytes, 0) > 64 * 1024 ** 2
      || Buffer.byteLength(canonical([plan, summaries, outputs])) > 64 * 1024) fail();
    for (const item of plan) {
      const source = item.original, summary = summaries.find(s => key(s.target) === key(item.target));
      if (!validString(item.target.projectId) || !validString(item.target.agentId) || source.agentId !== item.target.agentId
        || !isAbsolute(source.projectPath) || !isAbsolute(source.path) || !validString(source.createdAt)
        || !/^[a-f0-9]{64}$/.test(source.registration) || !summary || summary.head !== source.head
        || !/^[a-f0-9]{64}$/.test(summary.sourceVersion) || !/^[a-f0-9]{40}$/.test(summary.head)
        || !/^[a-f0-9]{40}$/.test(summary.base) || summary.plain.scope !== 'base-to-working'
        || !item.membership.length || item.membership.length > 8 || new Set(item.membership.map(scopeKey)).size !== item.membership.length
        || item.membership.some(scope => !isAbsolute(scope.projectPath) || !scope.agentIds.length || scope.agentIds.length > 256
          || scope.agentIds.some(id => !validString(id)) || new Set(scope.agentIds).size !== scope.agentIds.length)) fail();
      for (const format of ['exact-restore', 'plain-patch'] as const) {
        const matches = outputs.filter(o => key(o.target) === key(item.target) && o.format === format), expected = format === 'exact-restore' ? summary.exact : summary.plain;
        if (matches.length !== 1 || !validString(matches[0].artifact.id) || !/^[a-f0-9]{64}$/.test(expected.sha256)
          || !Number.isSafeInteger(expected.bytes) || expected.bytes <= 0 || expected.bytes > DELETE_PATCH_LIMITS.artifactBytes
          || format === 'plain-patch' && expected.bytes > 8 * 1024 ** 2 || matches[0].artifact.bytes !== expected.bytes
          || matches[0].artifact.sha256 !== expected.sha256 || !Number.isSafeInteger(matches[0].artifact.expiresAt)) fail();
      }
    }
    await guards.prepare(); original.current();
    for (const item of outputs) {
      const status = await reads.store.status({ ...original.owner }, item.artifact.id, original.current); original.current();
      if (status.state !== 'available' || canonical(status.artifact) !== canonical(item.artifact)) fail();
    }
    synchronous(guards.check); original.current();
    for (const item of outputs) synchronous(() => reads.store.assertAvailable({ ...original.owner }, item.artifact, original.current));
    original.current();
    // The returned sink is NOT a native admission/fence. Execution still needs the existing original-target guards.
    return new DeletePatchOutcomes(plan, outputs, original, reads);
  }

  /** Main-owned native report callback. Observations survive authority loss without authorizing another write. */
  observer(target: PatchOutcomeTarget['target']): (receipt: PatchRemovalProgressReceipt) => void {
    const id = key(target), planned = this.targets.find(t => key(t.target) === id);
    if (!planned) fail();
    return receipt => {
      const copy = structuredClone(receipt), prior = this.reports.get(id), removal = copy.removal;
      if (Buffer.byteLength(canonical(copy)) > 256 * 1024 || canonical(copy.original) !== canonical(planned.original) || !['pending', 'writes_acknowledged'].includes(copy.membership)
        || copy.acknowledged.some(scope => !planned.membership.some(expected => scopeKey(expected) === scopeKey(scope)))
        || new Set(copy.acknowledged.map(scopeKey)).size !== copy.acknowledged.length
        || (copy.membership === 'writes_acknowledged' || copy.acknowledged.length || copy.branch) && removal?.state !== 'observed'
        || copy.branch && (!planned.original.branch || !['removed', 'kept'].includes(copy.branch.status))) fail();
      if (removal && (!['observed', 'already_absent', 'refused', 'partial'].includes(removal.state)
        || ![true, false, null].includes(removal.gone) || removal.effects.length > 2
        || new Set(removal.effects).size !== removal.effects.length || removal.effects.some(effect => effect !== 'git' && effect !== 'folder')
        || removal.effects.length === 2 && canonical(removal.effects) !== canonical(['git', 'folder'])
        || removal.state === 'observed' && (removal.gone !== true || !removal.effects.length)
        || removal.state === 'refused' && removal.effects.length > 0 || removal.state === 'partial' && !removal.effects.length
        || removal.state === 'already_absent' && (removal.gone !== true || removal.effects.length))) fail();
      if (prior && (prior.removal && !removal || prior.removal?.state === 'observed' && canonical(prior.removal) !== canonical(removal)
        || prior.removal?.effects.some((effect, index) => removal?.effects[index] !== effect)
        || prior.membership === 'writes_acknowledged' && copy.membership !== prior.membership
        || prior.acknowledged.some(scope => !copy.acknowledged.some(next => scopeKey(scope) === scopeKey(next)))
        || prior.branch && canonical(prior.branch) !== canonical(copy.branch))) fail();
      if (canonical(prior ?? null) === canonical(copy)) return;
      this.reports.set(id, copy); this.revision++;
    };
  }

  /** A legacy ok/deleted return cannot substitute for the per-target observations. */
  settled(): void { if (!this.nativeSettled) { this.nativeSettled = true; this.revision++; } }
  /** Main-private snapshot only; never expose raw native reasons/paths directly to a controller. */
  observations(): PatchRemovalProgressReceipt[] { return structuredClone([...this.reports.values()]); }

  /** Serialized read-only reconciliation. It never invokes a command, mutation or native retry. */
  reconcile(): Promise<PatchBatchDisposition> {
    const next = this.reads.then(() => this.read());
    this.reads = next.then(() => {}, () => {}); return next;
  }
  private async read(): Promise<PatchBatchDisposition> {
    this.original.current(); const revision = this.revision;
    const reports = new Map([...this.reports].map(([id, report]) => [id, structuredClone(report)]));
    const targets: PatchTargetDisposition[] = [];
    const membershipChecks: Array<{ index: number; check(): void }> = [];
    const publicationChecks: Array<() => void> = [];
    for (const target of this.targets) {
      const report = reports.get(key(target.target)), removal = report?.removal;
      let membership: PatchMembershipObservation = 'pending';
      if (removal?.state === 'observed' && report?.membership === 'writes_acknowledged') {
        try {
          const read = await this.ports.membership(structuredClone(target), this.original.current, structuredClone([...reports.values()])); this.original.current();
          membership = read.state;
          if (membership === 'observed') {
            if (typeof read.check !== 'function') membership = 'unknown';
            else membershipChecks.push({ index: targets.length, check: read.check.bind(read) });
          }
          if (!['observed', 'pending', 'conflict', 'unknown'].includes(membership)) membership = 'unknown';
        } catch { this.original.current(); membership = 'unknown'; } // telemetry-exempt: uncertainty is a public state, private errors stay in main.
      }
      const branch = report?.branch;
      let metadata: PatchScopedPublication[] | undefined;
      if (this.ports.publications) {
        metadata = [];
        try {
          const read = this.ports.publications, raw = read(structuredClone(target));
          if (!Array.isArray(raw) || raw.length > target.membership.length || new Set(raw.map(value => value.scope)).size !== raw.length
            || raw.some(value => !Number.isSafeInteger(value.scope) || value.scope < 0 || value.scope >= target.membership.length
              || !['not_attempted', 'renamed', 'unknown'].includes(value.publication) || !['original', 'observed', 'unknown'].includes(value.disk)
              || !['not_accepted', 'accepted', 'unknown'].includes(value.cache) || !['removed', 'retained'].includes(value.stage))) throw new Error('patch_outcome_invalid_publication');
          metadata = raw.map(value => ({ scope: value.scope, publication: value.publication, disk: value.disk, cache: value.cache, stage: value.stage }));
          const signature = canonical(raw);
          publicationChecks.push(() => { if (canonical(read(structuredClone(target))) !== signature) throw new Error('patch_outcome_publication_changed'); });
        } catch { this.original.current(); } // telemetry-exempt: missing/invalid publication evidence cannot become completion.
      }
      targets.push({ target: { ...target.target }, removal: removal?.state ?? 'not_observed', gone: removal?.gone ?? null,
        effects: [...(removal?.effects ?? [])], membership,
        ...(metadata && { metadata }),
        ...(branch && { branch: { status: branch.status, ...(branch.status === 'kept' && { reason: branch.reason && keptReasons.has(branch.reason) ? branch.reason : 'host_kept_branch' }) } }) });
    }
    const artifacts: PatchBatchDisposition['artifacts'] = [];
    for (const item of this.artifacts) {
      let availability: 'available' | 'expired' | 'unknown' = 'unknown';
      try {
        const result = await this.ports.store.status({ ...this.original.owner }, item.artifact.id, this.original.current); this.original.current();
        if (result.state === 'expired') availability = 'expired';
        if (result.state === 'available' && canonical(result.artifact) === canonical(item.artifact)) availability = 'available';
      } catch { this.original.current(); } // telemetry-exempt: read failure never implies loss, availability or a saved destination.
      artifacts.push({ ...structuredClone(item), availability });
    }
    this.original.current();
    for (const witness of membershipChecks) {
      try { synchronous(witness.check); this.original.current(); }
      catch { this.original.current(); targets[witness.index].membership = 'unknown'; } // telemetry-exempt: stale membership never becomes completion.
    }
    for (const item of artifacts) if (item.availability === 'available') {
      try { synchronous(() => this.ports.store.assertAvailable({ ...this.original.owner }, item.artifact, this.original.current)); }
      catch (error) {
        this.original.current(); item.availability = (error as { code?: unknown })?.code === 'artifact_expired' ? 'expired' : 'unknown';
      } // telemetry-exempt: final synchronous retention recheck withholds stale availability after awaited reads.
    }
    // A late main-private report during any await invalidates this combined read; do not publish an obsolete completion.
    if (revision !== this.revision) throw new Error('patch_outcome_observation_changed');
    for (const check of publicationChecks) { synchronous(check); this.original.current(); }
    if (revision !== this.revision) throw new Error('patch_outcome_observation_changed');
    const all = this.nativeSettled && targets.every((target, index) => target.removal === 'observed' && target.membership === 'observed'
      && (!this.targets[index].original.branch || target.branch !== undefined)
      && (!this.ports.publications || target.metadata?.length === this.targets[index].membership.length
        && target.metadata.every(value => value.publication === 'renamed' && value.disk === 'observed' && value.cache === 'accepted' && value.stage === 'removed')));
    const observed = targets.some(target => target.removal === 'observed');
    const attempted = targets.some(target => target.effects.length > 0);
    const refused = this.nativeSettled && targets.every(target => target.removal === 'refused' || target.removal === 'already_absent');
    return { state: all ? 'completed' : observed ? 'partial' : attempted || !refused ? 'unknown' : 'refused', targets, artifacts };
  }
}
