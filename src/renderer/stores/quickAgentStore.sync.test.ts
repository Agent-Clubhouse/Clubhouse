import { describe, it, expect, vi, beforeEach, afterEach, type TestContext } from 'vitest';
import { connectFinishedQuickSync, useQuickAgentStore, type FinishedQuickAgentsApi } from './quickAgentStore';
import type { FinishedQuickAgentOp, FinishedQuickAgents, FinishedQuickAgentsChange } from '../../shared/finished-quick-agents';
import * as rendererLogger from '../plugins/renderer-logger';
import type { CompletedQuickAgent } from '../../shared/types';

/** A fake main: hydrate and op calls resolve when the test says, broadcasts are pushed by hand. */
function fakeMain(owner?: SyncCase) {
  let onChange: ((change: FinishedQuickAgentsChange) => void) | null = null;
  const hydrates: Array<{ legacy: FinishedQuickAgents; promise: Promise<FinishedQuickAgents>; resolve: (s: FinishedQuickAgents) => void; reject: (e: unknown) => void }> = [];
  const ops: Array<{ clientId: string; seq: number; op: FinishedQuickAgentOp; resolve: () => void; reject: (e: unknown) => void }> = [];
  const api: FinishedQuickAgentsApi = {
    hydrate: vi.fn((legacy) => {
      owner?.check();
      let complete!: (value: FinishedQuickAgents) => void;
      let refuse!: (error: unknown) => void;
      const promise = new Promise<FinishedQuickAgents>((resolve, reject) => { complete = resolve; refuse = reject; });
      hydrates.push({ legacy, promise, resolve: (value) => { owner?.check(); complete(value); }, reject: (error) => { owner?.check(); refuse(error); } });
      owner?.track(promise, () => complete({}));
      return promise;
    }),
    apply: vi.fn((clientId, seq, op) => {
      owner?.check();
      let release!: () => void;
      const promise = new Promise<void>((resolve, reject) => {
        release = resolve;
        ops.push({ clientId, seq, op, resolve: () => { owner?.check(); resolve(); }, reject: (error) => { owner?.check(); reject(error); } });
      });
      owner?.track(promise, release);
      return promise;
    }),
    onChanged: vi.fn((cb) => { onChange = cb; return () => { onChange = null; }; }),
  };
  owner?.restores.push(() => { onChange = null; });
  return { api, hydrates, ops, broadcast: (change: FinishedQuickAgentsChange) => { owner?.check(); onChange?.(change); } };
}
const rec = (id: string, projectId = 'p'): CompletedQuickAgent => ({
  id, projectId, name: `n-${id}`, mission: 'm', summary: null, filesModified: [], exitCode: 0, completedAt: 1,
});
const cached = (projectId: string) => JSON.parse(localStorage.getItem(`quick_completed_${projectId}`) ?? 'null');

// Only the four async cases own this instrumentation. The migration case is unchanged.
class SyncCase {
  closing = false;
  finished = false;
  body?: Promise<void>;
  primary?: { error: unknown };
  restores: Array<() => void> = [];
  private finishing?: Promise<void>;
  private expectedRefusal?: { promise: Promise<FinishedQuickAgents>; reason: unknown };
  private work: Array<{ promise: Promise<unknown>; release: () => void }> = [];

  constructor(readonly signal: AbortSignal) {}

  check() {
    if (this.signal.aborted) throw this.signal.reason;
    if (this.closing) throw new Error('Quick-agent sync case is closing.');
  }

  track(promise: Promise<unknown>, release: () => void) {
    this.work.push({ promise, release });
  }

  expectHydrationRefusal(promise: Promise<FinishedQuickAgents>, reason: unknown) {
    this.check();
    this.expectedRefusal = { promise, reason };
  }

  observeReplacement() {
    this.check();
    const original = useQuickAgentStore.getState();
    const storage = Object.keys(localStorage).map((key) => [key, localStorage.getItem(key)!] as const);
    this.restores.push(() => useQuickAgentStore.setState(original, true));
    this.restores.push(() => {
      localStorage.clear();
      for (const [key, value] of storage) localStorage.setItem(key, value);
    });
    const replace = vi.fn(original.replaceCompleted);
    useQuickAgentStore.setState({ replaceCompleted: replace });
    return replace;
  }

