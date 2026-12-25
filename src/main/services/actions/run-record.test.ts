import { describe, expect, it } from 'vitest';
import type { ActionRun, ActionStepResult } from '../../../shared/actions';
import type { ObservationBody } from './engine-ports';
import { RunRecord } from './run-record';

const queued = (over: Partial<ActionStepResult> = {}): ActionStepResult => ({ kind: 'message', outcome: 'done', detail: 'Queued', ...over });

function setUp() {
  const at = { now: 100 };
  const saved: ActionRun[] = [];
  const order: string[] = [];
  const seen: Array<Extract<ObservationBody, { type: 'run' }>> = [];
  const record = new RunRecord(
    { id: 'r', actionId: 'a', owner: { kind: 'user' }, trigger: { kind: 'manual', at: 100 }, chain: ['c'], startedAt: 100, outcome: 'running', steps: [] },
    { now: () => at.now, save: (run) => { saved.push(run); order.push('save'); }, changed: () => { order.push('changed'); }, observe: (body) => { if (body.type === 'run') { seen.push(body); order.push('observe'); } } },
  );
  return { at, saved, seen, order, record, last: () => saved[saved.length - 1] };
}

describe('RunRecord', () => {
  it('keeps each step, and how it ended', () => {
    const { at, saved, seen, record, last } = setUp();
    expect(saved).toHaveLength(1);
    expect(record.nextStep().finish(queued(), false)).toBe(true);
    const second = record.nextStep();
    expect(second.stepIndex).toBe(1);
    expect(second.finish(queued({ kind: 'notify' }), false)).toBe(true);
    at.now = 150;
    record.end();
    expect(last()).toMatchObject({ outcome: 'done', endedAt: 150, steps: [{ kind: 'message' }, { kind: 'notify' }] });
    expect(seen).toEqual([{ type: 'run', outcome: 'done', trigger: 'manual', steps: 2, stepResults: [{ kind: 'message', outcome: 'done' }, { kind: 'notify', outcome: 'done' }], chainDepth: 1, durationMs: 50 }]);
    // What was handed over earlier doesn't grow with the run.
    expect(saved[1].steps).toHaveLength(1);
  });

  it.each([
    ['a step that threw', queued({ outcome: 'failed', detail: 'no' }), true, 'step_threw', undefined],
    ['a step that failed', queued({ outcome: 'failed', detail: 'no' }), false, 'step_failed', undefined],
    ['a step that was refused', queued({ outcome: 'failed', detail: 'no', refusal: 'rights_refused' }), false, 'rights_refused', 'rights_refused'],
  ] as const)('stops at %s', (_label, result, threw, reasonCode, refusal) => {
    const { seen, record } = setUp();
    expect(record.nextStep().finish(result, threw)).toBe(false);
    record.end();
    expect(record.run).toMatchObject({ outcome: 'failed', reason: 'no' });
    expect(record.run.refusal).toBe(refusal);
    expect(seen[0]).toMatchObject({ reason: 'no', reasonCode });
  });

  it('settles a message while its step still runs, and applies it once the step is recorded', () => {
    const { record, last } = setUp();
    const step = record.nextStep();
    step.deliveryChanged('delivered', { attemptId: 'try-1', runtimeGeneration: 1 });
    expect(record.run.steps).toEqual([]);
    step.finish(queued(), false);
    expect(last().steps).toEqual([queued({ detail: 'Delivered the queued message', delivery: 'delivered', attemptId: 'try-1' })]);
  });

  it('turns a finished run into a loss when its message is lost later, and reports it again', () => {
    const { at, seen, order, record, last } = setUp();
    const step = record.nextStep();
    step.finish(queued(), false);
    record.end();
    expect(order.splice(0)).toEqual(['save', 'changed', 'save', 'save', 'observe']);
    at.now = 900;
    step.deliveryChanged('expired');
    expect(order).toEqual(['observe', 'save', 'changed']);
    expect(last()).toMatchObject({ outcome: 'expired', reason: 'Queued message expired before delivery', deliveryUpdatedAt: 900 });
    expect(seen.map((s) => [s.outcome, s.reasonCode, s.durationMs])).toEqual([['done', undefined, 0], ['expired', 'delivery_expired', 800]]);
  });

  it('lets the worst of several losses name the run, in whatever order they come', () => {
    const { record } = setUp();
    const steps = [0, 1, 2].map(() => { const step = record.nextStep(); step.finish(queued(), false); return step; });
    steps[0].deliveryChanged('dropped');
    steps[1].deliveryChanged('uncertain');
    steps[2].deliveryChanged('expired');
    record.end();
    expect(record.run).toMatchObject({ outcome: 'uncertain', reason: 'Delivery could not be confirmed' });
  });

  it('never takes back that a delivery is uncertain', () => {
    const { record } = setUp();
    const before = record.nextStep();
    before.deliveryChanged('uncertain');
    before.deliveryChanged('delivered');
    before.finish(queued(), false);
    before.deliveryChanged('delivered');
    expect(record.run.steps[0].delivery).toBe('uncertain');
  });

  it('keeps a failure as the reason when a message is lost as well', () => {
    const { seen, record } = setUp();
    const first = record.nextStep();
    first.finish(queued(), false);
    record.nextStep().finish(queued({ outcome: 'failed', detail: 'no' }), false);
    record.end();
    first.deliveryChanged('expired');
    expect(record.run).toMatchObject({ outcome: 'failed', reason: 'no' });
    expect(record.run.steps[0].delivery).toBe('expired');
    expect(seen).toHaveLength(1);
  });

  it('records a refused step with its own words', () => {
    const { record } = setUp();
    record.refuseStep('quick', 'Couldn’t run: not allowed', 'not allowed');
    record.end();
    expect(record.run).toMatchObject({ outcome: 'failed', refusal: 'rights_refused', reason: 'Couldn’t run: not allowed', steps: [{ kind: 'quick', outcome: 'failed', detail: 'not allowed', refusal: 'rights_refused' }] });
  });
});
