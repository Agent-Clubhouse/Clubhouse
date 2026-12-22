/**
 * One meter, three consumers (#5471): the usage log, helper telemetry and the
 * scribe collector report the same figures for the same chat events. The buses
 * are the real ones, wired in the order the app wires them.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('../project-store', async (original) => ({
  ...await original<typeof import('../project-store')>(),
  list: async (): Promise<never[]> => [],
}));

import { removeTestTempDirSync } from '../../../../test/temp-dir';
import type { ChatEvent } from '../../../shared/chat';
import type { TelAttr } from '../../../shared/telemetry/attributes';
import { passThroughSink } from '../../telemetry/__test-utils__/producing-runtime';
import { RUN_USAGE_FIXTURE, type FixtureEvent } from '../../telemetry/__test-utils__/run-usage-fixture';
import { abortPending, setLocalSink } from '../../telemetry/facade';
import * as ledger from '../../telemetry/helper-decision-ledger';
import { _resetHelperUsageForTests, installHelperUsageTelemetry, recordHelperDecision } from '../../telemetry/helper-usage';
import { onChatEvent, publishChatEvent } from '../agent-runtime/chat-event-bus';
import { subscribeRunUsage } from '../agent-runtime/run-usage-meter';
import { _resetUsageAttributionForTesting, _setUsageAttributionDepsForTesting, startUsageAttributionLog } from '../agent-runtime/usage-attribution-log';
import { onAppEvent, publishAppEvent, publishFromChatEvent } from '../app-event-bus';
import { ScribeEventCollector } from './event-collector';

// Far from the real clock, which stamps app events: a chat event and its app event never share a time.
const NOW = 1_800_000_000_000;
let dir: string;
let seq: number;
let logged: Array<{ msg: string; meta: Record<string, unknown> }>;
let emitted: Array<{ name: string; attrs: Record<string, unknown> }>;
let collector: ScribeEventCollector;
let stops: Array<() => void>;

beforeEach(async () => {
  seq = 0;
  logged = [];
  emitted = [];
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scribe-usage-parity-'));
  _resetHelperUsageForTests({ now: () => NOW });
  _resetUsageAttributionForTesting();
  _setUsageAttributionDepsForTesting({ agentInfo: () => ({ role: 'helper' }), log: (msg, meta) => logged.push({ msg, meta }), now: () => NOW });
  // At launch: helper telemetry and the usage log, then the app event sources. Scribes register later.
  installHelperUsageTelemetry({ ledgerFile: path.join(dir, 'ledger.json') });
  startUsageAttributionLog();
  stops = [onChatEvent(publishFromChatEvent)];
  collector = new ScribeEventCollector({
    now: () => NOW,
    machineId: () => 'local',
    onAppEvent,
    subscribeRunUsage,
    onProjectsChanged: () => () => {},
    listProjects: async () => [],
    projectPathKey: (p) => p,
    knownAgent: () => ({ projectPath: '/w', parentAgentId: 'orch-1' }),
    getRegistration: () => ({ projectPath: '/w', orchestrator: 'codex-cli', runtime: 'chat' }),
    registeredAt: () => NOW,
    peekDurableConfig: () => null,
    getLedgerEntry: () => undefined,
    getChatDriver: () => 'codex_app_server',
    getDisposeChecks: async () => ({ dirty: 0, unpushed: 0, unmerged: 0 }),
    transcriptExists: () => false,
    readChatTranscriptTail: async () => [],
  });
  setLocalSink({
    ...passThroughSink('standard'),
    event: (name: string, attrs: TelAttr[] = []) => {
      emitted.push({ name, attrs: Object.fromEntries(attrs.map((a) => [a.key, a.value])) });
    },
  });
  recordHelperDecision({
    decisionId: 'decision-1', decidedAtMs: NOW, policyVersion: 1, mode: 'auto', outcome: 'chosen', helperId: 'helper-1',
    requested: { provider: 'auto', model: null, effort: null, difficulty: 'medium' },
    resolved: { provider: 'codex-cli', model: 'gpt-6.1-terra', effort: 'medium', difficulty: 'medium' },
    source: { model: 'builtin_mapping' }, reason: 'lower_load', fallback: 'none', candidates: [],
  });
});

afterEach(async () => {
  await collector.flushPendingSnapshots();
  collector.reset();
  for (const stop of stops) stop();
  await ledger.flushLedger();
  _resetHelperUsageForTests();
  _resetUsageAttributionForTesting();
  setLocalSink(null);
  abortPending();
  removeTestTempDirSync(dir);
});

function send({ type, data, turnId }: FixtureEvent): void {
  seq++;
  publishChatEvent({ v: 2, agentId: 'helper-1', sessionId: 's1', seq, ts: NOW + seq, type, data, ...(turnId && { turnId }) } as unknown as ChatEvent);
}

/** The collector's name for a fact, and helper telemetry's. The log uses the collector's. */
const FACTS: ReadonlyArray<readonly [string, string]> = [
  ['input', 'input_tokens'], ['cachedInput', 'cached_input_tokens'], ['cacheWrite', 'cache_write_tokens'], ['output', 'output_tokens'], ['reasoning', 'reasoning_tokens'],
  ['source', 'source'], ['dedup', 'dedup'], ['scope', 'scope'], ['completeness', 'completeness'], ['durationMs', 'turn_duration_ms'],
];
/** As the collector writes usage: a figure nobody reported is null. */
const figures = (values: Record<string, unknown>, name: (fact: readonly [string, string]) => string) =>
  Object.fromEntries(FACTS.map((f) => [f[0], values[name(f)] ?? null]));

