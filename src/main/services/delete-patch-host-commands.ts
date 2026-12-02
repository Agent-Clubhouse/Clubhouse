/** Host-built reviewed command adapter. Required native lifecycle port; no route, capability or local-controller fallback. */
import type { DeleteAgentsReview } from '../../shared/delete-agents';
import type { DeletePatchLifecycleOutcome, DeletePatchOutcome, DeletePatchSelection } from '../../shared/delete-patch-command';
import { canonical } from '../../shared/canonical';
import { DeletePatchReviews, DeletePatchReviewError, type HumanPatchReviewCaller } from './delete-patch-reviews';
import { prepareHostDeletePatchPlan } from './delete-patch-plan';
import { inspectDeletePatchWorktree } from './delete-patch-worktree-read';
import { DeletePatchPreparation, DELETE_PATCH_PREPARATION_LIMITS } from './delete-patch-preparation';
import type { DeletePatchArtifacts } from './delete-patch-artifacts';
import { prepareDeletePatchCoordinator } from './delete-patch-coordinator';
import type { PatchOutcomeTarget, PatchBatchDisposition } from './delete-patch-outcomes';

type Plan = Awaited<ReturnType<typeof prepareHostDeletePatchPlan>>;
type Coordinator = Awaited<ReturnType<typeof prepareDeletePatchCoordinator>>;
type Batch = Awaited<ReturnType<DeletePatchPreparation['prepare']>>;
type Retained = Awaited<ReturnType<Batch['retain']>>;
export interface RetainedPatchLifecycleInput {
  selection: Readonly<DeletePatchSelection>; review: Readonly<DeleteAgentsReview>;
  participants: ReturnType<Plan['lifecycleParticipants']>;
  current(): void;
}
export interface RetainedPatchNativePort {
  /** Actual root lock/gates/checks/stops; invokes admission before any helper effect and awaits its execute at most once. */
  around(input: RetainedPatchLifecycleInput, admit: (runtimeCurrent: () => void) => Promise<Pick<Coordinator, 'checkBeforeRuntime' | 'execute' | 'dispose'> & { stopped?(target: { projectPath: string; agentId: string }): Promise<void>; beforeFirstEffect?(): void }>,
    observe: (progress: DeletePatchLifecycleOutcome) => void): Promise<void>;
  /** Bound local lifecycle primitive, reached only inside the original native scope/coordinator. */
  runTarget(target: Readonly<PatchOutcomeTarget>, selection: Readonly<DeletePatchSelection>, current: () => void): Promise<unknown>;
}
interface Ports {
  epoch(): string;
  artifactRoot: string;
  store: DeletePatchArtifacts;
  native: RetainedPatchNativePort;
  monotonicNow?(): number;
  wallNow?(): number;
}
interface Context {
  selection: DeletePatchSelection; review: DeleteAgentsReview; participants: ReturnType<Plan['lifecycleParticipants']>;
  commandId: string; epoch: string; original: HumanPatchReviewCaller;
  promote(): void; live: boolean; executing: boolean; admitted: boolean; started: boolean; finished: boolean; reason?: string;
  coordinator?: Coordinator; outcome?: PatchBatchDisposition;
  progress: DeletePatchLifecycleOutcome; progressInvalid: boolean;
}
const equal = (a: unknown, b: unknown) => canonical(a) === canonical(b);
const fail = (code: string): never => { throw new DeletePatchReviewError(code); };
const owner = (caller: HumanPatchReviewCaller) => ({ host: caller.owner.host, requester: caller.owner.requester, pairing: caller.owner.pairing });
function synchronous(check: () => unknown): void {
  const value = check(); if (value && typeof (value as { then?: unknown }).then === 'function') {
    void Promise.resolve(value).catch(() => {}); fail('delete_patch_async_authority'); // telemetry-exempt: final native authority cannot be an async lookup.
  }
}

