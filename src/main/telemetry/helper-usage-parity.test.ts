/**
 * One meter, two consumers (#5471): the usage log and helper telemetry must
 * report the same figures for the same chat events, and neither may take
 * anything from the other.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../services/log-service', () => ({ appLog: vi.fn() }));
vi.mock('../services/dispatcher/dispatcher-service', () => ({ isDispatcherIdentityAgentId: () => false }));
vi.mock('../services/app-event-sources', () => ({ knownAgent: (): undefined => undefined }));
vi.mock('../services/project-store', () => ({
  list: async (): Promise<never[]> => [],
  projectPathKey: (p: string) => p,
  onProjectsChanged: (): (() => void) => (): undefined => undefined,
}));

import { removeTestTempDirSync } from '../../../test/temp-dir';
import type { ChatEvent, ChatEventType } from '../../shared/chat/events';
import type { TelAttr } from '../../shared/telemetry/attributes';
import { broadcastAgentExit } from '../services/agent-exit-broadcast';
import { publishChatEvent } from '../services/agent-runtime/chat-event-bus';
import { _resetUsageAttributionForTesting, _setUsageAttributionDepsForTesting, startUsageAttributionLog } from '../services/agent-runtime/usage-attribution-log';
import { passThroughSink } from './__test-utils__/producing-runtime';
import { abortPending, setLocalSink } from './facade';
import * as ledger from './helper-decision-ledger';
import { _resetHelperUsageForTests, installHelperUsageTelemetry, recordHelperDecision } from './helper-usage';

const NOW = 1_800_000_000_000;
let dir: string;
let seq: number;
let logged: Array<{ msg: string; meta: Record<string, unknown> }>;
let emitted: Array<{ name: string; attrs: Record<string, unknown> }>;

function recordLocally(): void {
  setLocalSink({
    ...passThroughSink('standard'),
    event: (name: string, attrs: TelAttr[] = []) => {
      emitted.push({ name, attrs: Object.fromEntries(attrs.map((a) => [a.key, a.value])) });
    },
  });
}

beforeEach(() => {
  seq = 0;
  logged = [];
  emitted = [];
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'helper-usage-parity-'));
  _resetHelperUsageForTests({ now: () => NOW });
  _resetUsageAttributionForTesting();
  _setUsageAttributionDepsForTesting({ agentInfo: () => ({ role: 'helper' }), log: (msg, meta) => logged.push({ msg, meta }), now: () => NOW });
  installHelperUsageTelemetry({ ledgerFile: path.join(dir, 'ledger.json') });
  startUsageAttributionLog();
  recordLocally();
  recordHelperDecision({
    decisionId: 'decision-1', decidedAtMs: NOW, policyVersion: 1, mode: 'auto', outcome: 'chosen', helperId: 'helper-1',
    requested: { provider: 'auto', model: null, effort: null, difficulty: 'medium' },
    resolved: { provider: 'codex-cli', model: 'gpt-6.1-terra', effort: 'medium', difficulty: 'medium' },
    source: { model: 'builtin_mapping' }, reason: 'lower_load', fallback: 'none', candidates: [],
  });
  emitted = [];
});

afterEach(async () => {
  await ledger.flushLedger();
  _resetHelperUsageForTests();
  _resetUsageAttributionForTesting();
  setLocalSink(null);
  abortPending();
  removeTestTempDirSync(dir);
});

function send(type: ChatEventType, data: unknown, turnId?: string): void {
  seq++;
  publishChatEvent({ v: 2, agentId: 'helper-1', sessionId: 's1', seq, ts: NOW + seq, type, data, ...(turnId && { turnId }) } as unknown as ChatEvent);
}

/** A resumed Codex helper with a subagent: running totals, one turn delivered twice, and one that reports nothing. */
function runFixture(): void {
  send('session_started', { driver: 'codex_app_server', provider: 'codex-cli', cwd: '/w', resumed: true, model: 'gpt-6.1-terra', capabilities: {} });
  send('turn_started', { trigger: 'prompt' }, 't1');
  send('usage', { scope: 'turn', coverage: 'main', tokens: { input: 100, cachedInput: 80, output: 10 } }, 't1');
  send('usage', { scope: 'session', threadId: 'main', coverage: 'main', tokens: { input: 9_100, output: 910 } }, 't1');
  send('subagent', { subagentId: 'sub' }, 't1');
  send('usage', { scope: 'session', threadId: 'sub', subagentId: 'sub', coverage: 'main', tokens: { input: 40, output: 4 } }, 't1');
  for (let i = 0; i < 2; i++) send('turn_ended', { stopReason: 'end_turn', durationMs: 25, usage: { input: 100, cachedInput: 80, output: 10 } }, 't1');
  send('turn_started', { trigger: 'prompt' }, 't2');
  send('usage', { scope: 'session', threadId: 'main', coverage: 'main', tokens: { input: 9_300, output: 930 } }, 't2');
  send('turn_ended', { stopReason: 'end_turn', durationMs: 30, usage: { input: 200, output: 20, reasoning: 0 } }, 't2');
  send('turn_started', { trigger: 'prompt' }, 't3');
  send('turn_ended', { stopReason: 'end_turn', durationMs: 5 }, 't3');
}

