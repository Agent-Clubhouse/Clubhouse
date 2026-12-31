/**
 * foldChatEvents changes the items array it builds in place (#4463). These
 * check that it still gives exactly what folding one event at a time gives,
 * never changes a state passed in, and (with CHAT_FOLD_BENCH=1) is linear.
 */
import { describe, it, expect } from 'vitest';
import type { ChatEvent, ChatEventDataMap, ChatEventType } from '../../shared/chat';
import { COMPACTION_SETTLED, COMPACTION_STARTED, MINIMAL_CHAT_CAPABILITIES } from '../../shared/chat';
import { createChatViewState, foldChatEvents, reduceChatEvent, type ChatViewState } from './chatStore';
import { withFoldDraft } from './chatItems';
import queuedBurstsFixture from '../../../test/fixtures/annex-mobile/queued-bursts.json';

const AGENT = 'agent-fold';

/** A small seeded generator, so a failure reproduces. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * A session shaped like a real one: turns of streamed messages and thoughts,
 * tool calls with appended output, permissions, questions, queued messages,
 * compactions, notices and errors, a second session, and some replayed
 * (duplicate) events, which the fold must drop.
 */
function syntheticSession(seed: number, targetEvents: number, chunksPerMessage = 20, newSessions = true): ChatEvent[] {
  const random = rng(seed);
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(random() * xs.length)];
  const events: ChatEvent[] = [];
  const seqs: Record<string, number> = {};
  let ts = 1_000;
  let sessionId = 's1';
  let turn = 0;
  const emit = <T extends ChatEventType>(type: T, data: ChatEventDataMap[T], turnId?: string) => {
    const seq = (seqs[sessionId] = (seqs[sessionId] ?? 0) + 1);
    ts += 1 + Math.floor(random() * 5);
    events.push({ v: 2, agentId: AGENT, sessionId, seq, ts, type, data, ...(turnId && { turnId }) } as ChatEvent);
  };
  const start = () => emit('session_started', {
    driver: 'claude_agent_sdk', provider: 'claude-code', cwd: '/p', resumed: sessionId !== 's1',
    capabilities: { ...MINIMAL_CHAT_CAPABILITIES, subagents: 'full' },
  });
  start();
  emit('session_info', { nativeSessionId: `native-${sessionId}`, model: 'm1', models: [{ id: 'm1', name: 'M1' }] as never });
  while (events.length < targetEvents) {
    turn++;
    const turnId = `t${turn}`;
    if (random() < 0.3) emit('user_message', { messageId: `q${turn}`, content: [{ type: 'text', text: `queued ${turn}` }], source: 'user', delivery: 'queued' });
    else emit('user_message', { messageId: `u${turn}`, content: [{ type: 'text', text: `hello ${turn}` }], source: 'user', delivery: 'auto' });
    if (random() < 0.1) emit('queue_state', { queuedMessageIds: [], transition: { messageIds: [`q${turn}`], status: pick(['dispatching', 'delivered', 'failed'] as const) } });
    emit('turn_started', { trigger: 'auto' }, turnId);
    const steps = 2 + Math.floor(random() * 6);
    for (let step = 0; step < steps; step++) {
      const sub = random() < 0.15 ? `sub-${turn}` : undefined;
      const r = random();
      if (r < 0.35) {
        const id = `${turnId}-m${step}`;
        const chunks = 1 + Math.floor(random() * chunksPerMessage * 2);
        for (let c = 0; c < chunks; c++) emit('agent_message_chunk', { messageId: id, text: `w${c} `, ...(sub && { subagentId: sub }) }, turnId);
        if (random() < 0.8) emit('agent_message', { messageId: id, text: `final ${id}`, ...(sub && { subagentId: sub }) }, turnId);
      } else if (r < 0.5) {
        const id = `${turnId}-th${step}`;
        const chunks = 1 + Math.floor(random() * chunksPerMessage);
        for (let c = 0; c < chunks; c++) emit('agent_thought_chunk', { messageId: id, text: `t${c} ` }, turnId);
        emit('agent_thought', { messageId: id, text: `thought ${id}`, durationMs: 5 }, turnId);
      } else if (r < 0.75) {
        const id = `${turnId}-tool${step}`;
        if (sub) emit('subagent', { subagentId: sub, name: 'helper', status: 'running', parentToolCallId: id }, turnId);
        emit('tool_call', { toolCallId: id, kind: 'execute', title: `run ${step}`, status: 'in_progress', rawInput: { step }, ...(sub && { subagentId: sub }) }, turnId);
        const updates = Math.floor(random() * 6);
        for (let u = 0; u < updates; u++) {
          emit('tool_call_update', { toolCallId: id, content: [{ type: 'content', content: { type: 'text', text: `out ${u}` } }] as never, contentMode: random() < 0.7 ? 'append' : 'replace' }, turnId);
        }
        emit('tool_call_update', { toolCallId: id, status: random() < 0.9 ? 'completed' : 'failed', rawOutput: { ok: true }, durationMs: 3 }, turnId);
      } else if (r < 0.82) {
        const requestId = `${turnId}-perm${step}`;
        const toolCallId = `${turnId}-ptool${step}`;
        emit('tool_call', { toolCallId, kind: 'edit', title: 'edit', status: 'pending' }, turnId);
        if (random() < 0.5) emit('plan_document', { planId: `${turnId}-plan`, markdown: '# plan', status: 'ready', toolCallId }, turnId);
        emit('permission_request', { requestId, title: 'Allow?', toolCallId, options: [{ optionId: 'a', name: 'Allow', kind: 'allow_once' }] as never }, turnId);
        if (random() < 0.85) emit('permission_resolved', { requestId, decision: pick(['allow', 'deny', 'cancelled'] as const), by: 'user' }, turnId);
      } else if (r < 0.88) {
        const requestId = `${turnId}-q${step}`;
        emit('question', { requestId, questions: [{ id: 'x', question: 'Which?', options: [] }] as never }, turnId);
        if (random() < 0.6) emit('question_resolved', { requestId, answers: { x: ['a'] } as never, ...(random() < 0.2 && { cancelled: true }) }, turnId);
      } else if (r < 0.92) {
        emit('notice', { level: 'info', code: COMPACTION_STARTED, message: 'Compacting' }, turnId);
        if (random() < 0.5) emit('notice', { level: 'info', code: COMPACTION_STARTED, message: 'Compacting again' }, turnId);
        if (random() < 0.7) emit('notice', { level: 'info', code: pick(COMPACTION_SETTLED), message: 'Compacted' }, turnId);
      } else if (r < 0.96) {
        emit('error', { code: 'internal' as never, message: 'oops', fatal: random() < 0.2 }, turnId);
      } else {
        emit('usage', { scope: 'turn', tokens: { input: 10, output: 5 } }, turnId);
        emit('plan', { entries: [{ content: 'step', status: 'in_progress', priority: 'medium' }] as never }, turnId);
      }
    }
    if (random() < 0.05) emit('protocol_unknown', { driver: 'claude_agent_sdk', kind: 'notification', name: 'odd' }, turnId);
    if (random() < 0.05) emit('workspace_changed', { reason: 'vcs' });
    emit('turn_ended', { stopReason: pick(['end_turn', 'end_turn', 'end_turn', 'cancelled', 'error'] as const), usage: { input: 100, output: 20 } }, turnId);
    // Replays: the fold must ignore them by seq.
    if (random() < 0.05 && events.length > 10) events.push(events[events.length - 1 - Math.floor(random() * 5)]);
    if (newSessions && random() < 0.01) {
      emit('session_ended', { reason: 'exit' });
      sessionId = `s${Number(sessionId.slice(1)) + 1}`;
      start();
    }
  }
  return events;
}