const fromLog = (msg: string) => logged.filter((l) => l.msg === msg).map((l) => figures(l.meta, (f) => f[0]));
const fromTelemetry = (kind: string) => emitted
  .filter((e) => e.name === 'clubhouse.helper.usage.sample' && e.attrs['clubhouse.helper_usage.kind'] === kind)
  .map((e) => figures(e.attrs, (f) => `clubhouse.helper_usage.${f[1]}`));

it.each([
  { when: 'before the session starts', registerAt: 0 },
  { when: 'in the middle of the first turn', registerAt: 3 },
])('gives the log, helper telemetry and a scribe registered $when the same turns and closing totals', async ({ registerAt }) => {
  RUN_USAGE_FIXTURE.forEach((event, i) => {
    if (i === registerAt) collector.registerTargets('scribe-1', [{ kind: 'all_readable' }]);
    send(event);
  });
  send({ type: 'session_ended', data: { reason: 'idle_timeout' } });
  publishAppEvent({ type: 'agent.asleep', agentId: 'helper-1', exitCode: 0 });

  const turns = fromLog('Usage turn');
  const finals = fromLog('Usage session total');
  expect(turns.map((t) => [t.input, t.output, t.completeness])).toEqual([[100, 10, 'complete'], [200, 20, 'complete'], [null, null, 'none']]);
  expect(finals.map((t) => [t.scope, t.input, t.output])).toEqual([['main', 9_300, 930], ['inclusive', 9_340, 934]]);
  expect(fromTelemetry('turn')).toEqual(turns);
  expect(fromTelemetry('final')).toEqual(finals);

  const collected = collector.readEvents().events.flatMap((e) => (e.type === 'turn.ended' ? [e.usage] : []));
  // The repeated end is an app event of its own, with no figures to add.
  const [first, repeat, ...rest] = collected;
  expect([first, ...rest]).toEqual(turns);
  expect(repeat).toEqual({ ...figures({}, (f) => f[0]), completeness: 'none', durationMs: 25 });
  // A scribe keeps one closing reading: the inclusive one, when it can be made.
  const asleep = collector.readEvents({ types: ['agent.asleep'] }).events[0];
  expect(asleep?.type === 'agent.asleep' && asleep.usage).toEqual(finals[1]);
});