  start(api: FinishedQuickAgentsApi) {
    this.check();
    connectFinishedQuickSync(api);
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
    let failure: { error: unknown } | undefined;
    const attempt = (run: () => void) => {
      try { run(); } catch (error) { failure ??= { error }; }
    };
    // Fence sync before releasing any held mock work. A timed-out waiter checks
    // closing before assertions and again before its next synchronous actions.
    attempt(() => connectFinishedQuickSync(undefined));
    for (const operation of this.work) attempt(operation.release);
    if (this.body) {
      const [result] = await Promise.allSettled([this.body]);
      if (result.status === 'rejected') this.primary ??= { error: result.reason };
    }
    // The real sync registered its synchronous .then consumers before these
    // joins. No cache writes or consumer actions are detached from those callbacks.
    let joined = 0;
    while (joined < this.work.length) {
      const batch = this.work.slice(joined);
      joined = this.work.length;
      for (const operation of batch) attempt(operation.release);
      const results = await Promise.allSettled(batch.map((operation) => operation.promise));
      for (const [index, result] of results.entries()) {
        if (result.status !== 'rejected') continue;
        // Only this exact refused hydrate/value pair is intentional. Do not
        // swallow any apply rejection, or a different reason on that hydrate.
        const expected = this.expectedRefusal;
        if (expected && expected.promise === batch[index].promise && Object.is(expected.reason, result.reason)) continue;
        failure ??= { error: result.reason };
      }
    }
    for (const restore of this.restores) attempt(restore);
    this.finished = true;
    if (!this.primary && failure) throw failure.error;
  }
}

let activeCase: SyncCase | undefined;
function owned(body: (owner: SyncCase) => Promise<void>) {
  return async ({ signal }: TestContext) => {
    const owner = new SyncCase(signal);
    activeCase = owner;
    const continuation = Promise.resolve().then(() => { owner.check(); return body(owner); });
    owner.body = continuation;
    try { await continuation; } catch (error) { owner.primary ??= { error }; throw error; }
  };
}

function expectReplacement(replace: ReturnType<typeof vi.fn<(value: FinishedQuickAgents) => void>>, index: number, expected: FinishedQuickAgents) {
  expect(replace.mock.calls.length).toBeGreaterThan(index);
  expect(replace.mock.calls[index][0]).toEqual(expected);
  expect(replace.mock.results[index]).toMatchObject({ type: 'return', value: undefined });
}

