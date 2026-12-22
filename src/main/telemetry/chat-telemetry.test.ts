import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../services/agent-exit-broadcast', () => ({ onAgentExit: vi.fn() }));

import type { ChatEvent } from '../../shared/chat';
import { ATTR, type TelAttr } from '../../shared/telemetry/attributes';
import { publishChatEvent, removeAllChatEventListeners } from '../services/agent-runtime/chat-event-bus';
import { subscribeRunUsage, type RunUsageEvent } from '../services/agent-runtime/run-usage-meter';
import { ChatFixture, chatFixture, FIXTURE_AGENT_ID, FIXTURE_PROVIDERS, FIXTURE_SCENARIOS, PROFILES, type FixtureProvider } from '../../renderer/features/agents/chat/fixtures';
import { _activeRunsForTests, _resetAgentTelemetryForTests, installAgentTelemetry } from './agent-telemetry';
import {
  TURN_STALL_MS,
  _openTurnsForTests,
  _resetChatTelemetryForTests,
  _scanStallsForTests,
  endReasonFor,
  installChatTelemetry,
} from './chat-telemetry';
import { setProducingRuntime } from './__test-utils__/producing-runtime';
import type { ReplaySpan, TelemetryRuntime } from './types';

function fakeRuntime(): TelemetryRuntime {
  return {
    level: 'standard', flow: vi.fn(), step: vi.fn(), count: vi.fn(), event: vi.fn(), exception: vi.fn(),
    replaySpan: vi.fn(), replayTree: vi.fn(), recentExports: () => [], preview: () => [],
    forceFlush: vi.fn(async () => {}), shutdown: vi.fn(async () => {}),
  } as unknown as TelemetryRuntime;
}

let rt: TelemetryRuntime;
const publish = (events: ChatEvent[]) => events.forEach(event => publishChatEvent(event));
const spans = (name: string): ReplaySpan[] =>
  vi.mocked(rt.replaySpan).mock.calls.map((c) => c[0]).filter((s) => s.name === name);
const counts = (name: string): Array<{ value: number; attrs: TelAttr[] }> =>
  vi.mocked(rt.count).mock.calls.filter((c) => c[0] === name).map((c) => ({ value: c[1] as number, attrs: (c[2] ?? []) as TelAttr[] }));
const attr = (attrs: TelAttr[], key: string) => attrs.find((a) => a.key === key)?.value;

/** Append every other event kind a session can carry, with text in each free-form field, then end it. */
function withEverything(events: ChatEvent[], secret: string): ChatEvent[] {
  const last = events[events.length - 1];
  let seq = last.seq;
  const ev = (type: ChatEvent['type'], data: unknown, turnId?: string) =>
    ({ ...last, seq: ++seq, ts: last.ts + seq, type, data, ...(turnId ? { turnId } : { turnId: undefined }) }) as ChatEvent;
  return [
    ...events,
    ev('session_info', { title: secret, nativeSessionId: secret, cliVersion: '9.9.9', model: secret }),
    ev('notice', { level: 'warn', code: 'untested_cli_version', message: secret }),
    ev('commands_available', { commands: [{ name: secret, description: secret }] }),
    ev('permission_request', { requestId: 'p-x', title: secret, description: secret, toolName: secret, rawInput: { command: secret }, options: [] }),
    ev('permission_resolved', { requestId: 'p-x', decision: 'allow', by: 'user', optionId: secret }),
    ev('permission_request', { requestId: 'p-y', title: secret, toolName: 'Bash', options: [] }),
    ev('permission_resolved', { requestId: 'p-y', decision: 'cancelled', by: 'timeout' }),
    ev('question', { requestId: 'q-x', questions: [{ id: 'a', prompt: secret, allowFreeText: true }] }),
    ev('question_resolved', { requestId: 'q-x', answers: { a: secret } }),
    ev('error', { code: 'tool_failed', message: secret, fatal: false }),
    ev('session_ended', { reason: 'process_exit', exitCode: 1, message: secret }),
  ];
}

