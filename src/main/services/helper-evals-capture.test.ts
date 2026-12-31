/** What a helper's eval says it used, from real usage-store files to the stored record (#5937). */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HelperEvalTokenTotals, HelperLifecycleEvalRecord } from '../../shared/helper-evals';
import type { HelperDecisionRecord } from '../../shared/telemetry/helper-usage-contract';

const getGithubRepoMock = vi.fn(async (): Promise<string | null> => 'acme/app');
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./base-dir', () => ({ getBaseDirPath: () => '/nonexistent-base-dir' }));
vi.mock('./git-service', () => ({ getGithubRepo: (...args: unknown[]) => getGithubRepoMock(...(args as [])) }));
vi.mock('./agent-runtime/registry', () => ({ getAgentRuntime: (id: string) => runtimes[id] }));

import { appLog } from './log-service';
import {
  captureHelperContextCleared, captureHelperPullRequests, captureHelperTurnCutOff, captureHelperUsage, isHelperMidTurn, _resetHelperEvalsCaptureForTesting,
} from './helper-evals-capture';
import { HelperEvalsStore, _setHelperEvalsStoreForTesting } from './helper-evals-store';
import type { HelperUsageReading } from './helper-evals-usage';
import * as usageStore from './usage-attribution-store';
import { recordUsageTurn, startUsageStore, _resetUsageStoreForTesting } from './usage-attribution-store';
import { removeTestTempDirSync } from '../../../test/temp-dir';

const runtimes: Record<string, { kind: string; getState(): string }> = {};
const DAY = 24 * 60 * 60_000;
const CHECKS = { dirty: 0, unpushed: 0, unmerged: 0 };
const NOTHING: HelperEvalTokenTotals = { input: null, cachedInput: null, cacheWrite: null, output: null, reasoning: null };
const realNow = Date.now;

let base: string;
let usageDir: string;
let clock: number;
let recording: boolean;
let store: HelperEvalsStore;
/** Readings put on a record so far: the captures themselves return nothing to wait for. */
let recorded: number;
let turnNumber: number;

const decision: HelperDecisionRecord = {
  decisionId: 'decision', decidedAtMs: 0, policyVersion: 9, mode: 'auto', outcome: 'chosen',
  requested: { provider: 'auto', model: null, effort: null, difficulty: 'medium' },
  resolved: { provider: 'copilot-cli', model: 'model-a', effort: null, difficulty: 'medium' },
  settings: { autoEnabled: true, enabledProviders: 1 },
  candidates: [{ provider: 'copilot-cli', eligible: true, chosen: true, load: { live: 0, reserved: 0 } }],
};

function openStore(retentionDays?: number): void {
  store = new HelperEvalsStore({ baseDir: base, now: () => clock, retentionDays });
  const write = store.recordUsage.bind(store);
  store.recordUsage = async (...args) => { await write(...args); recorded++; };
  _setHelperEvalsStoreForTesting(store);
}

beforeEach(async () => {
  base = fs.mkdtempSync(path.join(os.tmpdir(), 'helper-usage-'));
  usageDir = path.join(base, 'usage');
  clock = Date.parse('2026-12-10T10:00:00.000Z');
  Date.now = () => clock;
  recording = true;
  recorded = 0;
  turnNumber = 0;
  getGithubRepoMock.mockReset().mockResolvedValue('acme/app');
  openStore();
  startUsageStore({ dir: usageDir, recording: () => recording });
});
afterEach(async () => {
  await store.flush();
  _resetHelperEvalsCaptureForTesting();
  _resetUsageStoreForTesting();
  _setHelperEvalsStoreForTesting();
  Date.now = realNow;
  removeTestTempDirSync(base);
});

async function startHelper(helperId = 'helper'): Promise<void> {
  await store.start({ helperId, parentAgentId: 'parent', projectId: 'project', crossProject: false, task: 'Fix it', decision });
  await store.spawn(helperId, 'started');
}

/** One finished turn, a minute later. Reported whole, subagents included, unless `extra` says otherwise. */
function turn(extra: Record<string, unknown> = {}): void {
  clock += 60_000;
  turnNumber++;
  recordUsageTurn({
    recordId: `record-${turnNumber}`, agentId: 'helper', sessionId: 's', turnId: `turn-${turnNumber}`, kind: 'turn', driver: 'copilot_sdk',
    provider: 'copilot-cli', model: 'model-a', source: 'summed_calls', scope: 'inclusive', completeness: 'complete', stopReason: 'end_turn',
    input: 100, cachedInput: 60, output: 10, ...extra,
  }, clock);
}

async function settled(count: number): Promise<HelperLifecycleEvalRecord['execution']> {
  while (recorded < count) await new Promise((resolve) => setImmediate(resolve));
  return (await store.read('helper'))!.execution;
}

async function capture(options?: { final?: boolean }): Promise<HelperLifecycleEvalRecord['execution']> {
  clock += 1_000;
  captureHelperUsage('helper', options);
  return settled(recorded + 1);
}

async function dispose(): Promise<HelperLifecycleEvalRecord['execution']> {
  clock += 1_000;
  await store.dispose('helper', false, CHECKS);
  return capture({ final: true });
}

