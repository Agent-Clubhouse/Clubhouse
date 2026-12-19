import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { startProjectStateSync, type ProjectStateApi } from './projectStateSync';
import { CHROME_STORAGE_KEY, connectProjectStateSync, useChromeStore } from './chromeStore';
import { DEFAULT_PROJECT_STATE, type ProjectState, type ProjectStateChange, type ProjectStateOp } from '../../shared/project-state';

/** A fake main: hydrate and op calls resolve when the test says, broadcasts are pushed by hand. */
function fakeMain(owner?: SyncCase) {
  let onChange: ((change: ProjectStateChange) => void) | null = null;
  const hydrates: Array<{ legacy: ProjectState; promise: Promise<ProjectState>; resolve: (s: ProjectState) => void; reject: (e: unknown) => void }> = [];
  const ops: Array<{ clientId: string; seq: number; op: ProjectStateOp; resolve: () => void; reject: (e: unknown) => void }> = [];
  const api: ProjectStateApi = {
    hydrateState: vi.fn((legacy) => {
      let resolve!: (value: ProjectState) => void;
      let reject!: (error: unknown) => void;
      const promise = new Promise<ProjectState>((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject = rejectPromise;
      });
      hydrates.push({ legacy, promise, resolve: (value) => { owner?.check(); resolve(value); }, reject: (error) => { owner?.check(); reject(error); } });
      owner?.track(promise, () => resolve(state()));
      return promise;
    }),
    applyStateOp: vi.fn((clientId, seq, op) => {
      let release!: () => void;
      const promise = new Promise<void>((resolve, reject) => {
        release = resolve;
        ops.push({ clientId, seq, op, resolve: () => { owner?.check(); resolve(); }, reject: (error) => { owner?.check(); reject(error); } });
      });
      owner?.track(promise, release);
      return promise;
    }),
    onStateChanged: vi.fn((cb) => { onChange = cb; return () => { onChange = null; }; }),
  };
  owner?.stops.push(() => { onChange = null; });
  return { api, hydrates, ops, broadcast: (change: ProjectStateChange) => { owner?.check(); onChange?.(change); }, subscribed: () => onChange !== null };
}
const state = (s: Partial<ProjectState> = {}): ProjectState => ({ ...DEFAULT_PROJECT_STATE, ...s });

// The direct-sync cases own only fake-main work, not chromeStore or its timers.
class SyncCase {
  closing = false;
  finished = false;
  body?: Promise<void>;
  primary?: { error: unknown };
  private finishing?: Promise<void>;
  stops: Array<() => void> = [];
  work: Array<{ promise: Promise<unknown>; release: () => void }> = [];

  constructor(readonly signal: AbortSignal) {}

  check() {
    if (this.signal.aborted) throw this.signal.reason;
    if (this.closing) throw new Error('Project-state sync case is closing.');
  }

  track(promise: Promise<unknown>, release: () => void) {
    this.work.push({ promise, release });
  }

  start(api: ProjectStateApi, target: Parameters<typeof startProjectStateSync>[1]) {
    this.check();
    const sync = startProjectStateSync(api, target);
    this.stops.push(sync.stop);
    return { send: (op: ProjectStateOp) => { this.check(); sync.send(op); } };
  }

  async until(assertion: () => void) {
    await vi.waitFor(() => { this.check(); assertion(); });
    this.check();
  }

  finish(): Promise<void> {
    this.finishing ??= this.drain();
    return this.finishing;
  }

  private async drain() {
    this.closing = true;
    if (this.signal.aborted) this.primary ??= { error: this.signal.reason };
    // A timed-out body's polling must finish before another case can start.
    if (this.body) await Promise.allSettled([this.body]);
    let failure: { error: unknown } | undefined;
    const attempt = (run: () => void) => {
      try { run(); } catch (error) { failure ??= { error }; }
    };
    for (const stop of this.stops) attempt(stop);
    // Stop before releasing unacknowledged work, so cleanup cannot publish state.
    // Actual consumer .then handlers were registered before this allSettled;
    // they are synchronous, so joining these promises also joins their reactions.
    let joined = 0;
    while (joined < this.work.length) {
      const batch = this.work.slice(joined);
      joined = this.work.length;
      for (const operation of batch) attempt(operation.release);
      await Promise.allSettled(batch.map((operation) => operation.promise));
    }
    this.finished = true;
    if (!this.primary && failure) throw failure.error;
  }
}

let directCase: SyncCase | undefined;
function owned(body: (owner: SyncCase) => Promise<void>) {
  return async () => {
    const owner = directCase!;
    const continuation = Promise.resolve().then(() => { owner.check(); return body(owner); });
    owner.body = continuation;
    try { await continuation; } catch (error) { owner.primary ??= { error }; throw error; }
  };
}