function session(p: FixtureProvider): ChatFixture {
  const f = new ChatFixture();
  const prof = PROFILES[p];
  f.start(prof.driver, prof.provider, prof.capabilities);
  return f;
}

beforeEach(() => {
  rt = fakeRuntime();
  setProducingRuntime(rt);
  installAgentTelemetry(() => undefined);
  installChatTelemetry();
});
afterEach(() => {
  setProducingRuntime(null);
  _resetChatTelemetryForTests();
  _resetAgentTelemetryForTests();
  removeAllChatEventListeners();
});

describe('chat turns', () => {
  it.each(FIXTURE_PROVIDERS)('replays one turn span with driver, end reason, tool calls and tokens (%s)', (p) => {
    publish(chatFixture(p, 'conversation'));
    const [turn] = spans('clubhouse.agent.turn');
    expect(turn).toBeDefined();
    expect(turn.outcome).toBe('ok');
    expect(turn.endMs - turn.startMs).toBe(72_000);
    expect(attr(turn.attrs, 'clubhouse.chat.driver')).toBe(PROFILES[p].driver);
    expect(attr(turn.attrs, 'clubhouse.orchestrator')).toBe(PROFILES[p].provider);
    expect(attr(turn.attrs, 'clubhouse.turn.end_reason')).toBe('complete');
    // Five explore calls, two edits and one command.
    expect(attr(turn.attrs, 'clubhouse.turn.tool_calls')).toBe(8);
    expect(attr(turn.attrs, 'clubhouse.turn.time_to_first_token_ms')).toBeGreaterThan(0);
    expect(_openTurnsForTests()).toBe(0);

    const durations = counts('clubhouse.agent.turn.duration');
    expect(durations).toHaveLength(1);
    expect(durations[0].value).toBe(72);
    expect(counts('clubhouse.agent.turn.time_to_first_token')).toHaveLength(1);
  });

  it('counts tokens by type from the turn usage event when turn_ended has none', () => {
    publish(chatFixture('codex', 'conversation'));
    const tokens = counts('clubhouse.agent.tokens');
    expect(tokens.map((t) => [attr(t.attrs, 'gen_ai.token.type'), t.value])).toEqual([['input', 24_600], ['output', 1_800]]);
    const [turn] = spans('clubhouse.agent.turn');
    expect(attr(turn.attrs, 'gen_ai.usage.input_tokens')).toBe(24_600);
    expect(counts('clubhouse.agent.cost')).toHaveLength(0);
  });

  it('counts cost and flags API-price estimates', () => {
    publish(chatFixture('claude', 'conversation'));
    const [cost] = counts('clubhouse.agent.cost');
    expect(cost.value).toBe(0.31);
    expect(attr(cost.attrs, 'clubhouse.cost.estimate')).toBe(true);
  });

  it('marks a failed turn with the chat error code', () => {
    publish(chatFixture('claude', 'turn_error'));
    const [turn] = spans('clubhouse.agent.turn');
    expect(turn.outcome).toBe('error');
    expect(turn.errorType).toBe('rate_limited');
    expect(attr(turn.attrs, 'clubhouse.turn.end_reason')).toBe('error');
  });

  it.each([
    ['end_turn', 'complete'], ['cancelled', 'cancelled'], ['timeout', 'timeout'],
    ['max_tokens', 'error'], ['max_turns', 'error'], ['refusal', 'error'], ['error', 'error'],
  ] as const)('maps stop reason %s to %s', (stop, reason) => {
    expect(endReasonFor(stop)).toBe(reason);
  });

  it('uses the stop reason as error.type for max_tokens and refusal', () => {
    const f = new ChatFixture();
    const prof = PROFILES.claude;
    f.start(prof.driver, prof.provider, prof.capabilities);
    f.prompt('t1', 'hi');
    f.end('t1', { stopReason: 'refusal' });
    publish(f.events);
    expect(spans('clubhouse.agent.turn')[0]).toMatchObject({ outcome: 'error', errorType: 'refusal' });
  });

  it('records a cancelled turn as cancelled, not an error', () => {
    const f = new ChatFixture();
    const prof = PROFILES.codex;
    f.start(prof.driver, prof.provider, prof.capabilities);
    f.prompt('t1', 'hi');
    f.end('t1', { stopReason: 'cancelled' });
    publish(f.events);
    expect(spans('clubhouse.agent.turn')[0]).toMatchObject({ outcome: 'cancelled' });
  });
});

