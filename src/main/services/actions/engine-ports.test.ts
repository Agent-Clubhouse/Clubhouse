import { setImmediate } from 'node:timers/promises';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';
import type { ActionRun } from '../../../shared/actions';
import { ActionsEngine } from './engine';
import type { EngineDeps, EngineObservation, EngineState, ObservationBody, PersistedWait, StepContext } from './engine-ports';

// The ports are types only. Exercise both sides of the boundary through their production consumer.
const owner = { kind: 'agent', agentId: 'author' } as const;
const trigger = { kind: 'schedule', preset: 'weekdays', cron: '0 9 * * 1-5', missed: 'skip' } as const;
const steps = [{ kind: 'notify', text: 'first' }, { kind: 'notify', text: 'second' }] as const;
const now = 1_800_000_000_000;

function gate() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { resolve, promise };
}

function ports(state: EngineState = { nextAt: {}, waits: [] }) {
  let id = 0;
  const run = vi.fn<EngineDeps['steps']['run']>(async step => ({ kind: step.kind, outcome: 'done', detail: 'ok' }));
  const deps = {
    clock: { now: () => now, setTimeout: vi.fn(), clearTimeout: vi.fn() },
    storage: {
      load: () => ({ actions: [], state }),
      save: vi.fn(), saveState: vi.fn(), flush: vi.fn(async () => {}),
    },
    history: { put: vi.fn(), list: () => [], flush: vi.fn(async () => {}), purgeGroupProject: vi.fn(async () => {}) },
    facts: {
      agentExists: () => false, isRunning: () => false, agentName: () => undefined,
      projectName: () => undefined, agentProjectId: () => undefined, projectIdForPath: () => undefined,
      repoOwner: () => ({}), dispatcherAgentId: () => 'dispatcher',
    },
    rights: {
      checkSource: vi.fn<EngineDeps['rights']['checkSource']>(() => null),
      checkStep: vi.fn<EngineDeps['rights']['checkStep']>(() => null),
      maxActions: vi.fn<EngineDeps['rights']['maxActions']>(() => null),
    },
    steps: { run },
    hooks: { changed: vi.fn(), failed: vi.fn(), observe: vi.fn() },
    newId: () => String(++id),
  } satisfies EngineDeps;
  return { engine: new ActionsEngine(deps), ...deps };
}