function expectReplacement(replace: ReturnType<typeof vi.fn<(value: ProjectState) => void>>, index: number, expected: ProjectState) {
  expect(replace.mock.calls.length).toBeGreaterThan(index);
  expect(replace.mock.calls[index][0]).toEqual(expected);
  expect(replace.mock.results[index]).toMatchObject({ type: 'return', value: undefined });
}

describe('startProjectStateSync (#2458)', () => {
  beforeEach(({ signal }) => {
    if (directCase && !directCase.finished) throw new Error('Previous project-state sync case has not drained.');
    directCase = new SyncCase(signal);
  });
  afterEach(() => directCase!.finish());

  it('holds ops until main answers the hydrate, then sends them in order on top of main\'s state', owned(async (owner) => {
    const main = fakeMain(owner);
    const appliedAtReplacement: Array<Array<[number, string]>> = [];
    const replace = vi.fn((_value: ProjectState) => { appliedAtReplacement.push(main.ops.map((op): [number, string] => [op.seq, op.op.type])); });
    const sync = owner.start(main.api, { legacy: () => state({ pinnedProjectIds: ['old'] }), replace });
    expect(main.hydrates[0].legacy.pinnedProjectIds).toEqual(['old']);

    sync.send({ type: 'setPinned', projectId: 'a', pinned: true });
    sync.send({ type: 'setIdleDays', days: 3 });
    expect(main.api.applyStateOp).not.toHaveBeenCalled();

    const hydrationIndex = replace.mock.calls.length;
    main.hydrates[0].resolve(state({ pinnedProjectIds: ['main'] }));
    await owner.until(() => expectReplacement(replace, hydrationIndex, state({ pinnedProjectIds: ['main', 'a'], idleDays: 3 })));
    expect(appliedAtReplacement[hydrationIndex]).toEqual([[1, 'setPinned'], [2, 'setIdleDays']]);
    expect(main.ops.map((o) => [o.seq, o.op.type])).toEqual([[1, 'setPinned'], [2, 'setIdleDays']]);
    expect(replace).toHaveBeenLastCalledWith(state({ pinnedProjectIds: ['main', 'a'], idleDays: 3 }));
  }));

  it('keeps unacknowledged ops on top of a phone\'s change, and drops them once acknowledged', owned(async (owner) => {
    const main = fakeMain(owner);
    const replace = vi.fn<(value: ProjectState) => void>();
    const sync = owner.start(main.api, { legacy: () => state(), replace });
    const hydrationIndex = replace.mock.calls.length;
    main.hydrates[0].resolve(state());
    await owner.until(() => expectReplacement(replace, hydrationIndex, state()));
    sync.send({ type: 'setPinned', projectId: 'mine', pinned: true });
    const clientId = main.ops[0].clientId;

    // A phone pinned another project before main got this window's op.
    main.broadcast({ state: state({ pinnedProjectIds: ['phone'] }), acked: {} });
    expect(replace).toHaveBeenLastCalledWith(state({ pinnedProjectIds: ['phone', 'mine'] }));

    // Main applied it: its state is now the whole truth.
    main.broadcast({ state: state({ pinnedProjectIds: ['phone', 'mine'] }), acked: { [clientId]: 1 } });
    main.broadcast({ state: state({ pinnedProjectIds: ['mine'] }), acked: { [clientId]: 1 } });
    expect(replace).toHaveBeenLastCalledWith(state({ pinnedProjectIds: ['mine'] }));
  }));

  it('drops an op main refused, and reports it', owned(async (owner) => {
    const main = fakeMain(owner);
    const replace = vi.fn<(value: ProjectState) => void>();
    const replacementsAtError: number[] = [];
    const onError = vi.fn((_error: unknown) => { replacementsAtError.push(replace.mock.calls.length); });
    const sync = owner.start(main.api, { legacy: () => state(), replace, onError });
    const hydrationIndex = replace.mock.calls.length;
    main.hydrates[0].resolve(state());
    await owner.until(() => expectReplacement(replace, hydrationIndex, state()));
    sync.send({ type: 'setPinned', projectId: 'a', pinned: true });
    const refused = new Error('no');
    const rollbackIndex = replace.mock.calls.length;
    main.ops[0].reject(refused);
    await owner.until(() => expect(onError).toHaveBeenCalled());
    expect(onError.mock.calls[0][0]).toBe(refused);
    expect(replacementsAtError[0]).toBe(rollbackIndex + 1);
    expectReplacement(replace, rollbackIndex, state());
    expect(replace).toHaveBeenLastCalledWith(state());
    expect(onError).toHaveBeenCalled();
  }));

  it('stays local when main has no project state', owned(async (owner) => {
    const main = fakeMain(owner);
    const replace = vi.fn();
    const onError = vi.fn<(error: unknown) => void>();
    const sync = owner.start(main.api, { legacy: () => state(), replace, onError });
    const unavailable = new Error('no handler');
    main.hydrates[0].reject(unavailable);
    await owner.until(() => expect(onError).toHaveBeenCalled());
    expect(onError.mock.calls[0][0]).toBe(unavailable);
    sync.send({ type: 'setPinned', projectId: 'a', pinned: true });
    expect(main.api.applyStateOp).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
  }));
});

