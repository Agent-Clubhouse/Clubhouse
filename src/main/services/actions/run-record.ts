/**
 * One run as history keeps it: each step's result, what became of the messages it queued, and how
 * the run ended. A message can settle while its step still runs, or long after the run ended.
 */
import type { ActionRun, ActionStepKind, ActionStepResult } from '../../../shared/actions';
import type { ActionQueueSettlement, ActionQueueSettlementMeta } from '../../../shared/chat';
import type { ObservationBody, RunReasonCode, StepContext } from './engine-ports';

/** How a message that didn't arrive ends its run. Of several, the one with the highest rank does. */
interface DeliveryLoss { outcome: 'uncertain' | 'expired' | 'cancelled'; code: RunReasonCode; rank: number }

/** What a queued message's settlement says on its step, and for one that didn't arrive, what it does to the run. */
const SETTLED_DELIVERY: Record<ActionQueueSettlement, { detail: string; loss?: DeliveryLoss }> = {
  delivered: { detail: 'Delivered the queued message' },
  uncertain: { detail: 'Delivery could not be confirmed', loss: { outcome: 'uncertain', code: 'delivery_uncertain', rank: 3 } },
  expired: { detail: 'Queued message expired before delivery', loss: { outcome: 'expired', code: 'delivery_expired', rank: 2 } },
  replaced: { detail: 'Queued message replaced by a newer message from this action', loss: { outcome: 'cancelled', code: 'delivery_replaced', rank: 1 } },
  dropped: { detail: 'Queued message dropped before delivery', loss: { outcome: 'cancelled', code: 'delivery_dropped', rank: 1 } },
};

export interface RunRecordHost {
  now(): number;
  /** Keep this copy of the run, unless its owner's runs are kept out of history. */
  save(run: ActionRun): void;
  /** The UI refreshes. */
  changed(): void;
  /** Tell telemetry. */
  observe(body: ObservationBody): void;
}

/** A step that is about to run. */
export interface StepReceipt {
  stepIndex: number;
  /** What became of a message the step queued. */
  deliveryChanged: NonNullable<StepContext['deliveryChanged']>;
  /** Records how the step went. False when the run stops here. */
  finish(result: ActionStepResult, threw: boolean): boolean;
}

export class RunRecord {
  /** Why the run failed, once it has. */
  failure: string | undefined;
  private failureCode: RunReasonCode | undefined;
  private deliveryLoss: DeliveryLoss & { reason: string } | undefined;

  constructor(readonly run: ActionRun, private readonly host: RunRecordHost) {
    host.save(run);
    host.changed();
  }

  /** The owner may not do this (now). */
  refuse(reason: string): void {
    this.failure = reason;
    this.failureCode = 'rights_refused';
  }

  refuseStep(kind: ActionStepKind, reason: string, detail: string): void {
    this.refuse(reason);
    this.run.steps.push({ kind, outcome: 'failed', detail, refusal: 'rights_refused' });
  }

  nextStep(): StepReceipt {
    const { run } = this;
    const stepIndex = run.steps.length;
    let settlement: { delivery: ActionQueueSettlement; meta?: ActionQueueSettlementMeta } | undefined;
    const deliveryChanged = (delivery: ActionQueueSettlement, meta?: ActionQueueSettlementMeta) => {
      const receipt = run.steps[stepIndex];
      // Terminal 'uncertain' is immutable: ignore any later delivery callback for this step.
      if (receipt?.delivery === 'uncertain') return;
      if (settlement?.delivery === 'uncertain' && delivery !== 'uncertain') return;
      settlement = { delivery, ...(meta && { meta }) };
      if (receipt) this.settle(receipt, delivery, meta);
    };
    const finish = (result: ActionStepResult, threw: boolean) => {
      run.steps.push(result);
      if (settlement) deliveryChanged(settlement.delivery, settlement.meta);
      this.save();
      if (result.outcome !== 'failed') return true;
      this.failure = result.detail;
      this.failureCode = result.refusal === 'rights_refused' ? 'rights_refused' : threw ? 'step_threw' : 'step_failed';
      return false;
    };
    return { stepIndex, deliveryChanged, finish };
  }

  end(): void {
    const { run, failure, deliveryLoss } = this;
    run.endedAt = this.host.now();
    run.outcome = failure ? 'failed' : deliveryLoss?.outcome ?? 'done';
    if (this.failureCode === 'rights_refused') run.refusal = 'rights_refused';
    if (failure) run.reason = failure;
    else if (deliveryLoss) run.reason = deliveryLoss.reason;
    this.save();
    const reasonCode = this.failureCode ?? deliveryLoss?.code;
    this.observe(run.endedAt, { ...(failure && { reason: failure }), ...(reasonCode && { reasonCode }) });
  }

  private settle(step: ActionStepResult, delivery: ActionQueueSettlement, meta: ActionQueueSettlementMeta | undefined): void {
    const { run } = this;
    step.delivery = delivery;
    if (meta?.attemptId && !step.attemptId) step.attemptId = meta.attemptId;
    const { detail, loss } = SETTLED_DELIVERY[delivery];
    step.detail = detail;
    run.deliveryUpdatedAt = this.host.now();
    if (loss) {
      if (!this.deliveryLoss || loss.rank > this.deliveryLoss.rank) this.deliveryLoss = { ...loss, reason: detail };
      if (run.outcome !== 'running' && run.outcome !== 'failed') {
        run.outcome = this.deliveryLoss.outcome;
        run.reason = this.deliveryLoss.reason;
        this.observe(this.host.now(), { reasonCode: this.deliveryLoss.code });
      }
    }
    this.save();
    this.host.changed();
  }

  /** A copy, so a later step or receipt doesn't change what was handed over. */
  private save(): void {
    this.host.save({ ...this.run, steps: [...this.run.steps] });
  }

  private observe(endedAt: number, why: { reason?: string; reasonCode?: RunReasonCode }): void {
    const { run } = this;
    this.host.observe({
      type: 'run', outcome: run.outcome, trigger: run.trigger.kind, steps: run.steps.length,
      stepResults: run.steps.map((s) => ({ kind: s.kind, outcome: s.outcome })),
      chainDepth: run.chain.length, durationMs: endedAt - run.startedAt, ...why,
    });
  }
}
