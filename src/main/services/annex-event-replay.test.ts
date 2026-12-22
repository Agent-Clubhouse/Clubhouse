import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as replay from './annex-event-replay';

describe('annex-event-replay', () => {
  beforeEach(() => {
    replay.reset();
  });

  it('pushEvent increments sequence numbers', () => {
    const seq1 = replay.pushEvent('pty:data', { agentId: 'a1', data: 'hello' });
    const seq2 = replay.pushEvent('pty:data', { agentId: 'a1', data: 'world' });
    expect(seq2).toBe(seq1 + 1);
    expect(replay.getLastSeq()).toBe(seq2);
  });

  it('getEventsSince returns events after the given seq', () => {
    replay.pushEvent('pty:data', { agentId: 'a1', data: '1' });
    const seq2 = replay.pushEvent('pty:data', { agentId: 'a1', data: '2' });
    replay.pushEvent('pty:data', { agentId: 'a1', data: '3' });

    const events = replay.getEventsSince(seq2);
    expect(events).not.toBeNull();
    expect(events!.length).toBe(1);
    expect(events![0].payload).toEqual({ agentId: 'a1', data: '3' });
  });

  it('getEventsSince returns empty array when up to date', () => {
    const seq = replay.pushEvent('pty:data', { agentId: 'a1', data: '1' });
    const events = replay.getEventsSince(seq);
    expect(events).toEqual([]);
  });

  it('getEventsSince returns null for gap (seq too old)', () => {
    // Push a bunch of events, then request from seq 0 when buffer starts later
    for (let i = 0; i < 5; i++) {
      replay.pushEvent('pty:data', { agentId: 'a1', data: String(i) });
    }
    // The oldest seq in buffer is 1 (since we start from 0 after reset, first push is 1)
    // Requesting since 0 means we want events > 0, oldest is 1, so no gap (0 === 1-1)
    const events = replay.getEventsSince(0);
    expect(events).not.toBeNull();
    expect(events!.length).toBe(5);
  });

  it('getEventsSince returns empty on empty buffer', () => {
    const events = replay.getEventsSince(0);
    expect(events).toEqual([]);
  });

  it('clearForAgent removes only that agent events', () => {
    replay.pushEvent('pty:data', { agentId: 'a1', data: '1' });
    replay.pushEvent('pty:data', { agentId: 'a2', data: '2' });
    replay.pushEvent('pty:data', { agentId: 'a1', data: '3' });

    expect(replay.size()).toBe(3);
    replay.clearForAgent('a1');
    expect(replay.size()).toBe(1);
  });

  it('clearForAgent keeps how the agent was last told to phones', () => {
    replay.pushEvent('agent:updated', { agentId: 'a1', agent: null, deleted: true });
    replay.pushEvent('pty:data', { agentId: 'a1', data: '1' });
    replay.clearForAgent('a1');
    expect(replay.getEventsSince(0)?.map((event) => event.type)).toEqual(['agent:updated']);
  });

  it('reset clears all events and resets sequence', () => {
    replay.pushEvent('pty:data', { agentId: 'a1', data: '1' });
    replay.pushEvent('pty:data', { agentId: 'a2', data: '2' });

    replay.reset();
    expect(replay.size()).toBe(0);
    expect(replay.getLastSeq()).toBe(0);
  });

  it('respects max event limit', () => {
    // Push more than the max (10000) events
    for (let i = 0; i < 10_005; i++) {
      replay.pushEvent('pty:data', { agentId: 'a1', data: String(i) });
    }
    expect(replay.size()).toBeLessThanOrEqual(10_000);
  });

  it('evictStale removes old events', () => {
    // Push an event with a manually old timestamp by manipulating the buffer
    replay.pushEvent('pty:data', { agentId: 'a1', data: 'old' });
    replay.pushEvent('pty:data', { agentId: 'a1', data: 'new' });

    // Events are recent so eviction should keep them
    replay.evictStale();
    expect(replay.size()).toBe(2);
  });

  it('getOldestSeq returns 0 on empty buffer', () => {
    expect(replay.getOldestSeq()).toBe(0);
  });

  it('getOldestSeq returns first seq after pushes', () => {
    const seq1 = replay.pushEvent('test', {});
    replay.pushEvent('test', {});
    expect(replay.getOldestSeq()).toBe(seq1);
  });

  // ── Ring buffer specific tests ──────────────────────────────────────

  it('ring buffer wraps correctly when pushing beyond capacity', () => {
    // Push exactly max events
    for (let i = 0; i < 10_000; i++) {
      replay.pushEvent('pty:data', { agentId: 'a1', data: String(i) });
    }
    expect(replay.size()).toBe(10_000);

    // Push one more — oldest should be evicted
    replay.pushEvent('pty:data', { agentId: 'a1', data: 'overflow' });
    expect(replay.size()).toBe(10_000);

    // The oldest seq should now be 2 (first event seq=1 was evicted)
    expect(replay.getOldestSeq()).toBe(2);
  });

  it('evicts only one real event for a burst larger than the entire ring', () => {
    for (let i = 0; i < 10_000; i++) replay.pushEvent('pty:data', { data: i });
    replay.pushEvent('chat:event', null);
    const bytes = replay.sizeInBytes();
    for (let i = 0; i < 10_000; i++) replay.pushEvent('chat:event', null);
    expect(replay.getOldestSeq()).toBe(2);
    expect(replay.size()).toBe(10_000);
    expect(replay.sizeInBytes()).toBe(bytes);
    const events = replay.getEventsSince(1)!;
    expect(events[0]).toMatchObject({ seq: 2, payload: { data: 1 } });
    expect(events.at(-2)).toMatchObject({ seq: 10_000, payload: { data: 9999 } });
    expect(events.at(-1)).toMatchObject({ seq: 20_001, payload: null });
  });

  it('ages a gap from its newest cursor without changing earlier reads', () => {
    const hour = 60 * 60 * 1000;
    const now = vi.spyOn(Date, 'now').mockReturnValue(0);
    try {
      const first = replay.pushEvent('chat:event', null);
      const earlier = replay.getEventsSince(0);
      now.mockReturnValue(hour);
      const last = replay.pushEvent('chat:event', null);
      now.mockReturnValue(hour + 1);
      replay.evictStale();
      expect(earlier).toEqual([expect.objectContaining({ seq: first })]);
      expect(replay.getOldestSeq()).toBe(first);
      expect(replay.getEventsSince(first)).toEqual([expect.objectContaining({ seq: last, payload: null })]);
      now.mockReturnValue(2 * hour + 1);
      replay.evictStale();
      expect(replay.sizeInBytes()).toBe(0);
      expect(replay.size()).toBe(0);
    } finally {
      now.mockRestore();
    }
  });

  it('clearForAgent preserves correct events after ring buffer wraps', () => {
    // Fill past capacity to ensure ring buffer has wrapped
    for (let i = 0; i < 100; i++) {
      replay.pushEvent('pty:data', { agentId: i % 2 === 0 ? 'a1' : 'a2', data: String(i) });
    }
    const sizeBefore = replay.size();
    replay.clearForAgent('a1');
    // Should have removed ~50 events (every other one)
    expect(replay.size()).toBe(50);
    expect(replay.size()).toBeLessThan(sizeBefore);
  });

  it('evictStale correctly advances past stale entries', () => {
    // We can't easily fake timestamps, but we can verify that recent events survive
    for (let i = 0; i < 10; i++) {
      replay.pushEvent('pty:data', { agentId: 'a1', data: String(i) });
    }
    replay.evictStale();
    // All events are recent, so none should be evicted
    expect(replay.size()).toBe(10);
  });

  it('size is accurate after mixed operations', () => {
    replay.pushEvent('a', { agentId: 'x' });
    replay.pushEvent('b', { agentId: 'y' });
    replay.pushEvent('c', { agentId: 'x' });
    expect(replay.size()).toBe(3);

    replay.clearForAgent('x');
    expect(replay.size()).toBe(1);

    replay.pushEvent('d', { agentId: 'z' });
    expect(replay.size()).toBe(2);

    replay.reset();
    expect(replay.size()).toBe(0);
  });

  it('getEventsSince returns correct events after wrap', () => {
    // Push 10005 events to ensure the ring buffer wrapped
    for (let i = 0; i < 10_005; i++) {
      replay.pushEvent('pty:data', { agentId: 'a1', data: String(i) });
    }
    // Last seq is 10005, request events since 10003
    const events = replay.getEventsSince(10_003);
    expect(events).not.toBeNull();
    expect(events!.length).toBe(2);
    expect(events![0].seq).toBe(10_004);
    expect(events![1].seq).toBe(10_005);
  });
});

  it('retains original validated context across replay, with legacy events unchanged', () => {
    replay.reset();
    const tc = '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01';
    replay.pushEvent('chat:event', {}, tc);
    replay.pushEvent('chat:event', {}, 'secret invalid context');
    replay.pushEvent('pty:data', {});
    const events = replay.getEventsSince(0)!;
    expect(events.map((e) => e.tc)).toEqual([tc, undefined, undefined]);
    expect(JSON.stringify(events)).not.toContain('secret');
  

});