describe('chromeStore with the main-process sync (#2458)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    useChromeStore.setState({ pinnedProjectIds: [], inactiveProjectIds: [], projectActivity: {}, idleDays: 7 });
  });
  afterEach(() => {
    connectProjectStateSync(undefined);
    try {
      vi.runAllTimers();
    } finally {
      vi.useRealTimers();
    }
  });

  it('hands main the localStorage copy, then shows main\'s state and keeps the cache current', async () => {
    localStorage.setItem(CHROME_STORAGE_KEY, JSON.stringify({ version: 2, sidebarWidth: 300, pinnedProjectIds: ['saved'], inactiveProjectIds: ['gone'], projectActivity: { saved: 5 }, idleDays: 14 }));
    // The new layout reads its saved width when the store loads, before this test wrote it.
    useChromeStore.setState({ sidebarWidth: 300 });
    const main = fakeMain();
    connectProjectStateSync(main.api);
    expect(main.hydrates[0].legacy).toEqual({ pinnedProjectIds: ['saved'], inactiveProjectIds: ['gone'], projectActivity: { saved: 5 }, idleDays: 14 });

    main.hydrates[0].resolve({ pinnedProjectIds: ['saved'], inactiveProjectIds: ['gone'], projectActivity: { saved: 5 }, idleDays: 14 });
    await vi.advanceTimersByTimeAsync(0);
    expect(useChromeStore.getState()).toMatchObject({ pinnedProjectIds: ['saved'], inactiveProjectIds: ['gone'], idleDays: 14 });

    // A phone pins a project: the sidebar and the localStorage cache follow.
    main.broadcast({ state: { pinnedProjectIds: ['saved', 'phone'], inactiveProjectIds: ['gone'], projectActivity: { saved: 5 }, idleDays: 14 }, acked: {} });
    expect(useChromeStore.getState().pinnedProjectIds).toEqual(['saved', 'phone']);
    await vi.advanceTimersByTimeAsync(400);
    expect(JSON.parse(localStorage.getItem(CHROME_STORAGE_KEY)!)).toMatchObject({ sidebarWidth: 300, pinnedProjectIds: ['saved', 'phone'] });
  });

  it('with the new layout off, a later lazy load keeps main\'s state over the older localStorage copy', async () => {
    vi.resetModules();
    const flag = await import('./chromeFlag');
    flag.useChromeFlagStore.setState({ enabled: false });
    const fresh = await import('./chromeStore');
    localStorage.setItem(CHROME_STORAGE_KEY, JSON.stringify({ version: 2, pinnedProjectIds: ['stale'], sidebarWidth: 300 }));
    const main = fakeMain();
    fresh.connectProjectStateSync(main.api);
    // Main holds no pins (unpinned since): the same as this window's untouched defaults.
    main.hydrates[0].resolve(state());
    await main.hydrates[0].promise;
    fresh.ensureChromeStateLoaded();
    expect(fresh.useChromeStore.getState()).toMatchObject({ pinnedProjectIds: [], sidebarWidth: 300 });
    fresh.connectProjectStateSync(undefined);
  });

  it('applies desktop actions at once and sends each one to main', async () => {
    const main = fakeMain();
    connectProjectStateSync(main.api);
    main.hydrates[0].resolve(state());
    await main.hydrates[0].promise;
    const store = useChromeStore.getState();
    store.togglePinned('p');
    store.markProjectInactive('p'); // pinned: refused, nothing sent
    store.markProjectInactive('q');
    store.markProjectActive('q', 1_000);
    store.markActivity('q', 2_000); // within the write interval: nothing sent
    store.setIdleDays(30);
    store.forgetProjects(['p']);
    expect(useChromeStore.getState()).toMatchObject({ pinnedProjectIds: [], inactiveProjectIds: [], projectActivity: { q: 1_000 }, idleDays: 30 });
    expect(main.ops.map((o) => o.op)).toEqual([
      { type: 'setPinned', projectId: 'p', pinned: true },
      { type: 'setInactive', projectId: 'q', inactive: true, at: expect.any(Number) },
      { type: 'setInactive', projectId: 'q', inactive: false, at: 1_000 },
      { type: 'setIdleDays', days: 30 },
      { type: 'forget', projectIds: ['p'] },
    ]);
  });
});
