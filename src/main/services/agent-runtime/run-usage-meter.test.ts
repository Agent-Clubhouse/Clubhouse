import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const bus = vi.hoisted(() => ({ subscribed: 0, unsubscribed: 0 }));
vi.mock('./chat-event-bus', async (original) => {
  const real = await original<typeof import('./chat-event-bus')>();
  return { ...real, onChatEvent: (listener: Parameters<typeof real.onChatEvent>[0]) => {
    bus.subscribed++;
    const stop = real.onChatEvent(listener);
    return () => { bus.unsubscribed++; stop(); };
  } };
});

import type { ChatEvent } from '../../../shared/chat';
import { publishChatEvent } from './chat-event-bus';
import { readRunUsage, subscribeRunUsage, type RunUsageEvent } from './run-usage-meter';

let stops: Array<() => void> = [];
let seq = 0;

beforeEach(() => {
  bus.subscribed = 0;
  bus.unsubscribed = 0;
});
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});

function listen(listener?: (usage: RunUsageEvent) => void): { seen: RunUsageEvent[]; stop: () => void } {
  const seen: RunUsageEvent[] = [];
  const stop = subscribeRunUsage(listener ?? ((usage) => seen.push(usage)));
  stops.push(stop);
  return { seen, stop };
}

function emit(type: string, data: unknown, turnId?: string, sessionId = 's1', agentId = 'a'): void {
  publishChatEvent({ v: 1, agentId, sessionId, seq: ++seq, ts: seq, type, data, ...(turnId && { turnId }) } as unknown as ChatEvent);
}

const start = (sessionId = 's1', agentId = 'a') =>
  emit('session_started', { driver: 'codex_app_server', provider: 'codex', cwd: '/w', resumed: true, capabilities: {} }, undefined, sessionId, agentId);
const samples = (seen: RunUsageEvent[]) => seen.flatMap((u) => u.samples);
const endTurn = (turnId: string, input: number, sessionId = 's1', agentId = 'a') => {
  emit('turn_started', { trigger: 'prompt' }, turnId, sessionId, agentId);
  emit('turn_ended', { stopReason: 'end_turn', usage: { input, output: 1 } }, turnId, sessionId, agentId);
};