/** The usage log's name for a fact, and helper telemetry's. */
const FACTS: ReadonlyArray<readonly [string, string]> = [
  ['kind', 'kind'], ['source', 'source'], ['dedup', 'dedup'], ['scope', 'scope'], ['completeness', 'completeness'], ['baseline', 'baseline'],
  ['input', 'input_tokens'], ['cachedInput', 'cached_input_tokens'], ['cacheWrite', 'cache_write_tokens'], ['output', 'output_tokens'],
  ['reasoning', 'reasoning_tokens'], ['turnIndex', 'turn_index'], ['durationMs', 'turn_duration_ms'], ['reset', 'reset'], ['subagentExcluded', 'subagent_excluded'],
];
const read = (values: Record<string, unknown>, name: (fact: readonly [string, string]) => string) =>
  Object.fromEntries(FACTS.filter((f) => values[name(f)] !== undefined).map((f) => [f[0], values[name(f)]]));
const fromLog = () => logged.filter((l) => l.msg === 'Usage turn' || l.msg === 'Usage session total').map((l) => read(l.meta, (f) => f[0]));
const fromTelemetry = () => emitted.filter((e) => e.name === 'clubhouse.helper.usage.sample').map((e) => read(e.attrs, (f) => `clubhouse.helper_usage.${f[1]}`));
const outcomes = () => emitted.filter((e) => e.name === 'clubhouse.helper.outcome').map((e) => e.attrs);

describe('usage log and helper telemetry', () => {
  it('report identical figures for a repeated turn, a resumed session, running totals and a subagent', () => {
    runFixture();
    send('session_ended', { reason: 'idle_timeout' });

    expect(fromLog()).toEqual([
      { kind: 'turn', source: 'cumulative_delta', dedup: 'turn_id', scope: 'main', completeness: 'complete', input: 100, cachedInput: 80, output: 10, turnIndex: 1, durationMs: 25 },
      { kind: 'turn', source: 'cumulative_delta', dedup: 'turn_id', scope: 'unscoped', completeness: 'complete', input: 200, output: 20, reasoning: 0, turnIndex: 2, durationMs: 30 },
      { kind: 'turn', source: 'cumulative_delta', dedup: 'turn_id', scope: 'unscoped', completeness: 'none', turnIndex: 3, durationMs: 5 },
      { kind: 'final', source: 'provider_session_cumulative', dedup: 'thread_cumulative', scope: 'main', completeness: 'complete', baseline: 'lifetime', input: 9_300, output: 930, subagentExcluded: true },
      { kind: 'final', source: 'provider_session_cumulative', dedup: 'thread_cumulative', scope: 'inclusive', completeness: 'complete', baseline: 'lifetime', input: 9_340, output: 934 },
    ]);
    expect(fromTelemetry()).toEqual(fromLog());
    expect(outcomes()).toEqual([expect.objectContaining({ 'clubhouse.helper_run.turns': 3, 'clubhouse.helper_usage.turns_missing': 1, 'clubhouse.helper_run.usage_samples_dropped': 0 })]);
  });

  it('a process exit before the session end closes the helper run and leaves the log its session totals', () => {
    runFixture();
    broadcastAgentExit('helper-1', 0);
    const closed = fromTelemetry();
    expect(closed.filter((s) => s.kind === 'final').map((s) => s.input)).toEqual([9_300, 9_340]);
    expect(outcomes()).toHaveLength(1);
    expect(fromLog().filter((s) => s.kind === 'final')).toEqual([]);

    send('session_ended', { reason: 'process_exit', exitCode: 0 });
    expect(fromLog()).toEqual(closed);
    expect(fromTelemetry()).toEqual(closed);
    expect(outcomes()).toHaveLength(1);
  });

  it('turning telemetry off drops the helper run and leaves the log complete', () => {
    runFixture();
    const before = emitted.length;
    setLocalSink(null);
    send('turn_started', { trigger: 'prompt' }, 't4');
    recordLocally();
    send('turn_ended', { stopReason: 'end_turn', usage: { input: 7, output: 1 } }, 't4');
    send('session_ended', { reason: 'idle_timeout' });
    expect(emitted).toHaveLength(before);
    expect(ledger.getRun('helper-1')).toBeUndefined();
    expect(fromLog().map((s) => s.kind)).toEqual(['turn', 'turn', 'turn', 'turn', 'final', 'final']);
  });
});