describe('tool calls and permissions', () => {
  it('counts each completed tool call once, bucketed by built-in name', () => {
    publish(chatFixture('claude', 'conversation'));
    const calls = counts('clubhouse.agent.tool_calls');
    // Reads and searches carry no native tool name in the fixture, so they bucket as `other`.
    expect(calls).toHaveLength(8);
    expect(calls.filter((c) => attr(c.attrs, 'clubhouse.tool.bucket') === 'Bash')).toHaveLength(1);
    expect(calls.filter((c) => attr(c.attrs, 'clubhouse.tool.bucket') === 'Edit')).toHaveLength(1);
    expect(calls.filter((c) => attr(c.attrs, 'clubhouse.tool.bucket') === 'Write')).toHaveLength(1);
    expect(calls.every((c) => attr(c.attrs, 'clubhouse.tool.result') === 'ok')).toBe(true);
  });

  it('never exports a native tool name outside the built-in list', () => {
    publish(chatFixture('codex', 'conversation'));
    const buckets = counts('clubhouse.agent.tool_calls').map((c) => attr(c.attrs, 'clubhouse.tool.bucket'));
    expect(buckets).not.toContain('commandExecution');
    expect(buckets).not.toContain('fileChange');
  });

  it.each(FIXTURE_PROVIDERS)('replays a chat-path permission span when the request resolves (%s)', (p) => {
    const events = chatFixture(p, 'approval');
    const last = events[events.length - 1];
    publish([...events, { ...last, seq: last.seq + 1, ts: last.ts + 4000, type: 'permission_resolved', data: { requestId: 'perm-1', decision: 'deny', by: 'annex' } } as ChatEvent]);
    const [perm] = spans('clubhouse.agent.permission');
    expect(perm.endMs - perm.startMs).toBe(4200);
    expect(attr(perm.attrs, 'clubhouse.permission.path')).toBe('chat');
    expect(attr(perm.attrs, 'clubhouse.permission.decision')).toBe('deny');
    expect(attr(perm.attrs, 'clubhouse.permission.source')).toBe('annex');
    expect(attr(perm.attrs, 'clubhouse.permission.result')).toBe('resolved');
    const [wait] = counts('clubhouse.agent.permission.wait');
    expect(wait.value).toBeCloseTo(4.2);
    expect(attr(wait.attrs, 'clubhouse.permission.path')).toBe('chat');
  });
});

describe('drift and stalls', () => {
  it.each(FIXTURE_PROVIDERS)('counts protocol_unknown by driver and kind, never by name (%s)', (p) => {
    publish(chatFixture(p, 'protocol_drift'));
    const unknown = counts('clubhouse.chat.protocol.unknown');
    expect(unknown.map((u) => attr(u.attrs, 'clubhouse.chat.protocol.kind'))).toEqual(['notification', 'field']);
    expect(unknown.every((u) => attr(u.attrs, 'clubhouse.chat.driver') === PROFILES[p].driver)).toBe(true);
    expect(unknown.flatMap((u) => u.attrs).some((a) => String(a.value).includes('/') || String(a.value).includes('premium'))).toBe(false);
  });

  it('counts a turn with no events for five minutes as stalled, once', () => {
    const events = chatFixture('codex', 'steer');
    publish(events);
    const last = events[events.length - 1].ts;
    _scanStallsForTests(last + TURN_STALL_MS - 1);
    expect(counts('clubhouse.agent.turn.stalled')).toHaveLength(0);
    _scanStallsForTests(last + TURN_STALL_MS);
    _scanStallsForTests(last + 2 * TURN_STALL_MS);
    const stalled = counts('clubhouse.agent.turn.stalled');
    expect(stalled).toHaveLength(1);
    expect(attr(stalled[0].attrs, 'clubhouse.chat.driver')).toBe('codex_app_server');
  });

  it('does not count a turn waiting on the user as stalled', () => {
    const events = chatFixture('claude', 'approval');
    publish(events);
    _scanStallsForTests(events[events.length - 1].ts + 2 * TURN_STALL_MS);
    expect(counts('clubhouse.agent.turn.stalled')).toHaveLength(0);
  });
});