const oneByOne = (events: readonly ChatEvent[], initial?: ChatViewState): ChatViewState =>
  events.reduce<ChatViewState>((state, event) => (event.agentId === AGENT ? reduceChatEvent(state, event) : state), initial ?? createChatViewState(AGENT));

describe('streamed tool output', () => {
  function update(seq: number, toolCallId: string, mode: 'append' | 'replace' = 'append'): ChatEvent {
    return {
      v: 2, agentId: AGENT, sessionId: 's', seq, ts: seq, type: 'tool_call_update',
      data: { toolCallId, contentMode: mode, content: [{ type: 'terminal', output: String(seq) }] },
    };
  }

  it('builds one content array per interleaved stream in a replay', () => {
    const events = Array.from({ length: 128 }, (_, i) => update(i + 1, i % 2 ? 'a' : 'b'));
    const arrays = new Set();
    let state = createChatViewState(AGENT);
    withFoldDraft(() => {
      for (const event of events) {
        state = reduceChatEvent(state, event);
        for (const item of state.items) if (item.kind === 'tool_call') arrays.add(item.content);
      }
    });
    expect(arrays.size).toBe(2);
    expect(state).toEqual(oneByOne(events));
  });

  it('leaves earlier pages, replacement events and completed folds unchanged on later appends', () => {
    const first = [update(1, 'a'), update(2, 'a')];
    const more = [update(3, 'a'), update(4, 'a'), update(5, 'a', 'replace'), update(6, 'a'), update(7, 'a')];
    const events = structuredClone([...first, ...more]);
    const page = foldChatEvents(undefined, AGENT, first);
    const replay = foldChatEvents(page, AGENT, more);
    const live = reduceChatEvent(replay, update(8, 'a'));

    expect([...first, ...more]).toEqual(events);
    expect(page).toEqual(oneByOne(events.slice(0, 2)));
    expect(replay).toEqual(oneByOne(events));
    expect(live).toEqual(oneByOne([...events, update(8, 'a')]));
  });
});

