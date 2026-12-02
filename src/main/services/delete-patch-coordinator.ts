/** Main-private sequencing adapter. No production native executor, route or capability is connected here. */
import { canonical } from '../../shared/canonical';
import type { DurableAgentConfig } from '../../shared/types';
import type { DeletePatchOutputSummary, DeletePatchRetainedOutput } from '../../shared/delete-patch-command';
import type { DeletePatchArtifacts, PatchArtifactOwner } from './delete-patch-artifacts';
import { DeletePatchOutcomes, type PatchOutcomeTarget } from './delete-patch-outcomes';
import { withPatchRemoval, type OriginalPatchRemovalTarget, type PatchMembershipTarget, type PatchRemovalProgressReceipt } from './delete-patch-removal';
import type { PatchScopedPublication } from './delete-patch-native-metadata';

type Ref = PatchOutcomeTarget['target'];
type Reports = readonly PatchRemovalProgressReceipt[];
interface SourceSequence { assertBeforeEffect(original: Readonly<OriginalPatchRemovalTarget>): void; assertRemaining?(): void; dispose(): void }
interface Retained {
  artifacts: DeletePatchRetainedOutput[];
  assertBeforeFirstEffect(): Promise<void>;
  assertBeforeFirstEffectSync(): void;
}
interface OriginalIntent {
  owner: PatchArtifactOwner; epoch: string; id: string;
  /** Original read/publication authority; must outlive the active mutation deadline without adopting a new principal. */
  current(): void;
}
interface Plan {
  removalOrder: readonly Ref[];
  bindPreparedOutputs(summaries: readonly DeletePatchOutputSummary[]): PatchOutcomeTarget[];
  createMembershipReader(summaries: readonly DeletePatchOutputSummary[]): Parameters<typeof DeletePatchOutcomes.prepare>[4]['membership'];
  captureSourceSequence(summaries: readonly DeletePatchOutputSummary[], observations: () => Reports): Promise<SourceSequence>;
}
interface Metadata {
  /** Original pristine cache/primary admission before runtime stops, distinct from later owned transitions. */
  current?(): void;
  holdTarget?(target: Readonly<PatchOutcomeTarget>): () => void;
  beforeEffect(target: Readonly<PatchOutcomeTarget>, observations: Reports): void;
  beforeMembership(target: Readonly<PatchOutcomeTarget>, scope: Readonly<PatchMembershipTarget>, observations: Reports): void;
  beforeBranch?(target: Readonly<PatchOutcomeTarget>, observations: Reports): void;
  commit(target: Readonly<PatchOutcomeTarget>, scope: Readonly<PatchMembershipTarget>, before: readonly DurableAgentConfig[], after: readonly DurableAgentConfig[], observations: Reports): Promise<void>;
  settle(target: Readonly<PatchOutcomeTarget>, observations: Reports): Promise<void>;
  publications?(target: Readonly<PatchOutcomeTarget>): PatchScopedPublication[];
  dispose?(): void;
}
interface Ports {
  store: Pick<DeletePatchArtifacts, 'status' | 'assertAvailable'>;
  /** Original live mutation admission (deadline/task/pairing/host). Never the now-removed source's existence check. */
  current(): void;
  /** Main-owned final admission at the first removal when no stop was needed. */
  beforeFirstEffect?(): void;
  /** Fixed transaction admission for each later target, never its in-flight settlement. */
  beforeTargetEffect?(): void;
  /** Production factory captures original row/cache/primary witnesses only AFTER all-target retention, before native effects. */
  metadata: Metadata | ((originalMutationCurrent: () => void) => Metadata);
  /** Main-owned local lifecycle entry, invoked exactly once per original target. Fixtures must keep effects inert. */
  run(target: Readonly<PatchOutcomeTarget>): Promise<unknown>;
}
const key = (ref: Ref) => canonical([ref.projectId, ref.agentId]);
const equal = (a: unknown, b: unknown) => canonical(a) === canonical(b);
const fail = (): never => { throw new Error('patch_coordinator_original_admission_refused'); };
function synchronous(check: () => unknown): void {
  const result = check();
  if (result && typeof (result as { then?: unknown }).then === 'function') {
    void Promise.resolve(result).catch(() => {}); // telemetry-exempt: async checks cannot authorize a synchronous native effect.
    fail();
  }
}

/**
 * Prepare from the SAME host-built review and retained batch, before the first native observation.
 * Every port is main-owned. Required metadata fences deliberately have no permissive/default implementation.
 */