describe('helper usage capture', () => {
  it('adds up several turns, and calls them complete once the helper is disposed', async () => {
    await startHelper();
    turn();
    turn({ input: 200, cachedInput: 0, output: 5, reasoning: 3 });
    turn({ agentId: 'someone-else' });
    const used = await dispose();
    expect(used).toMatchObject({
      turns: 2, turnsWithoutUsage: 0, tokenCoverage: 'complete',
      tokens: { input: 300, cachedInput: 60, cacheWrite: null, output: 15, reasoning: 3 },
      usage: { lines: 2, gaps: [] },
    });
  });

  it('never adds running totals to turns', async () => {
    await startHelper();
    turn();
    turn({ kind: 'final', input: 9_000, output: 900 });
    turn({ source: 'provider_session_cumulative', input: 9_000, output: 900 });
    expect(await dispose()).toMatchObject({ turns: 1, tokens: { input: 100, output: 10 }, tokenCoverage: 'complete' });
  });

  it('keeps each model apart after a wake on another model', async () => {
    await startHelper();
    turn();
    await store.wake('helper');
    await store.reroute('helper', { ...decision, decisionId: 'next', resolved: { ...decision.resolved, model: 'model-b' } });
    await store.spawn('helper', 'started');
    turn({ sessionId: 's2', model: 'model-b', input: 7, cachedInput: undefined, output: 1 });
    const used = await dispose();
    expect(used).toMatchObject({ turns: 2, tokens: { input: 107, output: 11 }, tokenCoverage: 'complete' });
    expect(used.usage?.byModel).toEqual([
      { provider: 'copilot-cli', model: 'model-a', tokens: { ...NOTHING, input: 100, cachedInput: 60, output: 10 } },
      { provider: 'copilot-cli', model: 'model-b', tokens: { ...NOTHING, input: 7, output: 1 } },
    ]);
  });

  it('says none, not zero, without a usage store', async () => {
    _resetUsageStoreForTesting();
    await startHelper();
    const used = await dispose();
    expect(used).toMatchObject({ turns: null, turnsWithoutUsage: null, tokens: NOTHING, tokenCoverage: 'none' });
    expect(used.usage?.gaps).toEqual(['no_store', 'no_turns']);
  });

  it('says none, not zero, when recording is on but no turn finished', async () => {
    await startHelper();
    const used = await dispose();
    expect(used).toMatchObject({ turns: null, tokens: NOTHING, tokenCoverage: 'none' });
    expect(used.usage?.gaps).toEqual(['no_turns']);
  });

  it('is partial after a break: what was recorded counts, and the gap is named', async () => {
    await startHelper();
    turn();
    recording = false;
    turn({ input: 5_000 });
    recording = true;
    turn();
    const used = await dispose();
    expect(used).toMatchObject({ turns: 2, tokens: { input: 200 }, tokenCoverage: 'partial' });
    expect(used.usage?.gaps).toEqual(['not_recorded']);
  });

  it('is partial when a day has a damaged line', async () => {
    await startHelper();
    turn();
    fs.appendFileSync(path.join(usageDir, 'usage-2026-12-10.jsonl'), '{"ts":"2026-\n');
    const used = await dispose();
    expect(used).toMatchObject({ tokens: { input: 100 }, tokenCoverage: 'partial' });
    expect(used.usage?.gaps).toEqual(['damaged_day']);
  });

  it('replaces the hand-off figures at disposal, with the turns since', async () => {
    await startHelper();
    turn();
    const atHandoff = await capture();
    expect(atHandoff).toMatchObject({ turns: 1, tokens: { input: 100 }, tokenCoverage: 'partial' });
    expect(atHandoff.usage?.gaps).toEqual(['not_disposed']);
    turn();
    expect(await dispose()).toMatchObject({ turns: 2, tokens: { input: 200, output: 20 }, tokenCoverage: 'complete' });
  });

  it('is not complete when some starts left nothing, chat turns or not', async () => {
    await startHelper();
    turn();
    for (let i = 0; i < 3; i++) { await store.wake('helper'); await store.spawn('helper', 'started'); }
    const used = await dispose();
    expect(used).toMatchObject({ runCount: 4, turns: 1, tokenCoverage: 'partial' });
    expect(used.usage?.gaps).toEqual(['run_missing']);
  });

  it.each([
    ['a session that several starts may share', 2, ['s', 's']],
    ['more sessions than starts, which could hide a missing one', 1, ['s', 's2']],
    ['a line without a session', 1, ['s', undefined]],
  ])('errs towards partial for %s', async (_name, starts, sessions) => {
    await startHelper();
    for (let i = 1; i < starts; i++) await store.spawn('helper', 'started');
    for (const sessionId of sessions) turn({ sessionId });
    expect((await dispose()).usage?.gaps).toEqual(['run_missing']);
  });

  it('is not complete when the disposal cut a turn off', async () => {
    await startHelper();
    turn();
    captureHelperTurnCutOff('helper');
    const used = await dispose();
    expect(used).toMatchObject({ turnCutOff: true, tokenCoverage: 'partial' });
    expect(used.usage?.gaps).toEqual(['turn_cut_off']);
  });

  it('tells an open chat turn from an idle chat, a starting one, a terminal and no runtime', () => {
    const midTurn = (kind: string, state: string) => { runtimes.helper = { kind, getState: () => state }; return isHelperMidTurn('helper'); };
    expect([midTurn('chat', 'running'), midTurn('chat', 'waiting_permission')]).toEqual([true, true]);
    expect([midTurn('chat', 'idle'), midTurn('chat', 'starting'), midTurn('pty', 'running'), isHelperMidTurn('nobody')]).toEqual([false, false, false, false]);
    runtimes.helper = { kind: 'chat', getState: () => { throw new Error('gone'); } };
    expect(isHelperMidTurn('helper')).toBe(false);
  });

  it('keeps the final reading when an older, slower one finishes after it', async () => {
    await startHelper();
    const startedAtMs = clock;
    turn();
    const final = await dispose();
    await store.recordUsage('helper', { startedAtMs, finishedAtMs: clock + 5_000, records: [] });
    await store.recordUsage('helper', { startedAtMs, finishedAtMs: clock + 5_000 });
    expect((await store.read('helper'))!.execution).toEqual(final);
  });

  it('adds nothing when repeated', async () => {
    await startHelper();
    turn();
    const once = await dispose();
    const again = await capture({ final: true });
    const untimed = (used: typeof once) => ({ ...used, usage: { ...used.usage, capturedAtMs: 0, startedAtMs: 0 } });
    expect(untimed(again)).toEqual(untimed(once));
  });

  it('takes in a line that arrives after the disposal', async () => {
    await startHelper();
    turn();
    await dispose();
    const before = recorded;
    turn();
    expect(await settled(before + 1)).toMatchObject({ turns: 2, tokens: { input: 200 }, tokenCoverage: 'complete' });
  });

  it('keeps the earlier figures, no longer as complete, when the store can\'t be read', async () => {
    await startHelper();
    turn();
    await dispose();
    fs.rmSync(usageDir, { recursive: true });
    fs.writeFileSync(usageDir, 'not a folder');
    const used = await capture();
    expect(used).toMatchObject({ turns: 1, tokens: { input: 100 }, tokenCoverage: 'partial' });
    expect(used.usage?.gaps).toEqual(['read_failed']);
  });

  it('carries figures over when their day has aged out of the store, and adds only newer turns', async () => {
    openStore(365);
    await usageStore.setUsageRetentionDays(usageDir, 90, clock);
    await startHelper();
    turn();
    await capture();
    clock += 95 * DAY;
    turn({ model: 'model-b', input: 1, cachedInput: 0, output: 1 });
    for (let i = 0; i < 2; i++) {
      const used = i === 0 ? await dispose() : await capture();
      expect(used).toMatchObject({ turns: 2, tokens: { input: 101, output: 11 }, tokenCoverage: 'partial', usage: { lines: 2 } });
      expect(used.usage?.gaps).toEqual(['not_recorded', 'history_lost']);
      expect(used.usage?.byModel?.map((row) => [row.model, row.tokens.input])).toEqual([['model-a', 100], ['model-b', 1]]);
    }
  });

  it('is partial for a helper older than the store reaches', async () => {
    openStore(365);
    await usageStore.setUsageRetentionDays(usageDir, 90, clock);
    await startHelper();
    turn();
    clock += 95 * DAY;
    turn();
    const used = await dispose();
    expect(used).toMatchObject({ turns: 1, tokenCoverage: 'partial' });
    expect(used.usage?.gaps).toEqual(['not_recorded']);
  });

  it.each([
    ['main', 'subagents_excluded'],
    ['unscoped', 'subagents_unknown'],
  ])('is partial when the figures are %s', async (scope, gap) => {
    await startHelper();
    turn({ scope });
    const used = await dispose();
    expect(used.tokenCoverage).toBe('partial');
    expect(used.usage?.gaps).toEqual([gap]);
  });

  it('is partial when some turns, or some figures, are missing', async () => {
    await startHelper();
    turn();
    turn({ input: undefined, cachedInput: undefined, output: undefined, completeness: 'none' });
    turn({ input: undefined, cachedInput: undefined, output: 4, completeness: 'partial' });
    const used = await dispose();
    expect(used).toMatchObject({ turns: 3, turnsWithoutUsage: 1, tokens: { input: 100, output: 14 }, tokenCoverage: 'partial' });
    expect(used.usage?.gaps).toEqual(['turns_without_usage', 'figures_incomplete']);
  });

  it('says not_supported for a CLI that reports no figures', async () => {
    await startHelper();
    const unreported = { kind: 'run', driver: 'terminal', stopReason: 'exited', input: undefined, cachedInput: undefined, output: undefined, completeness: 'none', scope: 'unscoped' };
    turn({ ...unreported, coverage: 'not_supported' });
    expect(await dispose()).toMatchObject({ turns: null, tokens: NOTHING, tokenCoverage: 'not_supported' });
  });

  it('says none for a readable CLI whose figures weren\'t found', async () => {
    await startHelper();
    turn({ kind: 'run', driver: 'terminal', stopReason: 'exited', input: undefined, cachedInput: undefined, output: undefined, completeness: 'none', scope: 'unscoped', coverage: 'no_session' });
    expect(await dispose()).toMatchObject({ tokens: NOTHING, tokenCoverage: 'none' });
  });

  it('doesn\'t count a terminal run as a turn, and notices a run whose line is missing', async () => {
    await startHelper();
    turn({ kind: 'run', driver: 'terminal', stopReason: 'exited' });
    await store.wake('helper');
    await store.spawn('helper', 'started');
    const used = await dispose();
    expect(used).toMatchObject({ turns: null, turnsWithoutUsage: null, tokens: { input: 100 }, tokenCoverage: 'partial' });
    expect(used.usage?.gaps).toEqual(['run_missing']);
  });

  it.each([
    ['chat crash (error)', { kind: 'turn', stopReason: 'error' }],
    ['terminal non-zero exit', { kind: 'run', driver: 'terminal', stopReason: 'exited_with_error' }],
  ])('never reads %s as complete', async (_label, extra) => {
    await startHelper();
    turn(extra);
    const used = await dispose();
    expect(used.tokenCoverage).toBe('partial');
    expect(used.usage?.gaps).toContain('turn_incomplete');
  });

  it('keeps older on-disk lines without stopReason readable while marking outcome unknown', async () => {
    await startHelper();
    turn({ stopReason: undefined });
    const used = await dispose();
    expect(used).toMatchObject({ turns: 1, tokens: { input: 100, output: 10 }, tokenCoverage: 'partial' });
    expect(used.usage?.gaps).toEqual(['turn_outcome_unknown']);
  });

  it('detects a lost older turn even when another turn was written while the earlier reading was under way', async () => {
    await startHelper();
    // T1 recorded before the first reading begins.
    const t1At = clock + 60_000;
    const t1 = {
      ts: new Date(t1At).toISOString(), ns: 'core:usage', msg: 'Usage turn',
      meta: {
        recordId: 'r-1', agentId: 'helper', sessionId: 's', turnId: 't-1', kind: 'turn', driver: 'copilot_sdk',
        provider: 'copilot-cli', model: 'model-a', source: 'summed_calls', scope: 'inclusive', completeness: 'complete',
        stopReason: 'end_turn', input: 100, cachedInput: 60, output: 10,
      },
    };
    // Reading R1 starts at t1At + 10s, sees only [T1], and finishes at t1At + 20s.
    // T2 is written at t1At + 15s (DURING R1, so R1 missed it, yet t2At <= R1.capturedAtMs!).
    const r1Start = t1At + 10_000;
    const t2At = t1At + 15_000;
    const r1Finish = t1At + 20_000;
    const t2 = {
      ts: new Date(t2At).toISOString(), ns: 'core:usage', msg: 'Usage turn',
      meta: {
        recordId: 'r-2', agentId: 'helper', sessionId: 's', turnId: 't-2', kind: 'turn', driver: 'copilot_sdk',
        provider: 'copilot-cli', model: 'model-a', source: 'summed_calls', scope: 'inclusive', completeness: 'complete',
        stopReason: 'end_turn', input: 200, cachedInput: 0, output: 20,
      },
    };
    await store.recordUsage('helper', { startedAtMs: r1Start, finishedAtMs: r1Finish, records: [t1], gaps: [] });
    expect((await store.read('helper'))!.execution).toMatchObject({ turns: 1, tokens: { input: 100, output: 10 } });

    // Now the store loses T1 (e.g. older day pruned/truncated), leaving only [T2].
    // The count in store (1) matches earlier.lines (1) and t2At <= earlier.capturedAtMs.
    clock = r1Finish + 5_000;
    await store.dispose('helper', false, CHECKS);
    await store.recordUsage('helper', { startedAtMs: clock + 1_000, finishedAtMs: clock + 2_000, records: [t2], gaps: [] });
    const afterLoss = (await store.read('helper'))!.execution;
    expect(afterLoss).toMatchObject({
      turns: 2,
      tokens: { input: 300, cachedInput: 60, output: 30 },
      tokenCoverage: 'partial',
      usage: { lines: 2 },
    });
    expect(afterLoss.usage?.gaps).toEqual(['history_lost']);

    // Repeating the reading with still only [T2] in the store neither double-counts T2 nor drops T1.
    await store.recordUsage('helper', { startedAtMs: clock + 3_000, finishedAtMs: clock + 4_000, records: [t2], gaps: [] });
    expect((await store.read('helper'))!.execution).toMatchObject({
      turns: 2,
      tokens: { input: 300, cachedInput: 60, output: 30 },
      tokenCoverage: 'partial',
      usage: { lines: 2 },
    });
  });

  it('coalesces overlapping hand-off and disposal readings into one day-file scan when no turn arrives mid-scan', async () => {
    await startHelper();
    turn();
    const realRead = usageStore.readStoredUsage;
    let releaseScan!: () => void;
    let scanEntered!: () => void;
    const entered = new Promise<void>((resolve) => { scanEntered = resolve; });
    const spy = vi.spyOn(usageStore, 'readStoredUsage').mockImplementation(async (files, each) => {
      scanEntered();
      await new Promise<void>((resolve) => { releaseScan = resolve; });
      return realRead(files, each);
    });
    try {
      const before = recorded;
      clock += 1_000;
      captureHelperUsage('helper');
      await entered;
      // Disposal arrives while the hand-off scan is still in flight.
      clock += 1_000;
      await store.dispose('helper', false, CHECKS);
      captureHelperUsage('helper', { final: true });
      releaseScan();
      const used = await settled(before + 1);
      await store.flush();
      expect(spy).toHaveBeenCalledTimes(1);
      expect(used).toMatchObject({ turns: 1, tokens: { input: 100, output: 10 }, tokenCoverage: 'complete' });
      expect(used.usage?.gaps).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it('runs a trailing scan when a turn is written while an overlapping scan is in flight', async () => {
    await startHelper();
    turn();
    const realRead = usageStore.readStoredUsage;
    let releaseFirst!: () => void;
    let firstEntered!: () => void;
    const entered = new Promise<void>((resolve) => { firstEntered = resolve; });
    let calls = 0;
    const spy = vi.spyOn(usageStore, 'readStoredUsage').mockImplementation(async (files, each) => {
      calls++;
      if (calls === 1) {
        // Snapshot files before the concurrent turn arrives, then pause before returning.
        const result = await realRead(files, each);
        firstEntered();
        await new Promise<void>((resolve) => { releaseFirst = resolve; });
        return result;
      }
      return realRead(files, each);
    });
    try {
      const before = recorded;
      clock += 1_000;
      captureHelperUsage('helper');
      await entered;
      // A turn is written and the helper is disposed while the first scan is still in flight.
      turn({ input: 250, cachedInput: 0, output: 25 });
      clock += 1_000;
      await store.dispose('helper', false, CHECKS);
      captureHelperUsage('helper', { final: true });
      releaseFirst();
      const used = await settled(before + 2);
      expect(spy).toHaveBeenCalledTimes(2);
      expect(used).toMatchObject({ turns: 2, tokens: { input: 350, output: 35 }, tokenCoverage: 'complete' });
      expect(used.usage?.gaps).toEqual([]);
    } finally {
      spy.mockRestore();
    }
  });

  it('shares one day-file scan across multiple helpers captured together without cross-polluting damaged days', async () => {
    await startHelper('helper-old');
    turn({ agentId: 'helper-old' });
    fs.appendFileSync(path.join(usageDir, 'usage-2026-12-10.jsonl'), '{"ts":"2026-\n');
    clock += DAY;
    await startHelper('helper-new');
    turn({ agentId: 'helper-new', input: 50, cachedInput: 0, output: 5 });
    clock += 1_000;
    await store.dispose('helper-old', false, CHECKS);
    await store.dispose('helper-new', false, CHECKS);

    const spy = vi.spyOn(usageStore, 'readStoredUsage');
    try {
      const before = recorded;
      captureHelperUsage('helper-old', { final: true });
      captureHelperUsage('helper-new', { final: true });
      while (recorded < before + 2) await new Promise((resolve) => setImmediate(resolve));
      expect(spy).toHaveBeenCalledTimes(1);
      expect((await store.read('helper-old'))!.execution).toMatchObject({ tokenCoverage: 'partial', usage: { gaps: ['damaged_day'] } });
      expect((await store.read('helper-new'))!.execution).toMatchObject({ turns: 1, tokens: { input: 50, output: 5 }, tokenCoverage: 'complete', usage: { gaps: [] } });
    } finally {
      spy.mockRestore();
    }
  });

  it('counts clearing a chat context as a new start so an unlogged earlier run is not hidden as complete', async () => {
    await startHelper();
    // First session left no usage line; context is cleared and the second session logs a turn.
    captureHelperContextCleared('helper');
    await store.flush();
    turn({ sessionId: 's2' });
    const unlogged = await dispose();
    expect(unlogged).toMatchObject({ runCount: 2, turns: 1, tokenCoverage: 'partial' });
    expect(unlogged.usage?.gaps).toEqual(['run_missing']);

    // When both sessions leave turns, coverage is still complete.
    await startHelper('helper-both');
    turn({ agentId: 'helper-both', sessionId: 's1' });
    captureHelperContextCleared('helper-both');
    await store.flush();
    turn({ agentId: 'helper-both', sessionId: 's2' });
    clock += 1_000;
    await store.dispose('helper-both', false, CHECKS);
    const before = recorded;
    captureHelperUsage('helper-both', { final: true });
    while (recorded < before + 1) await new Promise((resolve) => setImmediate(resolve));
    expect((await store.read('helper-both'))!.execution).toMatchObject({ runCount: 2, turns: 2, tokenCoverage: 'complete', usage: { gaps: [] } });
  });

  it('does nothing for a helper without a record', async () => {
    vi.mocked(appLog).mockClear();
    captureHelperUsage('stranger');
    await startHelper();
    await dispose();
    expect(await store.read('stranger')).toBeUndefined();
    expect(appLog).not.toHaveBeenCalled();
  });

  it('reports no_store when usage store is configured with recording off and no files exist', async () => {
    recording = false;
    startUsageStore({ dir: path.join(base, 'empty-usage'), recording: () => recording });
    await startHelper();
    const used = await dispose();
    expect(used.usage?.gaps).toEqual(['no_store', 'no_turns']);
  });
});

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i++) await new Promise((resolve) => setImmediate(resolve));
}

function makeFakeStore(createdAtMs: number) {
  const known = new Map<string, { execution: { createdAtMs: number } }>();
  const readings: Array<{ helperId: string; reading: HelperUsageReading }> = [];
  const readGates = new Map<string, Deferred<void>[]>();
  const recordGates: Deferred<void>[] = [];
  const readingWaiters: Array<{ target: number; resolve: () => void }> = [];
  let flushGate: Deferred<void> | null = null;
  let flushCalls = 0;
  let flushReject: Error | null = null;

  const notifyWaiters = () => {
    for (let i = readingWaiters.length - 1; i >= 0; i--) {
      if (readings.length >= readingWaiters[i].target) {
        const w = readingWaiters.splice(i, 1)[0];
        w.resolve();
      }
    }
  };

  const fake = {
    known,
    readings,
    readGates,
    recordGates,
    add(id: string, created = createdAtMs) {
      known.set(id, { execution: { createdAtMs: created } });
    },
    waitForReadings(target: number): Promise<void> {
      if (readings.length >= target) return Promise.resolve();
      return new Promise((resolve) => readingWaiters.push({ target, resolve }));
    },
    gateRead(id: string): Deferred<void> {
      const gate = deferred<void>();
      const list = readGates.get(id) ?? [];
      list.push(gate);
      readGates.set(id, list);
      return gate;
    },
    gateFlush(): Deferred<void> {
      flushGate = deferred<void>();
      return flushGate;
    },
    setFlushReject(err: Error | null) {
      flushReject = err;
    },
    getFlushCalls: () => flushCalls,
    async read(id: string) {
      const gate = readGates.get(id)?.shift();
      if (gate) await gate.promise;
      return known.get(id);
    },
    async recordUsage(helperId: string, reading: HelperUsageReading) {
      const gate = recordGates.shift();
      if (gate) await gate.promise;
      readings.push({ helperId, reading });
      notifyWaiters();
    },
    async flush() {
      flushCalls++;
      if (flushGate) {
        const g = flushGate;
        flushGate = null;
        await g.promise;
      }
      if (flushReject) throw flushReject;
    },
  };
  return fake;
}

describe('capture coalescing, caps, and failure recovery', () => {
  it('enforces the 64-helper FIFO watch cap and ignores turns for unwatched or non-final helpers', async () => {
    const fake = makeFakeStore(clock);
    fake.add('h-0');
    fake.add('h-1');
    fake.add('non-final');
    _setHelperEvalsStoreForTesting(fake as unknown as HelperEvalsStore);

    // Non-final capture must NOT subscribe the helper to late turns.
    captureHelperUsage('non-final');
    await fake.waitForReadings(1);
    turn({ agentId: 'non-final' });

    // Register 64 final helpers: h-0 (oldest), h-1 (second), plus 62 others.
    captureHelperUsage('h-0', { final: true });
    captureHelperUsage('h-1', { final: true });
    for (let i = 2; i < 64; i++) captureHelperUsage(`filler-${i}`, { final: true });
    await fake.waitForReadings(3);
    expect(fake.readings.filter((r) => r.helperId === 'non-final')).toHaveLength(1);

    // At exactly 64 watched helpers, h-0 is still watched and triggers a re-capture on late turn.
    turn({ agentId: 'h-0' });
    await fake.waitForReadings(4);
    expect(fake.readings[3].helperId).toBe('h-0');

    // Adding a 65th watched helper evicts h-0 (FIFO) while keeping h-1 watched.
    captureHelperUsage('filler-64', { final: true });
    turn({ agentId: 'h-0' });
    turn({ agentId: 'h-1' });
    await fake.waitForReadings(5);
    await flushMicrotasks();
    expect(fake.readings.filter((r) => r.helperId === 'h-0')).toHaveLength(2);
    expect(fake.readings.filter((r) => r.helperId === 'h-1')).toHaveLength(2);
  });

  it('enforces 256-entry LRU eviction on requestSeq/satisfiedSeq while protecting pending and activeBatch helpers', async () => {
    const fake = makeFakeStore(clock);
    for (const id of ['oldest', 'second', 'third', 'pending-h', 'active-h']) fake.add(id);
    _setHelperEvalsStoreForTesting(fake as unknown as HelperEvalsStore);

    // 1. At exactly 256 entries, oldest keeps its satisfiedSeq so a stalled overlapping read is skipped.
    captureHelperUsage('oldest');
    const stalledOldestAtCap = fake.gateRead('oldest');
    captureHelperUsage('oldest'); // seq 2; first scan completes and sets satisfiedSeq('oldest') = 2
    await fake.waitForReadings(1);
    for (let i = 1; i < 256; i++) captureHelperUsage(`idle-${i}`);
    await flushMicrotasks();
    stalledOldestAtCap.resolve();
    await flushMicrotasks();
    expect(fake.readings.filter((r) => r.helperId === 'oldest')).toHaveLength(1);

    // 2. One more distinct helper (257th) evicts 'oldest' from satisfiedSeq while keeping 'second'.
    _resetHelperEvalsCaptureForTesting();
    fake.readings.length = 0;
    captureHelperUsage('oldest');
    const stalledEvicted = fake.gateRead('oldest');
    captureHelperUsage('oldest'); // seq 2 satisfied by first scan
    await fake.waitForReadings(1);
    // Also set up 'second' with a stalled overlapping read that must survive eviction (break once <= 256).
    captureHelperUsage('second');
    const stalledSecond = fake.gateRead('second');
    captureHelperUsage('second');
    await fake.waitForReadings(2);
    // Fill 254 more idle helpers (total = 256), then 1 more (257 -> evicts ONLY 'oldest').
    for (let i = 0; i < 255; i++) captureHelperUsage(`pad-${i}`);
    await flushMicrotasks();
    stalledEvicted.resolve();
    stalledSecond.resolve();
    await fake.waitForReadings(3);
    await flushMicrotasks();
    // 'oldest' lost its satisfiedSeq so its stalled read triggered a second scan; 'second' kept satisfiedSeq.
    expect(fake.readings.filter((r) => r.helperId === 'oldest')).toHaveLength(2);
    expect(fake.readings.filter((r) => r.helperId === 'second')).toHaveLength(1);

    // 3. Touching 'oldest' refreshes its LRU position so 'second' is evicted instead.
    _resetHelperEvalsCaptureForTesting();
    fake.readings.length = 0;
    captureHelperUsage('oldest');
    await fake.waitForReadings(1);
    captureHelperUsage('second');
    const stalledSecondLru = fake.gateRead('second');
    captureHelperUsage('second');
    await fake.waitForReadings(2);
    // Refresh 'oldest' so it moves behind 'second' in LRU order, with a stalled overlapping read.
    captureHelperUsage('oldest');
    const stalledOldestRefreshed = fake.gateRead('oldest');
    captureHelperUsage('oldest');
    await fake.waitForReadings(3);
    for (let i = 0; i < 255; i++) captureHelperUsage(`lru-${i}`);
    await flushMicrotasks();
    stalledOldestRefreshed.resolve();
    stalledSecondLru.resolve();
    await fake.waitForReadings(4);
    await flushMicrotasks();
    expect(fake.readings.filter((r) => r.helperId === 'oldest')).toHaveLength(2); // initial + refreshed scan only
    expect(fake.readings.filter((r) => r.helperId === 'second')).toHaveLength(2); // evicted -> stalled read re-scanned

    // 4. Eviction skips helpers in activeBatch and pending (continuing to evict the next idle entry).
    _resetHelperEvalsCaptureForTesting();
    fake.readings.length = 0;
    const scan1Entered = deferred<void>();
    const releaseScan1 = deferred<void>();
    const scan2Entered = deferred<void>();
    const releaseScan2 = deferred<void>();
    const realRead = usageStore.readStoredUsage;
    let scanCalls = 0;
    const spy = vi.spyOn(usageStore, 'readStoredUsage').mockImplementation(async (files, each) => {
      scanCalls++;
      if (scanCalls === 1) {
        scan1Entered.resolve();
        await releaseScan1.promise;
      } else if (scanCalls === 2) {
        scan2Entered.resolve();
        await releaseScan2.promise;
      }
      return realRead(files, each);
    });
    try {
      // Batch 1 scans 'active-h' (1st) and 'third' (3rd, with a stalled overlapping read), while 'pending-h' (2nd)
      // has its first store.read gated so requestSeq order is [active-h, pending-h, third].
      // Mid-scan, 'active-h' receives a turn so it enters scan 2 (activeBatch) without moving in requestSeq,
      // 'third' finishes cleanly with satisfiedSeq set, and then 'pending-h' resolves into pending (still ahead of 'third').
      const flushGateBatch = fake.gateFlush();
      captureHelperUsage('active-h');
      const gatePendingFirst = fake.gateRead('pending-h');
      captureHelperUsage('pending-h');
      const stalledPending = fake.gateRead('pending-h');
      captureHelperUsage('pending-h');
      captureHelperUsage('third');
      const stalledThird = fake.gateRead('third');
      captureHelperUsage('third');
      await flushMicrotasks();
      flushGateBatch.resolve();
      await scan1Entered.promise;
      turn({ agentId: 'active-h' });
      releaseScan1.resolve();
      await scan2Entered.promise;

      // Resolve pending-h's first read while scan 2 is in flight so pending-h sits in `pending` ahead of idle 'third'.
      // requestSeq order is now [active-h (in activeBatch), pending-h (in pending), third (idle with satisfiedSeq)].
      gatePendingFirst.resolve();
      await flushMicrotasks();

      // Overflow with 254 new unknown helpers (active-h + pending-h + third + 254 = 257).
      // Eviction must skip both active-h (activeBatch) and pending-h (pending) via `continue`, and evict 'third'.
      for (let i = 0; i < 254; i++) captureHelperUsage(`ovf-${i}`);
      await flushMicrotasks();

      releaseScan2.resolve();
      // Readings so far: batch 1 (active-h, third) + scan 2 (active-h) + scan 3 (pending-h) = 4.
      await fake.waitForReadings(4);
      stalledPending.resolve();
      stalledThird.resolve();
      // 'third' was evicted -> its stalled read triggers a 5th reading; 'pending-h' kept its seq/satisfiedSeq -> stays at 1.
      await fake.waitForReadings(5);
      await flushMicrotasks();
      expect(fake.readings.filter((r) => r.helperId === 'pending-h')).toHaveLength(1);
      expect(fake.readings.filter((r) => r.helperId === 'third')).toHaveLength(2);
    } finally {
      spy.mockRestore();
    }

    // 5. When >256 entries were simultaneously pending and multiple become idle, eviction continues until <= 256 (not just 1).
    _resetHelperEvalsCaptureForTesting();
    fake.readings.length = 0;
    const bulkSpy = vi.spyOn(usageStore, 'readStoredUsage').mockResolvedValue({});
    try {
      for (let i = 0; i < 258; i++) fake.add(`bulk-${i}`);
      const bulkFlush2 = fake.gateFlush();
      captureHelperUsage('bulk-0');
      const b0PreStall = fake.gateRead('bulk-0');
      captureHelperUsage('bulk-0');
      const b0PostStall = fake.gateRead('bulk-0');
      captureHelperUsage('bulk-0');
      captureHelperUsage('bulk-1');
      const b1Stall = fake.gateRead('bulk-1');
      captureHelperUsage('bulk-1');
      captureHelperUsage('bulk-2');
      captureHelperUsage('bulk-3');
      const b3Stall = fake.gateRead('bulk-3');
      captureHelperUsage('bulk-3');
      for (let i = 4; i < 256; i++) captureHelperUsage(`bulk-${i}`);
      await flushMicrotasks();
      // All 256 are now in pending (protected); adding 256 and 257 grows requestSeq to 258 without evicting any.
      captureHelperUsage('bulk-256');
      captureHelperUsage('bulk-257');
      await flushMicrotasks();
      // Scan completes so all 258 become idle with size === 258 and satisfiedSeq intact.
      bulkFlush2.resolve();
      await fake.waitForReadings(258);
      // Verify bulk-0 was NOT evicted while in pending (its pre-trigger stalled read is still coalesced).
      b0PreStall.resolve();
      await flushMicrotasks();
      expect(fake.readings.filter((r) => r.helperId === 'bulk-0')).toHaveLength(1);

      // One new bump (size 259 -> must evict 3 oldest idle entries: bulk-0, bulk-1, bulk-2, and keep bulk-3).
      captureHelperUsage('bulk-trigger');
      await flushMicrotasks();
      b0PostStall.resolve();
      b1Stall.resolve();
      b3Stall.resolve();
      await fake.waitForReadings(260);
      await flushMicrotasks();
      // Both bulk-0 AND bulk-1 lost their satisfiedSeq (2 scans each), while bulk-3 survived eviction (1 scan).
      expect(fake.readings.filter((r) => r.helperId === 'bulk-0')).toHaveLength(2);
      expect(fake.readings.filter((r) => r.helperId === 'bulk-1')).toHaveLength(2);
      expect(fake.readings.filter((r) => r.helperId === 'bulk-3')).toHaveLength(1);
    } finally {
      bulkSpy.mockRestore();
    }
  });

  it('triggers a trailing scan on mid-scan turn without a second capture call, and ignores turns for other helpers', async () => {
    const fake = makeFakeStore(clock);
    fake.add('helper-a');
    _setHelperEvalsStoreForTesting(fake as unknown as HelperEvalsStore);

    const realRead = usageStore.readStoredUsage;
    let scanCount = 0;
    let entered = deferred<void>();
    let release = deferred<void>();
    const spy = vi.spyOn(usageStore, 'readStoredUsage').mockImplementation(async (files, each) => {
      scanCount++;
      if (scanCount === 1 || scanCount === 2) {
        const res = await realRead(files, each);
        entered.resolve();
        await release.promise;
        return res;
      }
      return realRead(files, each);
    });
    try {
      // Scan 1: unrelated agent finishes a turn during helper-a's scan -> helper-a is NOT dirty -> 1 scan only.
      captureHelperUsage('helper-a');
      await entered.promise;
      turn({ agentId: 'unrelated-agent' });
      release.resolve();
      await fake.waitForReadings(1);
      await flushMicrotasks();
      expect(scanCount).toBe(1);
      expect(fake.readings).toHaveLength(1);

      // Scan 2: helper-a itself finishes a turn mid-scan with NO second captureHelperUsage call -> dirty -> trailing scan (scan 3)!
      entered = deferred<void>();
      release = deferred<void>();
      captureHelperUsage('helper-a');
      await entered.promise;
      turn({ agentId: 'helper-a', input: 321, output: 12 });
      release.resolve();
      await fake.waitForReadings(3);
      expect(scanCount).toBe(3);
      expect(fake.readings).toHaveLength(3);
      expect(fake.readings[2].reading.records).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('marks scan dirty and re-scans when activeUsageStoreDir changes mid-scan', async () => {
    const fake = makeFakeStore(clock);
    fake.add('helper-a');
    _setHelperEvalsStoreForTesting(fake as unknown as HelperEvalsStore);

    const realRead = usageStore.readStoredUsage;
    const entered = deferred<void>();
    const release = deferred<void>();
    let calls = 0;
    const spy = vi.spyOn(usageStore, 'readStoredUsage').mockImplementation(async (files, each) => {
      calls++;
      if (calls === 1) {
        entered.resolve();
        await release.promise;
      }
      return realRead(files, each);
    });
    try {
      captureHelperUsage('helper-a');
      await entered.promise;
      // Switch active usage store directory while scan 1 is in flight.
      const altDir = path.join(base, 'usage-alt');
      startUsageStore({ dir: altDir, recording: () => true });
      release.resolve();
      await fake.waitForReadings(2);
      expect(calls).toBe(2);
      expect(fake.readings).toHaveLength(2);
    } finally {
      spy.mockRestore();
    }
  });

  it('coalesces overlapping captures on clean pending delete, missing store dir, and unreadable store files', async () => {
    const fake = makeFakeStore(clock);
    fake.add('h1');
    _setHelperEvalsStoreForTesting(fake as unknown as HelperEvalsStore);

    // 1. Clean scan deletes an already-pending re-request for h1 when no turn arrived mid-scan.
    const entered = deferred<void>();
    const release = deferred<void>();
    const realRead = usageStore.readStoredUsage;
    const spy = vi.spyOn(usageStore, 'readStoredUsage').mockImplementation(async (files, each) => {
      entered.resolve();
      await release.promise;
      return realRead(files, each);
    });
    try {
      captureHelperUsage('h1');
      await entered.promise;
      // Second capture's store.read resolves while scan 1 is still in flight, putting h1 back in pending.
      captureHelperUsage('h1');
      await flushMicrotasks();
      release.resolve();
      await fake.waitForReadings(1);
      await flushMicrotasks();
      expect(spy).toHaveBeenCalledTimes(1);
      expect(fake.readings).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }

    // 2. Overlapping captures when !activeUsageStoreDir() coalesce via satisfiedSeq + pending.delete.
    _resetHelperEvalsCaptureForTesting();
    _resetUsageStoreForTesting();
    fake.readings.length = 0;
    fake.add('h2');
    const recordGate1 = deferred<void>();
    fake.recordGates.push(recordGate1);
    captureHelperUsage('h1');
    captureHelperUsage('h2');
    const stalledNoStore = fake.gateRead('h1');
    captureHelperUsage('h1'); // seq 2 bumped before scan starts
    await flushMicrotasks();
    // While h1's recordUsage is paused, h2 gets another capture whose read resolves into pending before the loop reaches h2.
    captureHelperUsage('h2');
    await flushMicrotasks();
    recordGate1.resolve();
    stalledNoStore.resolve();
    await flushMicrotasks();
    expect(fake.readings.map((r) => r.helperId)).toEqual(['h1', 'h2']);
    expect(fake.readings[0].reading.gaps).toEqual(['no_store']);

    // 3. Overlapping captures when usageStoreFiles returns undefined coalesce via satisfiedSeq + pending.delete.
    _resetHelperEvalsCaptureForTesting();
    startUsageStore({ dir: usageDir, recording: () => true });
    fake.readings.length = 0;
    const filesSpy = vi.spyOn(usageStore, 'usageStoreFiles').mockReturnValue(undefined);
    try {
      const recordGate2 = deferred<void>();
      fake.recordGates.push(recordGate2);
      captureHelperUsage('h1');
      captureHelperUsage('h2');
      const stalledFiles = fake.gateRead('h1');
      captureHelperUsage('h1');
      await flushMicrotasks();
      captureHelperUsage('h2');
      await flushMicrotasks();
      recordGate2.resolve();
      stalledFiles.resolve();
      await flushMicrotasks();
      expect(filesSpy).toHaveBeenCalledTimes(1);
      expect(fake.readings.map((r) => r.helperId)).toEqual(['h1', 'h2']);
      expect(fake.readings[0].reading.records).toBeUndefined();
    } finally {
      filesSpy.mockRestore();
    }
  });

  it('recovers cleanly when readStoredUsage throws and drains helpers queued during the failure', async () => {
    const fake = makeFakeStore(clock);
    fake.add('h-fail');
    fake.add('h-next');
    _setHelperEvalsStoreForTesting(fake as unknown as HelperEvalsStore);

    const entered = deferred<void>();
    const release = deferred<void>();
    const realRead = usageStore.readStoredUsage;
    let calls = 0;
    const spy = vi.spyOn(usageStore, 'readStoredUsage').mockImplementation(async (files, each) => {
      calls++;
      if (calls === 1) {
        entered.resolve();
        await release.promise;
        throw new Error('disk read failure');
      }
      return realRead(files, each);
    });
    try {
      captureHelperUsage('h-fail');
      await entered.promise;
      // Queue h-next while h-fail's scan is in flight and about to throw.
      captureHelperUsage('h-next');
      await flushMicrotasks();
      release.resolve();
      await fake.waitForReadings(2);

      // h-fail got a failed reading (and was NOT retried infinitely); h-next drained in finally and succeeded!
      expect(calls).toBe(2);
      const failReadings = fake.readings.filter((r) => r.helperId === 'h-fail');
      const nextReadings = fake.readings.filter((r) => r.helperId === 'h-next');
      expect(failReadings).toHaveLength(1);
      expect(failReadings[0].reading.records).toBeUndefined();
      expect(nextReadings).toHaveLength(1);
      expect(nextReadings[0].reading.records).toEqual([]);

      // Turning h-fail after the failure does NOT leave stale activeBatch/dirtyDuringScan state for a subsequent scan.
      turn({ agentId: 'h-fail' });
      captureHelperUsage('h-fail');
      await fake.waitForReadings(3);
      expect(calls).toBe(3);
    } finally {
      spy.mockRestore();
    }
  });

  it('clears activeBatch before store.recordUsage so a turn during write does not poison the next scan', async () => {
    const fake = makeFakeStore(clock);
    fake.add('h1');
    _setHelperEvalsStoreForTesting(fake as unknown as HelperEvalsStore);

    const spy = vi.spyOn(usageStore, 'readStoredUsage');
    try {
      const writeGate = deferred<void>();
      fake.recordGates.push(writeGate);
      captureHelperUsage('h1');
      await flushMicrotasks();
      // Scan already finished and is now paused inside store.recordUsage; a turn arrives now.
      turn({ agentId: 'h1' });
      writeGate.resolve();
      await fake.waitForReadings(1);
      await flushMicrotasks();
      expect(spy).toHaveBeenCalledTimes(1);

      // Next capture runs cleanly in a single scan (no leftover dirtyDuringScan flag).
      captureHelperUsage('h1');
      await fake.waitForReadings(2);
      expect(spy).toHaveBeenCalledTimes(2);
    } finally {
      spy.mockRestore();
    }
  });

  it('coalesces scheduleDrain during store.flush, tolerates missing/rejecting flush, and honors reset generation', async () => {
    // 1. Multiple captures before store.flush resolves coalesce into a single flush and single scan.
    const fake = makeFakeStore(clock);
    fake.add('a');
    fake.add('b');
    _setHelperEvalsStoreForTesting(fake as unknown as HelperEvalsStore);
    const flushGate = fake.gateFlush();
    const realRead = usageStore.readStoredUsage;
    const scanSpy = vi.spyOn(usageStore, 'readStoredUsage');
    try {
      captureHelperUsage('a');
      captureHelperUsage('b');
      await flushMicrotasks();
      expect(fake.getFlushCalls()).toBe(1);
      flushGate.resolve();
      await fake.waitForReadings(2);
      expect(scanSpy).toHaveBeenCalledTimes(1);
      expect(fake.readings).toHaveLength(2);

      // 2. Rejecting store.flush() still drains.
      fake.readings.length = 0;
      fake.setFlushReject(new Error('flush boom'));
      captureHelperUsage('a');
      await fake.waitForReadings(1);
      expect(fake.readings).toHaveLength(1);
      fake.setFlushReject(null);

      // 3. Store without flush() method still drains.
      const noFlushStore = {
        read: fake.read.bind(fake),
        recordUsage: fake.recordUsage.bind(fake),
      };
      _setHelperEvalsStoreForTesting(noFlushStore as unknown as HelperEvalsStore);
      fake.readings.length = 0;
      captureHelperUsage('a');
      await fake.waitForReadings(1);
      expect(fake.readings).toHaveLength(1);

      // 4. Reset while store.read, store.flush, or readStoredUsage is in flight cancels stale work cleanly.
      _setHelperEvalsStoreForTesting(fake as unknown as HelperEvalsStore);
      fake.readings.length = 0;
      const readGate = fake.gateRead('a');
      captureHelperUsage('a');
      _resetHelperEvalsCaptureForTesting();
      readGate.resolve();
      await flushMicrotasks();
      expect(fake.readings).toHaveLength(0);

      const flushGate2 = fake.gateFlush();
      captureHelperUsage('a');
      await flushMicrotasks();
      _resetHelperEvalsCaptureForTesting();
      flushGate2.resolve();
      await flushMicrotasks();
      expect(fake.readings).toHaveLength(0);

      // Reset while readStoredUsage is in flight must not record stale readings or clear the new generation's scanInFlight.
      fake.add('c');
      const scanEntered = deferred<void>();
      const releaseOldScan = deferred<void>();
      const newScanEntered = deferred<void>();
      const releaseNewScan = deferred<void>();
      let activeConcurrent = 0;
      let maxConcurrent = 0;
      let callIndex = 0;
      scanSpy.mockImplementation(async (files, each) => {
        const idx = ++callIndex;
        if (idx === 1) {
          scanEntered.resolve();
          await releaseOldScan.promise;
          return realRead(files, each);
        }
        activeConcurrent++;
        maxConcurrent = Math.max(maxConcurrent, activeConcurrent);
        try {
          if (idx === 2) {
            newScanEntered.resolve();
            await releaseNewScan.promise;
          }
          return await realRead(files, each);
        } finally {
          activeConcurrent--;
        }
      });
      captureHelperUsage('a');
      await scanEntered.promise;
      _resetHelperEvalsCaptureForTesting();
      // New generation starts scan for 'b' (pauses in flight).
      captureHelperUsage('b');
      await newScanEntered.promise;
      // Old generation finishes and exits finally: it must NOT clear gen-2's scanInFlight!
      releaseOldScan.resolve();
      await flushMicrotasks();
      // Capturing 'c' while gen-2's scan 'b' is still in flight must wait (no concurrent gen-2 scans).
      captureHelperUsage('c');
      await flushMicrotasks();
      expect(maxConcurrent).toBe(1);
      releaseNewScan.resolve();
      await fake.waitForReadings(2);
      expect(fake.readings.map((r) => r.helperId)).toEqual(['b', 'c']);
      expect(maxConcurrent).toBe(1);
    } finally {
      scanSpy.mockRestore();
    }
  });
});

describe('pull requests in a hand-off note', () => {
  it('are recorded in the helper\'s own repository, also once it is disposed', async () => {
    await startHelper();
    await store.handoff('helper', { how: 'pushed', at: new Date(clock).toISOString(), note: 'Follows https://github.com/other/repo/pull/7. Pushed PR #12' });
    await store.dispose('helper', false, CHECKS);
    let added = false;
    const write = store.addArtifacts.bind(store);
    store.addArtifacts = async (...args) => { await write(...args); added = true; };
    captureHelperPullRequests('helper', 'Follows https://github.com/other/repo/pull/7. Pushed PR #12', base);
    while (!added) await new Promise((resolve) => setImmediate(resolve));
    expect((await store.read('helper'))?.outcome.artifacts).toEqual([
      { kind: 'pr', ref: 'https://github.com/other/repo/pull/7' },
      { kind: 'pr', ref: 'https://github.com/acme/app/pull/12' },
    ]);
  });

  it('skips lookup when note has no PR mention, and skips addArtifacts when repo is absent or mentions are excluded', async () => {
    await startHelper();
    const addSpy = vi.spyOn(store, 'addArtifacts');

    // 1. Plain note without PR keyword or "#N as" -> pre-filter returns before calling getGithubRepo.
    captureHelperPullRequests('helper', 'Refactored cleanup logic and added unit tests', base);
    await flushMicrotasks();
    expect(getGithubRepoMock).not.toHaveBeenCalled();
    expect(addSpy).not.toHaveBeenCalled();

    // 2. Repo lookup returns null -> addArtifacts is NOT called.
    getGithubRepoMock.mockResolvedValueOnce(null);
    captureHelperPullRequests('helper', 'Pushed PR #99', base);
    await flushMicrotasks();
    expect(getGithubRepoMock).toHaveBeenCalledTimes(1);
    expect(addSpy).not.toHaveBeenCalled();

    // 3. Mention matches pre-filter ("PR #12") and repo resolves, but "after PR #12" is excluded -> refs is empty -> addArtifacts NOT called.
    captureHelperPullRequests('helper', 'Stacked after PR #12', base);
    await flushMicrotasks();
    expect(getGithubRepoMock).toHaveBeenCalledTimes(2);
    expect(addSpy).not.toHaveBeenCalled();

    // 4. Short "#42 as <commit>" form passes pre-filter and records PR #42.
    captureHelperPullRequests('helper', 'Landed #42 as 1234567', base);
    await flushMicrotasks();
    expect(addSpy).toHaveBeenCalledWith('helper', [{ kind: 'pr', ref: 'https://github.com/acme/app/pull/42' }]);
  });
});
