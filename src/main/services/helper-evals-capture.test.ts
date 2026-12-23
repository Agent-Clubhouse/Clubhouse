/** What a helper's eval says it used, from real usage-store files to the stored record (#5937). */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HelperEvalTokenTotals, HelperLifecycleEvalRecord } from '../../shared/helper-evals';
import type { HelperDecisionRecord } from '../../shared/telemetry/helper-usage-contract';

vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./base-dir', () => ({ getBaseDirPath: () => '/nonexistent-base-dir' }));
vi.mock('./git-service', () => ({ getGithubRepo: async () => 'acme/app' }));
vi.mock('./agent-runtime', () => ({ getAgentRuntime: (id: string) => runtimes[id] }));

import { captureHelperPullRequests, captureHelperTurnCutOff, captureHelperUsage, isHelperMidTurn, _resetHelperEvalsCaptureForTesting } from './helper-evals-capture';
import { HelperEvalsStore, _setHelperEvalsStoreForTesting } from './helper-evals-store';
import { recordUsageTurn, startUsageStore, _resetUsageStoreForTesting } from './usage-attribution-store';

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
  openStore();
  startUsageStore({ dir: usageDir, recording: () => recording });
});
afterEach(async () => {
  await store.flush();
  _resetHelperEvalsCaptureForTesting();
  _resetUsageStoreForTesting();
  _setHelperEvalsStoreForTesting();
  Date.now = realNow;
  fs.rmSync(base, { recursive: true, force: true });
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
    provider: 'copilot-cli', model: 'model-a', source: 'summed_calls', scope: 'inclusive', completeness: 'complete',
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
    const unreported = { kind: 'run', driver: 'terminal', input: undefined, cachedInput: undefined, output: undefined, completeness: 'none', scope: 'unscoped' };
    turn({ ...unreported, coverage: 'not_supported' });
    expect(await dispose()).toMatchObject({ turns: null, tokens: NOTHING, tokenCoverage: 'not_supported' });
  });

  it('says none for a readable CLI whose figures weren\'t found', async () => {
    await startHelper();
    turn({ kind: 'run', driver: 'terminal', input: undefined, cachedInput: undefined, output: undefined, completeness: 'none', scope: 'unscoped', coverage: 'no_session' });
    expect(await dispose()).toMatchObject({ tokens: NOTHING, tokenCoverage: 'none' });
  });

  it('doesn\'t count a terminal run as a turn, and notices a run whose line is missing', async () => {
    await startHelper();
    turn({ kind: 'run', driver: 'terminal' });
    await store.wake('helper');
    await store.spawn('helper', 'started');
    const used = await dispose();
    expect(used).toMatchObject({ turns: null, turnsWithoutUsage: null, tokens: { input: 100 }, tokenCoverage: 'partial' });
    expect(used.usage?.gaps).toEqual(['run_missing']);
  });

  it('does nothing for a helper without a record', async () => {
    captureHelperUsage('stranger');
    await startHelper();
    await dispose();
    expect(await store.read('stranger')).toBeUndefined();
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
});