describe('runs, privacy and cost when off', () => {
  it('opens one chat run per agent and records first output', () => {
    publish(chatFixture('claude', 'conversation'));
    expect(_activeRunsForTests()).toBe(1);
    expect(counts('clubhouse.agent.time_to_first_output')).toHaveLength(1);
    expect(attr(counts('clubhouse.agent.time_to_first_output')[0].attrs, 'clubhouse.agent.runtime')).toBe('chat');
  });

  it('exports no text, ids or paths from any fixture or lifecycle event', () => {
    const SECRET = 'SECRET-text /Users/me/project';
    for (const p of FIXTURE_PROVIDERS) {
      for (const s of FIXTURE_SCENARIOS) {
        const agentId = `${FIXTURE_AGENT_ID}-${p}-${s}`;
        publish(withEverything(chatFixture(p, s, agentId), SECRET));
      }
    }
    const all: TelAttr[] = [
      ...vi.mocked(rt.replaySpan).mock.calls.flatMap((c) => c[0].attrs),
      ...vi.mocked(rt.count).mock.calls.flatMap((c) => (c[2] ?? []) as TelAttr[]),
      ...vi.mocked(rt.event).mock.calls.flatMap((c) => (c[1] ?? []) as TelAttr[]),
      ...vi.mocked(rt.replayTree).mock.calls.flatMap((c) => [c[0].root, ...c[0].children].flatMap((n) => n.attrs)),
    ];
    expect(all.length).toBeGreaterThan(0);
    for (const a of all) {
      expect(['enum', 'int', 'bool']).toContain(a.kind);
      if (typeof a.value === 'string') {
        expect(a.value).not.toMatch(/[/\s]/);
        expect(a.value).not.toContain(FIXTURE_AGENT_ID);
        expect(a.value).not.toContain('SECRET');
      }
    }
    // Exceptions would carry stack text; the subscriber never reports any.
    expect(rt.exception).not.toHaveBeenCalled();
    // Every span and metric emitted is a registered name.
    for (const c of vi.mocked(rt.replaySpan).mock.calls) expect(c[0].name).toMatch(/^clubhouse\./);
  });

  it('does nothing while telemetry is off', () => {
    setProducingRuntime(null);
    publish(chatFixture('claude', 'conversation'));
    expect(_openTurnsForTests()).toBe(0);
    expect(_activeRunsForTests()).toBe(0);
    expect(rt.count).not.toHaveBeenCalled();
    expect(rt.replaySpan).not.toHaveBeenCalled();
  });

  it('keeps the attribute values inside the registry', () => {
    publish(chatFixture('copilot', 'conversation'));
    const [turn] = spans('clubhouse.agent.turn');
    expect(() => ATTR.chatDriver(attr(turn.attrs, 'clubhouse.chat.driver') as never)).not.toThrow();
  });
});