describe('run usage meter', () => {
  it('subscribes to the chat bus once, and leaves it with its last listener', () => {
    const first = listen();
    const second = listen();
    expect([bus.subscribed, bus.unsubscribed]).toEqual([1, 0]);
    first.stop();
    first.stop();
    expect(bus.unsubscribed).toBe(0);
    second.stop();
    expect(bus.unsubscribed).toBe(1);
    listen();
    expect(bus.subscribed).toBe(2);
  });

  it('gives two listeners the same figures for a repeated turn, a resumed session, running totals and a subagent', () => {
    const first = listen();
    const second = listen();
    start();
    emit('turn_started', { trigger: 'prompt' }, 't1');
    emit('usage', { scope: 'session', threadId: 'main', coverage: 'main', tokens: { input: 900, output: 90 } }, 't1');
    emit('subagent', { subagentId: 'sub' }, 't1');
    emit('usage', { scope: 'session', threadId: 'sub', subagentId: 'sub', coverage: 'main', tokens: { input: 40, output: 4 } }, 't1');
    emit('turn_ended', { stopReason: 'end_turn', usage: { input: 100, output: 10 } }, 't1');
    emit('turn_ended', { stopReason: 'end_turn', usage: { input: 100, output: 10 } }, 't1');
    emit('usage', { scope: 'session', threadId: 'main', coverage: 'main', tokens: { input: 1000, output: 100 } }, 't1');
    emit('session_ended', { reason: 'stopped' });

    expect(samples(first.seen)).toEqual([
      expect.objectContaining({ kind: 'turn', source: 'cumulative_delta', dedup: 'turn_id', turnIndex: 1, figures: { input: 100, output: 10 } }),
      expect.objectContaining({ kind: 'final', scope: 'main', baseline: 'lifetime', subagentExcluded: true, figures: { input: 1000, output: 100 } }),
      expect.objectContaining({ kind: 'final', scope: 'inclusive', baseline: 'lifetime', figures: { input: 1040, output: 104 } }),
    ]);
    expect(second.seen).toEqual(first.seen);
  });

  it('keeps each agent session apart, and measures only sessions it saw start', () => {
    const { seen } = listen();
    endTurn('t1', 1);
    start('s1');
    start('s2');
    start('s1', 'b');
    endTurn('t1', 2, 's1');
    endTurn('t1', 3, 's2');
    endTurn('t1', 4, 's1', 'b');
    emit('session_ended', { reason: 'stopped' }, undefined, 's1');
    endTurn('t2', 5, 's1');
    expect(seen.filter((u) => u.event.type === 'session_started')).toHaveLength(3);
    expect(samples(seen).map((s) => s.figures.input)).toEqual([2, 3, 4]);
  });

  it('starts a session over when it starts again without an end, as one resumed after a context clear does', () => {
    const { seen } = listen();
    start('s1');
    endTurn('t1', 1);
    emit('usage', { scope: 'session', threadId: 'main', tokens: { input: 900, output: 90 } });
    emit('error', { code: 'rate_limited', message: 'x', fatal: false });
    emit('turn_started', { trigger: 'prompt' }, 'left-open');
    start('s2');
    start('s1');
    expect(seen.filter((u) => u.event.type === 'session_started').map((u) => u.event.sessionId)).toEqual(['s1', 's2', 's1']);
    expect(readRunUsage('a', ['s1'], 1)).toEqual({ finals: [], hasOpenTurns: false, authErrors: 0, rateLimitErrors: 0, quotaErrors: 0 });
    endTurn('t2', 2);
    expect(samples(seen).map((s) => [s.turnIndex, s.figures.input])).toEqual([[1, 1], [1, 2]]);
  });

  it('forgets its sessions when the last listener leaves', () => {
    const first = listen();
    start();
    first.stop();
    const { seen } = listen();
    endTurn('t1', 1);
    expect(samples(seen)).toEqual([]);
  });

  it('passes on the events of a session it did not see start, without figures', () => {
    const { seen } = listen();
    endTurn('t1', 1);
    emit('session_ended', { reason: 'error' });
    expect(seen.map((u) => [u.event.type, u.samples])).toEqual([['turn_started', []], ['turn_ended', []], ['session_ended', []]]);
  });

  it('reads a session before it ends without taking anything from its end', () => {
    const { seen } = listen();
    start();
    emit('turn_started', { trigger: 'prompt' }, 't1');
    emit('usage', { scope: 'session', threadId: 'main', coverage: 'main', tokens: { input: 900, output: 90 } }, 't1');
    emit('error', { code: 'auth_required', message: 'x', fatal: false });
    emit('error', { code: 'rate_limited', message: 'x', fatal: false });
    const reading = readRunUsage('a', ['s1'], 50);
    expect(reading).toEqual({
      finals: [expect.objectContaining({ kind: 'final', measuredAtMs: 50, figures: { input: 900, output: 90 } })],
      hasOpenTurns: true, authErrors: 1, rateLimitErrors: 1, quotaErrors: 0,
    });
    expect(readRunUsage('a', ['s1'], 50)).toEqual(reading);
    emit('session_ended', { reason: 'stopped' });
    expect(samples(seen).map((s) => [s.kind, s.figures.input])).toEqual([['final', 900]]);
  });

  it('can still be read by a listener told of the end, and not after it', () => {
    const ends: number[] = [];
    listen(({ event }) => {
      if (event.type === 'session_ended') ends.push(readRunUsage('a', ['s1', 's2'], event.ts).finals.length);
    });
    start('s1');
    start('s2');
    emit('usage', { scope: 'session', threadId: 'one', tokens: { input: 5, output: 1 } }, undefined, 's1');
    emit('usage', { scope: 'session', threadId: 'two', tokens: { input: 6, output: 1 } }, undefined, 's2');
    emit('session_ended', { reason: 'stopped' }, undefined, 's2');
    expect(ends).toEqual([2]);
    expect(readRunUsage('a', ['s1', 's2'], 1).finals.map((s) => s.figures.input)).toEqual([5]);
    expect(readRunUsage('b', ['s1'], 1)).toEqual({ finals: [], hasOpenTurns: false, authErrors: 0, rateLimitErrors: 0, quotaErrors: 0 });
  });

  it('keeps feeding the others when one listener throws', () => {
    listen(() => { throw new Error('listener'); });
    const { seen } = listen();
    start();
    endTurn('t1', 7);
    expect(samples(seen).map((s) => s.figures.input)).toEqual([7]);
  });
});

it('is the only place that starts a run usage tracker, besides the accounting itself', () => {
  const main = path.resolve(__dirname, '../..');
  const makers = readdirSync(main, { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.[cm]?tsx?$/.test(file) && !/\.(test|qa)\./.test(file))
    .filter((file) => /\bnew\s+RunUsageTracker\b/.test(readFileSync(path.join(main, file), 'utf8')))
    .map((file) => file.split(path.sep).join('/'))
    .sort();
  expect(makers).toEqual(['services/agent-runtime/run-usage-meter.ts', 'telemetry/helper-usage-accounting.ts']);
});