describe('Actions engine ports', () => {
  it('drops orphaned waits on restart without mutating the storage snapshot', () => {
    const wait = { actionId: 'removed', startedAt: now, dueAt: now + 1000, chain: [], detail: 'pending' };
    const loaded = { waits: [wait], nextAt: { removed: now + 1000 } };
    const { engine, storage } = ports(loaded);
    engine.start();
    expect(storage.saveState).toHaveBeenCalledWith(expect.objectContaining({ waits: [], nextAt: {} }));
    expect(loaded).toEqual({ waits: [wait], nextAt: { removed: now + 1000 } });
  });

  it('checks rights before target existence and enforces the owner limit before saving', () => {
    const { engine, storage, rights } = ports();
    const unknown = { trigger, steps: [{ kind: 'wake', agentId: 'missing' }] };
    rights.checkStep.mockReturnValueOnce('denied');
    expect(() => engine.create(unknown, owner)).toThrow('denied');
    expect(() => engine.create(unknown, owner)).toThrow(/isn’t in Clubhouse/);
    rights.maxActions.mockReturnValue(0);
    expect(() => engine.create({ trigger, steps }, owner)).toThrow(/most this owner can have/);
    expect(storage.save).not.toHaveBeenCalled();
    expect(engine.list()).toEqual([]);
  });

  it('waits for storage before purging group history and for history before completing deletion', async () => {
    const { engine, storage, history } = ports();
    const writes = gate(), purge = gate();
    storage.flush.mockReturnValueOnce(writes.promise);
    history.purgeGroupProject.mockReturnValueOnce(purge.promise);
    const done = vi.fn();
    const removal = engine.removeGroupProjectActions('group').then(done);
    expect(storage.flush).toHaveBeenCalledOnce();
    expect(history.purgeGroupProject).not.toHaveBeenCalled();
    writes.resolve();
    await setImmediate();
    expect(history.purgeGroupProject).toHaveBeenCalledWith('group');
    expect(done).not.toHaveBeenCalled();
    purge.resolve();
    await removal;
    expect(done).toHaveBeenCalledOnce();
  });

  it('keeps live delivery capabilities out of persisted data and assigns observation identity in the engine', async () => {
    expectTypeOf<Extract<keyof PersistedWait | keyof ActionRun, 'stallSummary' | 'pendingQuestion' | 'pendingPermission' | 'deliveryChanged'>>().toBeNever();
    expectTypeOf<ObservationBody>().not.toHaveProperty('owner');
    expectTypeOf<EngineObservation>().toHaveProperty('owner');
    const { engine, steps: runner, hooks, history } = ports();
    engine.start();
    const action = engine.create({ trigger, steps }, owner);
    const runId = engine.runNow(action.id);
    await setImmediate();
    const context = (stepIndex: number): Partial<StepContext> => ({
      action: expect.objectContaining({ id: action.id, owner }), runId, stepIndex, dispatcherAgentId: 'dispatcher',
      chain: [action.id], trigger: expect.objectContaining({ kind: 'manual', at: now }), deliveryChanged: expect.any(Function),
    });
    expect(runner.run.mock.calls).toEqual(steps.map((step, i) => [step, expect.objectContaining(context(i))]));
    expect(history.put).toHaveBeenLastCalledWith(expect.objectContaining({ id: runId, outcome: 'done', chain: [] }));
    expect(hooks.observe).toHaveBeenLastCalledWith(expect.objectContaining({
      type: 'run', actionId: action.id, owner, outcome: 'done', steps: 2, trigger: 'manual',
    }));
  });

  it('rechecks source authority at dispatch and records refusal without invoking the runner', () => {
    const { engine, rights, steps: runner, history, hooks } = ports();
    engine.start();
    const action = engine.create({ trigger, steps }, owner);
    rights.checkSource.mockReturnValue('access revoked');
    engine.runNow(action.id);
    expect(rights.checkSource).toHaveBeenLastCalledWith(owner, action.trigger, undefined);
    expect(runner.run).not.toHaveBeenCalled();
    expect(history.put).toHaveBeenLastCalledWith(expect.objectContaining({ outcome: 'failed', refusal: 'rights_refused', steps: [] }));
    expect(hooks.failed).toHaveBeenCalledWith(expect.objectContaining({ id: action.id }), expect.stringContaining('access revoked'));
  });

  it('checks the next step against current rights after the first finishes', async () => {
    const { engine, steps: runner, history, rights } = ports();
    engine.start();
    const action = engine.create({ trigger, steps }, owner);
    const first = gate();
    runner.run.mockImplementationOnce(async step => {
      await first.promise;
      return { kind: step.kind, outcome: 'done', detail: 'ok' };
    });
    engine.runNow(action.id);
    rights.checkStep.mockReturnValue('revoked');
    first.resolve();
    await setImmediate();
    expect(runner.run).toHaveBeenCalledOnce();
    expect(rights.checkStep).toHaveBeenLastCalledWith(owner, steps[1]);
    expect(history.put).toHaveBeenLastCalledWith(expect.objectContaining({
      outcome: 'failed', refusal: 'rights_refused', steps: [
        { kind: 'notify', outcome: 'done', detail: 'ok' },
        { kind: 'notify', outcome: 'failed', detail: 'revoked', refusal: 'rights_refused' },
      ],
    }));
  });

  it('keeps failed internal runs out of history and user notifications even when an observer throws', async () => {
    const { engine, steps: runner, history, hooks } = ports();
    engine.start();
    const action = engine.create({ trigger, steps }, { kind: 'app' });
    hooks.observe.mockImplementation(() => { throw new Error('observer unavailable'); });
    runner.run.mockRejectedValueOnce(new Error('unavailable'));
    engine.runNow(action.id);
    await setImmediate();
    expect(engine.get(action.id)?.problem).toBe('unavailable');
    expect(history.put).not.toHaveBeenCalled();
    expect(hooks.failed).not.toHaveBeenCalled();
  });

  it('converts a runner rejection to a failed step and stops dispatch', async () => {
    const { engine, steps: runner, history, hooks } = ports();
    engine.start();
    const action = engine.create({ trigger, steps }, owner);
    runner.run.mockRejectedValueOnce(new Error('offline'));
    engine.runNow(action.id);
    await setImmediate();
    expect(runner.run).toHaveBeenCalledOnce();
    expect(history.put).toHaveBeenLastCalledWith(expect.objectContaining({
      outcome: 'failed', reason: 'offline', steps: [{ kind: 'notify', outcome: 'failed', detail: 'offline' }],
    }));
    expect(hooks.observe).toHaveBeenLastCalledWith(expect.objectContaining({ reasonCode: 'step_threw' }));
    expect(engine.get(action.id)?.problem).toBe('offline');
  });
});

describe('external history receipts', () => {
  const receipt: Parameters<ActionsEngine['recordExternalRun']>[0] = {
    id: 'handoff-secret:x', actionId: 'handoff-secret:x', externalSource: 'handoff_secret', owner: { kind: 'user' },
    outcome: 'done', trigger: { kind: 'manual', at: now }, startedAt: now, endedAt: now, chain: [], steps: [],
  };

  it.each([
    { owner }, { id: 'unrelated' }, { outcome: 'running' as const }, { id: 'act_x', actionId: 'act_x' },
  ])('rejects invalid receipt %j before writing', async patch => {
    const { engine, history, hooks } = ports();
    await expect(engine.recordExternalRun({ ...receipt, ...patch })).rejects.toThrow(/executable Action/);
    expect(history.put).not.toHaveBeenCalled();
    expect(hooks.changed).not.toHaveBeenCalled();
  });

  it('refuses non-durable history and surfaces flush failures without announcing success', async () => {
    const { history, hooks, engine, ...rest } = ports();
    const volatile = new ActionsEngine({ ...rest, history: { ...history, flush: undefined }, hooks });
    await expect(volatile.recordExternalRun(receipt)).rejects.toThrow(/durable history/);
    expect(history.put).not.toHaveBeenCalled();
    const error = new Error('disk full');
    history.flush.mockImplementationOnce(() => { throw error; });
    await expect(engine.recordExternalRun(receipt)).rejects.toBe(error);
    expect(hooks.changed).not.toHaveBeenCalled();
  });

  it('publishes a change only after history is durable', async () => {
    const { engine, history, hooks } = ports();
    const pending = gate();
    history.flush.mockReturnValueOnce(pending.promise);
    const saved = engine.recordExternalRun(receipt);
    expect(history.put).toHaveBeenCalledWith(receipt);
    expect(history.flush).toHaveBeenCalledOnce();
    expect(hooks.changed).not.toHaveBeenCalled();
    pending.resolve();
    await saved;
    expect(hooks.changed).toHaveBeenCalledOnce();
  });
});