describe('review fixes', () => {
  it('fails an open turn when the CLI exits mid-turn without turn_ended', () => {
    const f = session('codex');
    f.prompt('t1', 'go');
    f.emit('session_ended', { reason: 'process_exit', exitCode: 1 }, { advanceMs: 3000 });
    publish(f.events);
    const [turn] = spans('clubhouse.agent.turn');
    expect(turn).toMatchObject({ outcome: 'error', errorType: 'process_exited' });
    expect(attr(turn.attrs, 'clubhouse.turn.end_reason')).toBe('error');
    expect(_openTurnsForTests()).toBe(0);
  });

  it('keeps a chat error code when the CLI then exits mid-turn', () => {
    const f = session('codex');
    f.prompt('t1', 'go');
    f.emit('error', { code: 'driver_stream_failed', message: 'x', fatal: true }, { turnId: 't1' });
    f.emit('session_ended', { reason: 'error' });
    publish(f.events);
    expect(spans('clubhouse.agent.turn')[0]).toMatchObject({ outcome: 'error', errorType: 'driver_stream_failed' });
  });

  it('cancels an open turn when the session is stopped', () => {
    const f = session('claude');
    f.prompt('t1', 'go');
    f.emit('session_ended', { reason: 'stopped', exitCode: 0 });
    publish(f.events);
    const [turn] = spans('clubhouse.agent.turn');
    expect(turn.outcome).toBe('cancelled');
    expect(attr(turn.attrs, 'clubhouse.turn.end_reason')).toBe('cancelled');
  });

  it('does not count a chat start that fell back to the terminal', () => {
    const f = session('claude');
    f.emit('session_ended', { reason: 'fallback', message: 'Chat start failed; using the terminal' });
    publish(f.events);
    expect(_activeRunsForTests()).toBe(0);
    expect(spans('clubhouse.agent.turn')).toHaveLength(0);
    expect(counts('clubhouse.agent.runs')).toHaveLength(0);
  });

  it('skips permissions the agent withdrew itself', () => {
    const f = session('claude');
    f.prompt('t1', 'go');
    f.emit('permission_request', { requestId: 'r1', title: 't', toolName: 'Bash', options: [] }, { turnId: 't1' });
    f.emit('permission_resolved', { requestId: 'r1', decision: 'cancelled', by: 'agent' });
    publish(f.events);
    expect(spans('clubhouse.agent.permission')).toHaveLength(0);
    expect(counts('clubhouse.agent.permission.wait')).toHaveLength(0);
  });

  it('records a timed-out chat permission as a timeout', () => {
    const f = session('claude');
    f.emit('permission_request', { requestId: 'r1', title: 't', toolName: 'Bash', options: [] });
    f.emit('permission_resolved', { requestId: 'r1', decision: 'cancelled', by: 'timeout' });
    publish(f.events);
    const [perm] = spans('clubhouse.agent.permission');
    expect(perm.outcome).toBe('timeout');
    expect(attr(perm.attrs, 'clubhouse.permission.result')).toBe('timeout');
  });

  it('counts a tool call once even if it repeats or updates after completing', () => {
    const f = session('claude');
    f.prompt('t1', 'go');
    f.emit('tool_call', { toolCallId: 'c1', kind: 'execute', title: 'ls', status: 'in_progress', toolName: 'Bash' }, { turnId: 't1' });
    f.emit('tool_call_update', { toolCallId: 'c1', status: 'completed' }, { turnId: 't1' });
    f.emit('tool_call_update', { toolCallId: 'c1', status: 'completed' }, { turnId: 't1' });
    f.emit('tool_call', { toolCallId: 'c1', kind: 'execute', title: 'ls', status: 'completed', toolName: 'Bash' }, { turnId: 't1' });
    f.end('t1', { stopReason: 'end_turn' });
    publish(f.events);
    expect(counts('clubhouse.agent.tool_calls')).toHaveLength(1);
    expect(attr(spans('clubhouse.agent.turn')[0].attrs, 'clubhouse.turn.tool_calls')).toBe(1);
  });
});