describe('foldChatEvents', () => {
  it.each([1, 2, 3, 4, 5, 6, 7, 8])('equals folding one event at a time (seed %i)', (seed) => {
    const events = syntheticSession(seed, 3_000);
    expect(foldChatEvents(undefined, AGENT, events)).toEqual(oneByOne(events));
  });

  it.each([11, 12, 13])('equals folding one event at a time when split into pages (seed %i)', (seed) => {
    const events = syntheticSession(seed, 2_000);
    const random = rng(seed);
    let state: ChatViewState | undefined;
    for (let i = 0; i < events.length;) {
      const n = 1 + Math.floor(random() * 300);
      state = foldChatEvents(state, AGENT, events.slice(i, i + n));
      i += n;
    }
    expect(state).toEqual(oneByOne(events));
  });

  it('never changes the state it is given', () => {
    const events = syntheticSession(21, 2_000);
    const before = oneByOne(events.slice(0, 1_000));
    const snapshot = structuredClone(before);
    const items = before.items;
    const after = foldChatEvents(before, AGENT, events.slice(1_000));
    expect(before).toEqual(snapshot);
    expect(before.items).toBe(items);
    expect(after.items).not.toBe(items);
    expect(after).toEqual(oneByOne(events.slice(1_000), snapshot));
  });

  it('a live event after a fold copies the items again', () => {
    const events = syntheticSession(22, 500);
    const folded = foldChatEvents(undefined, AGENT, events.slice(0, -1));
    const items = folded.items;
    const copy = items.slice();
    const next = reduceChatEvent(folded, events[events.length - 1]);
    expect(folded.items).toBe(items);
    expect(folded.items).toEqual(copy);
    if (next !== folded && next.items !== items) expect(next.items).not.toBe(items);
  });

  it('equals folding one event at a time for the annex queued-burst fixtures', () => {
    const fixtures = Object.values(queuedBurstsFixture as unknown as Record<string, { events?: ChatEvent[] }>)
      .map((entry) => entry?.events).filter((events): events is ChatEvent[] => Array.isArray(events) && events.length > 0);
    expect(fixtures.length).toBeGreaterThan(0);
    for (const events of fixtures) {
      const agentId = events[0].agentId;
      const single = events.reduce<ChatViewState>((s, e) => reduceChatEvent(s, e), createChatViewState(agentId));
      expect(foldChatEvents(undefined, agentId, events)).toEqual(single);
    }
  });

  // A timing check, so not a CI gate: CHAT_FOLD_BENCH=1 runs it.
  it.runIf(process.env.CHAT_FOLD_BENCH === '1')('folds 50,000 events in under 3x the time of 25,000', () => {
    // One long conversation: a new session would start the items over.
    const big = syntheticSession(99, 50_000, 20, false);
    const half = big.slice(0, 25_000);
    const time = (events: ChatEvent[]) => {
      let best = Infinity;
      for (let i = 0; i < 5; i++) {
        const t0 = performance.now();
        foldChatEvents(undefined, AGENT, events);
        best = Math.min(best, performance.now() - t0);
      }
      return best;
    };
    time(half);
    const t25 = time(half);
    const t50 = time(big);
    const items = foldChatEvents(undefined, AGENT, big).items.length;
    process.stderr.write(`fold 25k: ${t25.toFixed(1)} ms, 50k: ${t50.toFixed(1)} ms, ratio ${(t50 / t25).toFixed(2)}, ${items} items\n`);
    expect(t50 / t25).toBeLessThan(3);
  });
});

describe('a limit status in the meter (#6830)', () => {
  const HOUR = 3_600_000;
  const usage = (seq: number, ts: number, limit: ChatEventDataMap['usage']['limits'] & object): ChatEvent =>
    ({ agentId: 'a', sessionId: 's', seq, ts, type: 'usage', data: { scope: 'session', limits: limit } }) as ChatEvent;
  const reached = usage(1, 0, [{ window: '5h', status: 'exceeded', utilization: 1, resetsAt: HOUR }]);
  const after = (next: ChatEvent) => foldChatEvents(undefined, 'a', [reached, next]).usage.limits[0].status;

  it('ends when a reading names a later reset, or its own reset has passed', () => {
    expect(after(usage(2, 1, [{ window: '5h', utilization: 0.2, resetsAt: 6 * HOUR }]))).toBeUndefined();
    expect(after(usage(2, HOUR, [{ window: '5h', utilization: 0.2, resetsAt: HOUR }]))).toBeUndefined();
  });

  it('stays within its window, and through a late reading of an earlier one', () => {
    expect(after(usage(2, 1, [{ window: '5h', utilization: 0.9, resetsAt: HOUR }]))).toBe('exceeded');
    expect(after(usage(2, 1, [{ window: '5h', utilization: 0.2, resetsAt: HOUR / 4 }]))).toBe('exceeded');
  });
});