describe('quickAgentStore with the main-process sync (#2467)', () => {
  beforeEach(() => {
    if (activeCase && !activeCase.finished) throw new Error('Previous quick-agent sync case has not drained.');
    activeCase = undefined;
    localStorage.clear();
    useQuickAgentStore.setState({ completedAgents: {}, selectedCompletedId: null });
  });
  afterEach(async () => {
    if (activeCase) await activeCase.finish();
    else connectFinishedQuickSync(undefined);
  });

  it('hands main every project\'s localStorage list, once, as the migration source', () => {
    localStorage.setItem('quick_completed_p', JSON.stringify([rec('b'), rec('a')]));
    localStorage.setItem('quick_completed_q', JSON.stringify([rec('c', 'q')]));
    localStorage.setItem('quick_completed_broken', '{not json');
    localStorage.setItem('clubhouse_chrome_v2', JSON.stringify({ pinnedProjectIds: [] }));
    const main = fakeMain();
    connectFinishedQuickSync(main.api);
    expect(main.hydrates).toHaveLength(1);
    expect(main.hydrates[0].legacy).toEqual({ p: [rec('b'), rec('a')], q: [rec('c', 'q')], broken: [] });
  });

  it('shows main\'s lists and keeps the localStorage cache current, including a phone\'s dismissal', owned(async (owner) => {
    const replace = owner.observeReplacement();
    localStorage.setItem('quick_completed_p', JSON.stringify([rec('a')]));
    useQuickAgentStore.getState().loadCompleted('p');
    const main = fakeMain(owner);
    owner.start(main.api);
    // Another window or an earlier launch already moved the lists into main.
    const hydrationIndex = replace.mock.calls.length;
    main.hydrates[0].resolve({ p: [rec('b'), rec('a')], q: [rec('c', 'q')] });
    await owner.until(() => expectReplacement(replace, hydrationIndex, { p: [rec('b'), rec('a')], q: [rec('c', 'q')] }));
    expect(useQuickAgentStore.getState().completedAgents).toEqual({ p: [rec('b'), rec('a')], q: [rec('c', 'q')] });
    expect(cached('p')).toEqual([rec('b'), rec('a')]);

    main.broadcast({ state: { p: [rec('a')], q: [] }, acked: {} });
    expect(useQuickAgentStore.getState().completedAgents).toEqual({ p: [rec('a')], q: [] });
    expect(cached('p')).toEqual([rec('a')]);
    expect(cached('q')).toEqual([]);
  }));

  it('applies desktop actions at once and sends each one to main', owned(async (owner) => {
    const replace = owner.observeReplacement();
    const main = fakeMain(owner);
    owner.start(main.api);
    const hydrationIndex = replace.mock.calls.length;
    main.hydrates[0].resolve({});
    await owner.until(() => expectReplacement(replace, hydrationIndex, {}));
    const store = useQuickAgentStore.getState();
    store.addCompleted(rec('a'));
    store.addCompleted(rec('b'));
    store.addCompleted(rec('a')); // already listed: kept once
    store.dismissCompleted('p', 'a');
    store.dismissCompleted('p', 'missing');
    store.clearCompleted('p');
    store.clearCompleted('p');
    expect(useQuickAgentStore.getState().completedAgents).toEqual({ p: [] });
    expect(cached('p')).toEqual([]);
    // Even ones that change nothing here: main may hold a list this window hasn't loaded, and ops are idempotent.
    expect(main.ops.map((o) => o.op)).toEqual([
      { type: 'add', record: rec('a') },
      { type: 'add', record: rec('b') },
      { type: 'add', record: rec('a') },
      { type: 'dismiss', projectId: 'p', agentId: 'a' },
      { type: 'dismiss', projectId: 'p', agentId: 'missing' },
      { type: 'clear', projectId: 'p' },
      { type: 'clear', projectId: 'p' },
    ]);
    expect(main.ops.map((o) => o.seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  }));

  it('keeps a quick agent that finished here on top of a phone\'s change main hasn\'t seen it in yet', owned(async (owner) => {
    const replace = owner.observeReplacement();
    const main = fakeMain(owner);
    owner.start(main.api);
    const hydrationIndex = replace.mock.calls.length;
    main.hydrates[0].resolve({ p: [rec('old')] });
    await owner.until(() => expectReplacement(replace, hydrationIndex, { p: [rec('old')] }));
    useQuickAgentStore.getState().addCompleted(rec('new'));
    const clientId = main.ops[0].clientId;

    // The phone cleared the list before main got this window's add.
    main.broadcast({ state: { p: [] }, acked: {} });
    expect(useQuickAgentStore.getState().completedAgents.p).toEqual([rec('new')]);

    main.broadcast({ state: { p: [rec('new')] }, acked: { [clientId]: 1 } });
    main.broadcast({ state: { p: [] }, acked: { [clientId]: 1 } });
    expect(useQuickAgentStore.getState().completedAgents.p).toEqual([]);
  }));

  it('stays local, as before, when main has no lists', owned(async (owner) => {
    const replace = owner.observeReplacement();
    const main = fakeMain(owner);
    owner.start(main.api);
    // Observe the real target's error handler without starting logger/telemetry work.
    const log = vi.spyOn(rendererLogger, 'rendererLog').mockImplementation(() => {});
    owner.restores.push(() => log.mockRestore());
    const errorIndex = log.mock.calls.length;
    const unavailable = new Error('no handler');
    owner.expectHydrationRefusal(main.hydrates[0].promise, unavailable);
    main.hydrates[0].reject(unavailable);
    await owner.until(() => {
      expect(log.mock.calls.length).toBeGreaterThan(errorIndex);
      expect(log.mock.calls[errorIndex]).toEqual(['store:quickAgent', 'warn', 'Finished quick agents could not sync with main', { meta: { error: 'no handler' } }]);
      expect(log.mock.results[errorIndex]).toMatchObject({ type: 'return', value: undefined });
    });
    expect(replace).not.toHaveBeenCalled();
    useQuickAgentStore.getState().addCompleted(rec('a'));
    expect(useQuickAgentStore.getState().completedAgents.p).toEqual([rec('a')]);
    expect(cached('p')).toEqual([rec('a')]);
    expect(main.api.apply).not.toHaveBeenCalled();
    // A rejected hydrate must leave sync stopped, not just buffer this local op.
    main.broadcast({ state: { q: [rec('remote', 'q')] }, acked: {} });
    expect(useQuickAgentStore.getState().completedAgents).toEqual({ p: [rec('a')] });
    expect(cached('q')).toBeNull();
    expect(replace).not.toHaveBeenCalled();
  }));
});