describe('token figures from the shared meter (#5471)', () => {
  /** What another listener on the same meter is given for these events. */
  function published(events: ChatEvent[]): RunUsageEvent[] {
    const seen: RunUsageEvent[] = [];
    const stop = subscribeRunUsage((usage) => seen.push(usage));
    try { publish(events); } finally { stop(); }
    return seen;
  }
  const spanTokens = () => spans('clubhouse.agent.turn').map((s) => [attr(s.attrs, 'gen_ai.usage.input_tokens'), attr(s.attrs, 'gen_ai.usage.output_tokens')]);
  const counted = (type: 'input' | 'output') =>
    counts('clubhouse.agent.tokens').filter((c) => attr(c.attrs, 'gen_ai.token.type') === type).map((c) => c.value);
  /** A resumed Codex session: its running totals carry earlier use. */
  function resumed(): ChatFixture {
    const { driver, provider, capabilities } = PROFILES.codex;
    return new ChatFixture().emit('session_started', { driver, provider, cwd: '/w', resumed: true, capabilities });
  }

  it('match the meter for a repeated turn, a resumed session, running totals and a subagent', () => {
    const f = resumed();
    f.prompt('t1', 'go');
    f.emit('usage', { scope: 'session', threadId: 'main', coverage: 'main', tokens: { input: 9_100, output: 910 } }, { turnId: 't1' });
    f.emit('subagent', { subagentId: 'sub', name: 'sub', status: 'running' }, { turnId: 't1' });
    f.emit('usage', { scope: 'session', threadId: 'sub', subagentId: 'sub', coverage: 'main', tokens: { input: 40, output: 4 } }, { turnId: 't1' });
    f.end('t1', { stopReason: 'end_turn', usage: { input: 100, output: 10 } });
    f.end('t1', { stopReason: 'end_turn', usage: { input: 100, output: 10 } });
    f.prompt('t2', 'only a usage event');
    f.emit('usage', { scope: 'turn', tokens: { input: 200, output: 20 } }, { turnId: 't2' });
    f.emit('usage', { scope: 'session', threadId: 'main', coverage: 'main', tokens: { input: 9_300, output: 930 } }, { turnId: 't2' });
    f.end('t2', { stopReason: 'end_turn' });
    f.prompt('t3', 'only a running total');
    f.emit('usage', { scope: 'session', threadId: 'main', coverage: 'main', tokens: { input: 9_400, output: 940 } }, { turnId: 't3' });
    f.end('t3', { stopReason: 'end_turn' });
    f.emit('session_ended', { reason: 'idle_timeout' });

    const turns = published(f.events).flatMap((u) => u.samples).filter((s) => s.kind === 'turn').map((s) => [s.figures.input, s.figures.output]);
    expect(turns).toEqual([[100, 10], [200, 20], [undefined, undefined]]);
    expect(spanTokens()).toEqual(turns);
    expect(counted('input')).toEqual([100, 200]);
    expect(counted('output')).toEqual([10, 20]);
  });

  it('counts the tokens of a turn id that starts and ends again only once', () => {
    const f = session('codex');
    for (let i = 0; i < 2; i++) f.prompt('t1', 'go').end('t1', { stopReason: 'end_turn', usage: { input: 100, output: 10 } });
    publish(f.events);
    expect(spanTokens()).toEqual([[100, 10], [undefined, undefined]]);
    expect(counted('input')).toEqual([100]);
    expect(counted('output')).toEqual([10]);
  });

  it('gives a turn cut off by the session end its own figures, never the running totals', () => {
    const f = resumed();
    f.prompt('t1', 'go');
    f.emit('usage', { scope: 'turn', tokens: { input: 100, output: 10 }, costUsd: 0.5 }, { turnId: 't1' });
    f.emit('usage', { scope: 'session', threadId: 'main', tokens: { input: 9_100, output: 910 }, costUsd: 9 }, { turnId: 't1' });
    f.emit('session_ended', { reason: 'process_exit', exitCode: 1 });
    const closing = published(f.events).flatMap((u) => u.samples);
    expect(closing).toEqual([expect.objectContaining({ kind: 'final', figures: { input: 9_100, output: 910 } })]);
    expect(spanTokens()).toEqual([[100, 10]]);
    expect(counted('input')).toEqual([100]);
    expect(counts('clubhouse.agent.cost').map((c) => c.value)).toEqual([0.5]);
  });

  it("never takes a subagent's turn figures as the turn's own", () => {
    const f = session('codex');
    f.prompt('t1', 'go');
    f.emit('usage', { scope: 'turn', tokens: { input: 100, output: 10 }, costUsd: 0.5 }, { turnId: 't1' });
    f.emit('usage', { scope: 'turn', subagentId: 'sub', tokens: { input: 40, output: 4 }, costUsd: 9 }, { turnId: 't1' });
    f.emit('session_ended', { reason: 'process_exit', exitCode: 1 });
    publish(f.events);
    expect(spanTokens()).toEqual([[100, 10]]);
    expect(counted('input')).toEqual([100]);
    expect(counted('output')).toEqual([10]);
    expect(counts('clubhouse.agent.cost').map((c) => c.value)).toEqual([0.5]);
  });

  it('gives a cut-off turn no tokens when only running totals were reported', () => {
    const f = resumed();
    f.prompt('t1', 'go');
    f.emit('usage', { scope: 'session', threadId: 'main', tokens: { input: 9_100, output: 910 } }, { turnId: 't1' });
    f.emit('session_ended', { reason: 'stopped' });
    publish(f.events);
    expect(spanTokens()).toEqual([[undefined, undefined]]);
    expect(counts('clubhouse.agent.tokens')).toHaveLength(0);
  });

  it('drops only its own state when telemetry is turned off mid-turn', () => {
    const f = session('codex').prompt('t1', 'go');
    const opened = f.events.length;
    f.emit('session_state', { state: 'running' });
    const whileOff = f.events.length;
    f.end('t1', { stopReason: 'end_turn', usage: { input: 100, output: 10 } });
    const seen: RunUsageEvent[] = [];
    const stop = subscribeRunUsage((usage) => seen.push(usage));
    try {
      publish(f.events.slice(0, opened));
      expect(_openTurnsForTests()).toBe(1);
      setProducingRuntime(null);
      publish(f.events.slice(opened, whileOff));
      expect(_openTurnsForTests()).toBe(0);
      setProducingRuntime(rt);
      publish(f.events.slice(whileOff));
    } finally {
      stop();
    }
    expect(spans('clubhouse.agent.turn')).toHaveLength(0);
    expect(counts('clubhouse.agent.tokens')).toHaveLength(0);
    expect(seen.flatMap((u) => u.samples).map((s) => s.figures)).toEqual([{ input: 100, output: 10 }]);
  });
});

// Exercise model evidence through the installed chat bus subscriber and real turn recorder.
it.each(['gpt-6.1-sol', null])('clears replaced context through chat telemetry (%s)', model => {
  const base = chatFixture('codex', 'conversation')[0];
  const emit = (type: string, data: unknown) => publishChatEvent({ ...base, type, data, turnId: 'model-test' } as ChatEvent);
  emit('session_started', { driver: PROFILES.codex.driver, provider: PROFILES.codex.provider, model: 'gpt-6-luna' });
  emit('turn_started', {});
  emit('usage', { scope: 'turn', context: { used: 1200, size: 200000 } });
  emit('session_info', { model });
  emit('turn_ended', { stopReason: 'end_turn', usage: { input: 100 } });
  const [record] = spans('clubhouse.agent.turn');
  expect(attr(record.attrs, 'clubhouse.model.exact')).toBe(model ?? 'default');
  expect(attr(record.attrs, 'clubhouse.turn.context_tokens')).toBeUndefined();
  expect(attr(record.attrs, 'clubhouse.turn.context_limit')).toBeUndefined();
});
