/**
 * A paired call's notices are handed out in batches the backend carries whole,
 * and none counts as told before it was sent.
 */
import { describe, expect, it } from 'vitest';
import { VOICE_ANSWER_MAX_CHARS } from './backend';
import type { PersonAsk } from './dispatcher-port';
import { TapNotices } from './tap-notices';

const asks: PersonAsk[] = Array.from({ length: 20 }, (_, i) => ({
  key: `k${i}`, line: `Request ${i} ${'x'.repeat(250)}.`, agentId: 'a', requestId: `r${i}`, cardKind: 'grant',
}));
const notices = () => new TapNotices({ listAsks: () => asks, onAsksChanged: () => () => undefined });

describe('tap notices', () => {
  it('sends every request in batches that fit, and stays pending until all are sent', () => {
    const tap = notices();
    const sent: string[] = [];
    while (tap.pendingCount() > 0) {
      const batch = tap.takeLine();
      expect(batch).not.toBeNull();
      expect(batch!.length).toBeLessThanOrEqual(VOICE_ANSWER_MAX_CHARS);
      sent.push(batch!);
      tap.sent(batch!);
      expect(sent.length).toBeLessThanOrEqual(asks.length);
    }
    expect(sent.length).toBeGreaterThan(1);
    for (const ask of asks) expect(sent.filter((text) => text.includes(ask.line))).toHaveLength(1);
  });

  it('keeps a batch that was not sent', () => {
    const tap = notices();
    const first = tap.takeLine();
    expect(tap.pendingCount()).toBe(20);
    tap.deferLine(first!);
    expect(tap.takeLine()).toBe(first);
  });

  it('counts only the lines that arrived whole', () => {
    const tap = notices();
    tap.sent(asks.map((ask) => ask.line).join(' '));
    const whole = asks.filter((_, i) => asks.slice(0, i + 1).map((a) => a.line).join(' ').length <= VOICE_ANSWER_MAX_CHARS).length;
    expect(tap.pendingCount()).toBe(20 - whole);
  });

  it('counts one request for each time a shared wording was sent', () => {
    const alike = asks.slice(0, 3).map((ask) => ({ ...ask, line: 'An agent is waiting.' }));
    const tap = new TapNotices({ listAsks: () => alike, onAsksChanged: () => () => undefined });
    tap.sent('An agent is waiting.');
    expect(tap.pendingCount()).toBe(2);
    expect(tap.takeLine()).toBe('An agent is waiting. An agent is waiting.');
  });

  it('hands out only what fits the room left, without repeating what already goes with it', () => {
    const tap = notices();
    expect(tap.takeLine(100)).toBeNull();
    expect(tap.needsYouLine('fallback', 100)).toBe('fallback');
    expect(tap.takeLine(300, asks[0].line)).toBe(asks[1].line);
  });
});