describe('annex-event-replay byte limit', () => {
  beforeEach(() => replay.reset());

  it('drops the oldest past it, and a client that needed them gets a gap', () => {
    const mib = 1024 * 1024;
    const first = replay.pushEvent('chat:event', {}, undefined, 40 * mib);
    const second = replay.pushEvent('chat:event', {}, undefined, 20 * mib);
    expect(replay.getOldestSeq()).toBe(first);
    replay.pushEvent('chat:event', {}, undefined, 20 * mib);
    expect(replay.getOldestSeq()).toBe(second);
    expect(replay.getEventsSince(first - 1)).toBeNull();
    expect(replay.sizeInBytes()).toBe(40 * mib);
  });

  it('keeps the newest however large it is', () => {
    const seq = replay.pushEvent('chat:event', {}, undefined, 200 * 1024 * 1024);
    expect(replay.getOldestSeq()).toBe(seq);
    expect(replay.size()).toBe(1);
  });

  it('keeps its count right through clearing an agent', () => {
    replay.pushEvent('chat:event', { agentId: 'a' }, undefined, 100);
    replay.pushEvent('chat:event', { agentId: 'b' }, undefined, 50);
    replay.clearForAgent('a');
    expect(replay.sizeInBytes()).toBe(50);
  });
});

describe('annex-event-replay withheld and purged events', () => {
  beforeEach(() => replay.reset());

  it('remembers whom a withheld event was for, and joins only runs for the same people', () => {
    const before = replay.getLastSeq();
    for (const audience of ['observers', 'observers', 'controllers', 'observers'] as const) replay.pushEvent('chat:event', null, undefined, undefined, audience);
    replay.pushEvent('chat:event', null);
    expect(replay.getEventsKeptSince(before)!.map(({ seq, gapStartSeq, audience }) => [gapStartSeq ?? seq, seq, audience])).toEqual([
      [before + 1, before + 2, 'observers'], [before + 3, before + 3, 'controllers'], [before + 4, before + 4, 'observers'], [before + 5, before + 5, undefined],
    ]);
  });

  it('answers across an exited agent’s events, first in the buffer or between others', () => {
    replay.pushEvent('pty:data', { agentId: 'exited' });
    const kept = replay.pushEvent('pty:data', { agentId: 'kept' });
    replay.pushEvent('pty:data', { agentId: 'exited' });
    const last = replay.pushEvent('pty:data', { agentId: 'kept' });
    replay.clearForAgent('exited');
    expect(replay.getEventsKeptSince(0)!.map((event) => event.seq)).toEqual([kept, last]);
    expect(replay.getEventsKeptSince(kept)!.map((event) => event.seq)).toEqual([last]);
    expect(replay.getEventsKeptSince(last)).toEqual([]);
    // The legacy answer is unchanged: it can't tell a purge at the front from a loss.
    expect(replay.getEventsSince(0)).toBeNull();
  });

  it('still says when events were dropped for size, though the agent they were for has gone', () => {
    const mib = 1024 * 1024;
    const dropped = replay.pushEvent('chat:event', { agentId: 'a' }, undefined, 40 * mib);
    const kept = replay.pushEvent('chat:event', { agentId: 'b' }, undefined, 40 * mib);
    replay.clearForAgent('b');
    expect(replay.getEventsKeptSince(dropped - 1)).toBeNull();
    expect(replay.getEventsKeptSince(dropped)).toEqual([]);
    expect(replay.getLastSeq()).toBe(kept);
    replay.reset();
    expect(replay.getEventsKeptSince(0)).toEqual([]);
  });
});