/** One host preparation at a time; unknown results only expose the same intent's read port. */
export class HostDeletePatchCommands {
  private readonly reviews: DeletePatchReviews;
  private readonly retainedContexts = new WeakMap<Retained, Context>();
  private active?: symbol;
  private activeDispose?: () => void;
  private closed = false;
  constructor(ports: Ports) {
    const epoch = ports.epoch.bind(ports), root = ports.artifactRoot, store = ports.store;
    const monotonicNow = ports.monotonicNow?.bind(ports), wallNow = ports.wallNow?.bind(ports);
    const native = { around: ports.native.around.bind(ports.native), runTarget: ports.native.runTarget.bind(ports.native) };
    this.reviews = new DeletePatchReviews({ epoch, monotonicNow, wallNow,
      prepare: async (selection, original, commandId) => {
        original.current(); if (this.closed) fail('delete_patch_host_retired'); if (this.active) fail('delete_patch_preparation_busy');
        const token = Symbol(commandId); this.active = token;
        let plan: Plan | undefined, batch: Batch | undefined, context: Context | undefined;
        let live = true;
        const expectedEpoch = epoch(), captured = { owner: owner(original), current: original.current.bind(original) };
        const ownerCurrent = () => { captured.current(); if (epoch() !== expectedEpoch) fail('delete_patch_original_scope_retired'); };
        const current = () => { ownerCurrent(); if (!live || this.active !== token) fail('delete_patch_original_scope_retired'); };
        const dispose = () => {
          live = false; clearTimeout(timer); batch?.dispose(); batch = undefined; plan = undefined;
          if (context) { context.live = false; context.coordinator?.dispose(); }
          if (this.active === token) { this.active = undefined; this.activeDispose = undefined; }
        };
        // Reviews.submit always disposes after complete settles. A timer must
        // not retire its active coordinator between removal and membership.
        const expire = () => { if (!context?.executing) dispose(); };
        let timer = setTimeout(expire, DELETE_PATCH_PREPARATION_LIMITS.lifetimeMs); timer.unref?.();
        this.activeDispose = dispose;
        try {
          plan = await prepareHostDeletePatchPlan(selection, current, { inspect: inspectDeletePatchWorktree, originalOwnerCurrent: ownerCurrent }); current();
          const originalPlan = plan;
          batch = await new DeletePatchPreparation({ resolve: originalPlan.resolve, store, artifactRoot: root, monotonicNow })
            .prepare(originalPlan.targets, { owner: captured.owner, epoch: expectedEpoch, id: commandId, current }); current();
          const prepared = batch;
          context = { selection: structuredClone(selection), review: structuredClone(originalPlan.review), participants: originalPlan.lifecycleParticipants(), commandId,
            epoch: expectedEpoch, promote: () => {
              current(); prepared.beginExecution(); clearTimeout(timer);
              timer = setTimeout(expire, DELETE_PATCH_PREPARATION_LIMITS.transactionMs); timer.unref?.();
            }, original: { owner: captured.owner, current: ownerCurrent }, live: true, executing: false, admitted: false, started: false, finished: false,
            progress: { stops: [], gate: 'unchanged' }, progressInvalid: false };
          const originalContext = context;
          const summary = structuredClone(prepared.summary);
          return { review: structuredClone(originalPlan.review), batch: { summary, dispose,
            retain: async (digest: string) => { current(); const retained = await prepared.retain(digest); current(); this.retainedContexts.set(retained, originalContext);
              this.preparedContexts.set(retained, { plan: originalPlan, batch: prepared }); return retained; },
            reconcile: async () => {
              originalContext.original.current();
              if (!originalContext.coordinator) return undefined;
              const observed = await originalContext.coordinator.reconcile(); originalContext.original.current();
              return this.outcome(originalContext, observed);
            },
          } };
        } catch (error) { dispose(); throw error; }
      },
      complete: async (selection, retained, original) => {
        const context = this.retainedContexts.get(retained as Retained);
        if (!context || !context.live || context.executing || context.epoch !== epoch() || !equal(owner(original), context.original.owner) || !equal(selection, context.selection)) fail('delete_patch_original_scope_retired');
        context.executing = true;
        const mutation = () => { context.original.current(); original.current(); if (!context.live || !context.executing || context.epoch !== epoch()) fail('delete_patch_task_retired'); };
        // Prepared source capabilities are attached by retain; they cannot be reconstructed from a controller DTO.
        const prepared = this.preparedContexts.get(retained as Retained);
        if (!prepared) fail('delete_patch_original_scope_retired');
        let work: Promise<PatchBatchDisposition> | undefined;
        let releasePreparation: (() => void) | undefined;
        try {
          releasePreparation = prepared.batch.holdExecution();
          await native.around({ selection: structuredClone(context.selection), review: structuredClone(context.review), participants: structuredClone(context.participants), current: mutation },
            async (runtimeCurrent: () => void) => {
              mutation(); if (context.admitted) fail('delete_patch_intent_status_only'); context.admitted = true;
              const current = () => { mutation(); synchronous(runtimeCurrent); };
              const checkBeforeRuntime = () => {
                current(); original.checkReviewAdmission(); prepared.plan.assertBeforeStops(); retained.assertBeforeFirstEffectSync(); current();
              };
              checkBeforeRuntime();
              let firstEffect = false;
              const beforeFirstEffect = () => {
                checkBeforeRuntime(); if (firstEffect) return;
                original.admitFirstEffect(); context.promote(); firstEffect = true; current();
              };
              return { checkBeforeRuntime, beforeFirstEffect,
                async stopped(target: { projectPath: string; agentId: string }) {
                  current();
                  if (!context.progress.stops.some(stop => stop.agentId === target.agentId && stop.requested && stop.state === 'stopped' && stop.kind !== 'quick')
                    || !context.participants.some(participant => participant.projectPath === target.projectPath && participant.agentId === target.agentId)) fail('delete_patch_original_scope_retired');
                  await prepared.plan.acceptStoppedTarget(target); current();
                },
                dispose: () => context.coordinator?.dispose(),
                execute: () => {
                  current(); if (context.started) fail('delete_patch_intent_status_only'); context.started = true;
                  work = (async () => {
                    checkBeforeRuntime();
                    const coordinator = await prepareDeletePatchCoordinator(prepared.plan, prepared.batch.summary, retained, {
                      owner: context.original.owner, epoch: context.epoch, id: context.commandId, current: context.original.current,
                    }, { store, current, beforeFirstEffect, beforeTargetEffect: () => { current(); original.checkReviewAdmission(); current(); },
                      metadata: current => prepared.plan.createNativeMetadata(prepared.batch.summary, current),
                      run: target => native.runTarget(target, context.selection, current) });
                    context.coordinator = coordinator; current();
                    const value = await coordinator.execute(); context.outcome = value; return value;
                  })();
                  return work;
                },
              };
            }, (progress: DeletePatchLifecycleOutcome) => this.observe(context, progress));
          if (work) await work;
          context.original.current();
          if (context.coordinator) {
            const observed = await context.coordinator.reconcile(); context.original.current();
            if (context.started) return this.outcome(context, observed);
            context.reason = 'delete_patch_native_preparation_refused';
            return { ...this.outcome(context, observed), state: this.beforeExecutionState(context), reason: context.reason };
          }
          context.reason = 'delete_patch_native_not_admitted';
          return { state: this.beforeExecutionState(context), lifecycle: structuredClone(context.progress), reason: context.reason };
        } catch {
          context.reason = 'delete_patch_native_preparation_incomplete';
          if (work) { try { await work; } catch { /* telemetry-exempt: original read-only reconciliation owns uncertain native disposition. */ } }
          context.original.current();
          if (context.coordinator) {
            const observed = await context.coordinator.reconcile(); context.original.current();
            return { ...this.outcome(context, observed), ...(!context.started && { state: this.beforeExecutionState(context) }), reason: 'delete_patch_native_preparation_incomplete' };
          }
          return { state: this.beforeExecutionState(context), lifecycle: structuredClone(context.progress), reason: 'delete_patch_native_preparation_incomplete' };
        } finally { context.executing = false; context.finished = true; context.coordinator?.dispose(); releasePreparation?.(); }
      },
    });
  }
  private readonly preparedContexts = new WeakMap<Retained, { plan: Plan; batch: Batch }>();
  private beforeExecutionState(context: Context): DeletePatchOutcome['state'] {
    return context.progressInvalid || context.progress.gate === 'unknown' || context.progress.stops.some(stop => stop.state === 'unknown') ? 'unknown'
      : context.progress.stops.some(stop => stop.requested) || ['closed', 'kept_closed'].includes(context.progress.gate) ? 'partial' : 'refused';
  }
  private outcome(context: Context, value: PatchBatchDisposition): DeletePatchOutcome {
    const state = context.progressInvalid || context.progress.gate === 'unknown' ? 'unknown' : context.finished && !context.started ? this.beforeExecutionState(context) : value.state;
    return { state, targets: structuredClone(value.targets), artifacts: structuredClone(value.artifacts), lifecycle: structuredClone(context.progress),
      ...(context.progressInvalid ? { reason: 'delete_patch_lifecycle_unknown' } : context.reason && { reason: context.reason }) };
  }
  private observe(context: Context, raw: DeletePatchLifecycleOutcome) {
    if (!raw || !Array.isArray(raw.stops) || raw.stops.length > 72 || !['unchanged', 'closed', 'restored', 'kept_closed', 'unknown'].includes(raw.gate)
      || new Set(raw.stops.map(stop => stop.agentId)).size !== raw.stops.length || raw.stops.some(stop => !stop || typeof stop.agentId !== 'string' || !stop.agentId || stop.agentId.length > 256
        || !['root', 'helper', 'quick'].includes(stop.kind) || typeof stop.requested !== 'boolean'
        || !['not_requested', 'already_stopped', 'stopped', 'still_running', 'unknown'].includes(stop.state)
        || stop.stopError !== undefined && stop.stopError !== 'stop_failed'
        || (['not_requested', 'already_stopped'].includes(stop.state) && stop.requested) || (['stopped', 'still_running'].includes(stop.state) && !stop.requested)
        || (stop.kind === 'quick' ? !stop.agentId.startsWith('quick_') : !context.participants.some(participant => participant.agentId === stop.agentId)
          || (stop.kind === 'root') !== (stop.agentId === context.selection.agentId)))) {
      context.progressInvalid = true; fail('delete_patch_lifecycle_unknown');
    }
    for (const before of context.progress.stops) {
      const next = raw.stops.find(stop => stop.agentId === before.agentId);
      if (!next || next.kind !== before.kind || before.requested && !next.requested || before.state === 'stopped' && next.state !== 'stopped') { context.progressInvalid = true; fail('delete_patch_lifecycle_unknown'); }
    }
    context.progress = { gate: raw.gate, stops: raw.stops.map(stop => ({ agentId: stop.agentId, kind: stop.kind, requested: stop.requested, state: stop.state, ...(stop.stopError && { stopError: stop.stopError }) })) };
  }
  prepare(caller: HumanPatchReviewCaller, selection: DeletePatchSelection, commandId: string) { return this.reviews.prepare(caller, selection, commandId); }
  submit(caller: HumanPatchReviewCaller, commandId: string, input: Parameters<DeletePatchReviews['submit']>[2]) { if (this.closed) fail('delete_patch_host_retired'); return this.reviews.submit(caller, commandId, input); }
  status(caller: HumanPatchReviewCaller, commandId: string) { return this.reviews.reconcile(caller, commandId); }
  dispose() { this.closed = true; this.activeDispose?.(); }
}