export async function prepareDeletePatchCoordinator(plan: Plan, rawSummaries: readonly DeletePatchOutputSummary[], rawRetained: Retained,
  rawIntent: OriginalIntent, ports: Ports) {
  const ownerCurrent = rawIntent.current.bind(rawIntent), taskCurrent = ports.current.bind(ports);
  const intent = { owner: structuredClone(rawIntent.owner), epoch: rawIntent.epoch, id: rawIntent.id, current: () => synchronous(ownerCurrent) };
  const current = () => { intent.current(); synchronous(taskCurrent); };
  current();
  const summaries = structuredClone(rawSummaries), targets = structuredClone(plan.bindPreparedOutputs(summaries));
  const order = structuredClone(plan.removalOrder), artifacts = structuredClone(rawRetained.artifacts);
  const beforeFirst = rawRetained.assertBeforeFirstEffect.bind(rawRetained), beforeFirstSync = rawRetained.assertBeforeFirstEffectSync.bind(rawRetained);
  const store = { status: ports.store.status.bind(ports.store), assertAvailable: ports.store.assertAvailable.bind(ports.store) };
  const bindMetadata = (value: Metadata): Metadata => ({ current: value.current?.bind(value), holdTarget: value.holdTarget?.bind(value), beforeEffect: value.beforeEffect.bind(value), beforeMembership: value.beforeMembership.bind(value),
    beforeBranch: value.beforeBranch?.bind(value), commit: value.commit.bind(value), settle: value.settle.bind(value), publications: value.publications?.bind(value), dispose: value.dispose?.bind(value) });
  const createMetadata = typeof ports.metadata === 'function' ? ports.metadata.bind(ports) : undefined;
  let metadata = createMetadata ? undefined : bindMetadata(ports.metadata as Metadata);
  const publicationProof = !!createMetadata || !!metadata?.publications;
  const run = ports.run.bind(ports), capture = plan.captureSourceSequence.bind(plan), membership = plan.createMembershipReader(summaries);
  if (order.length !== targets.length || new Set(order.map(key)).size !== targets.length || order.some(ref => !targets.some(target => key(target.target) === key(ref)))) fail();
  const retained = { artifacts, assertBeforeFirstEffect: async () => { current(); await beforeFirst(); current(); },
    assertBeforeFirstEffectSync: () => { current(); synchronous(beforeFirstSync); current(); } };
  const ledger = await DeletePatchOutcomes.prepare(targets, summaries, retained, intent, { store, membership,
    ...(publicationProof && { publications: (target: Readonly<PatchOutcomeTarget>) => metadata?.publications?.(target) ?? [] }) }); current();
  let sequence: SourceSequence | undefined;
  try { sequence = await capture(summaries, ledger.observations.bind(ledger)); current(); if (createMetadata) metadata = bindMetadata(createMetadata(current)); current(); }
  catch (error) { sequence?.dispose(); metadata?.dispose?.(); throw error; }
  const originalMetadata = metadata!;
  const originalSequence = sequence;
  let started = false, closed = false, active: PatchOutcomeTarget | undefined, firstEffect = true, targetAdmitted = false;
  let releaseTarget: (() => void) | undefined;
  const retainedCurrent = () => { current(); for (const output of artifacts) synchronous(() => store.assertAvailable(intent.owner, output.artifact, current)); current(); };
  const activeCurrent = () => { if (closed || !active) fail(); retainedCurrent(); };
  const lookup = (projectPath: string, row: DurableAgentConfig) => {
    activeCurrent(); const selected = active!;
    const selectedCurrent = () => { if (active !== selected) fail(); activeCurrent(); };
    if (selected.original.projectPath !== projectPath || selected.original.agentId !== row.id || selected.original.createdAt !== row.createdAt
      || selected.original.path !== row.worktreePath || selected.original.branch !== row.branch) fail();
    return {
      original: Object.freeze({ ...selected.original }), current: selectedCurrent,
      beforeEffect(original: Readonly<OriginalPatchRemovalTarget>) {
        selectedCurrent(); if (!equal(original, selected.original)) fail();
        if (firstEffect) synchronous(beforeFirstSync);
        synchronous(() => originalSequence.assertBeforeEffect(original));
        synchronous(() => originalMetadata.beforeEffect(structuredClone(selected), ledger.observations()));
        if (!targetAdmitted) {
          if (firstEffect && ports.beforeFirstEffect) synchronous(ports.beforeFirstEffect);
          else if (!firstEffect && ports.beforeTargetEffect) synchronous(ports.beforeTargetEffect);
          releaseTarget = originalMetadata.holdTarget?.(structuredClone(selected));
          targetAdmitted = true;
        }
        selectedCurrent(); firstEffect = false;
      },
      observed(original: Readonly<OriginalPatchRemovalTarget>) { selectedCurrent(); if (!equal(original, selected.original)) fail(); },
      beforeBranch(original: Readonly<OriginalPatchRemovalTarget>) {
        selectedCurrent(); if (!equal(original, selected.original) || !originalSequence.assertRemaining || !originalMetadata.beforeBranch) fail();
        synchronous(() => originalSequence.assertRemaining!());
        synchronous(() => originalMetadata.beforeBranch!(structuredClone(selected), ledger.observations())); selectedCurrent();
      },
      beforeMembership(original: Readonly<OriginalPatchRemovalTarget>, scope: Readonly<PatchMembershipTarget>) {
        selectedCurrent();
        const reports = ledger.observations(), report = reports.find(value => equal(value.original, selected.original));
        if (report?.removal?.state !== 'observed' || !equal(original, selected.original)
          || !selected.membership.some(expected => equal({ ...expected, agentIds: [...expected.agentIds].sort() }, { ...scope, agentIds: [...scope.agentIds].sort() }))) fail();
        synchronous(() => originalMetadata.beforeMembership(structuredClone(selected), structuredClone(scope), reports)); selectedCurrent();
      },
      async commitMembership(original: Readonly<OriginalPatchRemovalTarget>, scope: Readonly<PatchMembershipTarget>, before: readonly DurableAgentConfig[], after: readonly DurableAgentConfig[]) {
        selectedCurrent();
        const reports = ledger.observations(), report = reports.find(value => equal(value.original, selected.original));
        if (!equal(original, selected.original) || report?.removal?.state !== 'observed'
          || !selected.membership.some(expected => equal({ ...expected, agentIds: [...expected.agentIds].sort() }, { ...scope, agentIds: [...scope.agentIds].sort() }))) fail();
        await originalMetadata.commit(structuredClone(selected), structuredClone(scope), structuredClone(before), structuredClone(after), reports); selectedCurrent();
      },
      report: ledger.observer(selected.target),
    };
  };
  return {
    /** Original all-target preservation/source admission, before any runtime stop or native preparation effect. */
    checkBeforeRuntime() {
      if (started || closed || !originalSequence.assertRemaining || !originalMetadata.current) fail();
      current(); synchronous(beforeFirstSync); synchronous(() => originalSequence.assertRemaining!()); synchronous(originalMetadata.current); current();
    },
    /** One-shot even after a refused/unknown result. Only reconcile may be called again. */
    async execute() {
      if (started || closed) fail(); started = true;
      try {
        for (const ref of order) {
          targetAdmitted = false;
          if (!firstEffect && ports.beforeTargetEffect) synchronous(ports.beforeTargetEffect);
          active = targets.find(target => key(target.target) === key(ref))!; activeCurrent();
          try {
            await withPatchRemoval(lookup, () => run(structuredClone(active!)), activeCurrent); activeCurrent();
            const report = ledger.observations().find(value => equal(value.original, active!.original));
            if (report?.removal?.state !== 'observed' || report.membership !== 'writes_acknowledged'
              || active.original.branch && !report.branch) break;
            await originalMetadata.settle(structuredClone(active), ledger.observations()); activeCurrent();
            // A lifecycle return/cache acknowledgment cannot advance the next destructive target.
            const read = await ledger.reconcile(); activeCurrent();
            const observed = read.targets.find(target => key(target.target) === key(active!.target));
            if (observed?.membership !== 'observed' || read.artifacts.some(output => output.availability !== 'available')) break;
          } finally { releaseTarget?.(); releaseTarget = undefined; }
        }
      } catch {
        // Keep the original private observations; no retry, fallback to legacy execution or invented success.
        intent.current();
      } finally {
        active = undefined; closed = true; originalSequence.dispose(); originalMetadata.dispose?.(); ledger.settled();
      }
      return ledger.reconcile();
    },
    /** Read-only. A lost response never calls the native port again. */
    reconcile: () => ledger.reconcile(),
    /** Retire an unsubmitted coordinator without losing retained artifacts or original observations. */
    dispose() { closed = true; originalSequence.dispose(); originalMetadata.dispose?.(); },
  };
}
