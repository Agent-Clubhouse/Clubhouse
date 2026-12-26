import { describe, expect, it } from 'vitest';
import { describeSleep, formatDuration, formatShortDuration } from './agent-session-display';

describe('formatDuration', () => {
  it.each<[number, string]>([
    [-5_000, '0s'],
    [0, '0s'],
    [499, '0s'],
    [500, '1s'],
    [59_499, '59s'],
    [59_500, '1m 0s'],
    [252_000, '4m 12s'],
    [3_599_499, '59m 59s'],
    [3_599_500, '1h 0m'],
    [3_900_000, '1h 5m'],
    [7_199_499, '1h 59m'],
    [7_200_000, '2h 0m'],
  ])('formats %i ms as %s', (ms, expected) => {
    expect(formatDuration(ms)).toBe(expected);
  });
});

describe('formatShortDuration', () => {
  it.each<[number, string]>([
    [-5_000, '0s'],
    [0, '0s'],
    [29_999, '30s'],
    [30_000, '1m'],
    [89_999, '1m'],
    [90_000, '2m'],
    [59 * 60_000, '59m'],
    [59 * 60_000 + 29_999, '59m'],
    [59 * 60_000 + 30_000, '1h 0m'],
    [60 * 60_000, '1h 0m'],
    [119 * 60_000, '1h 59m'],
    [125 * 60_000, '2h 5m'],
  ])('shortens %i ms to %s', (ms, expected) => {
    expect(formatShortDuration(ms)).toBe(expected);
  });
});

describe('describeSleep', () => {
  const at = '2026-01-01T00:00:00Z';

  it.each<[number | undefined, string]>([
    [undefined, 'slept after idle'],
    [0, 'slept after 0 min idle'],
    [30, 'slept after 30 min idle'],
    [60, 'slept after 1 h idle'],
    [90, 'slept after 90 min idle'],
    [120, 'slept after 2 h idle'],
  ])('describes idle sleep with %s minutes', (idleMinutes, expected) => {
    expect(describeSleep({ reason: 'idle', at, idleMinutes })).toBe(expected);
  });

  it('distinguishes the user stopping the session from a clean exit', () => {
    expect(describeSleep({ reason: 'user', at })).toBe('stopped by you');
    expect(describeSleep({ reason: 'exited', at, exitCode: 0 })).toBe('CLI exited');
  });

  it('names the agent that put the session to sleep when known', () => {
    expect(describeSleep({ reason: 'agent', at, by: 'Clubhouse-PM' })).toBe('put to sleep by Clubhouse-PM');
    expect(describeSleep({ reason: 'agent', at })).toBe('put to sleep by another agent');
    expect(describeSleep({ reason: 'agent', at, by: '' })).toBe('put to sleep by another agent');
  });

  it.each<[number | undefined, string]>([
    [undefined, ''],
    [0, ' (code 0)'],
    [17, ' (code 17)'],
  ])('explains startup failures with exit code %s', (exitCode, code) => {
    expect(describeSleep({ reason: 'crashed', at, exitCode, startFailure: 'trust_prompt' }))
      .toBe(`CLI didn't start${code}: it stopped at its folder trust question, which you answer in the CLI`);
    expect(describeSleep({ reason: 'crashed', at, exitCode, startFailure: 'exited_before_ready' }))
      .toBe(`CLI didn't start${code}: it exited before it was ready`);
  });

  it('reports a crash without a startup failure and preserves a zero exit code', () => {
    expect(describeSleep({ reason: 'crashed', at })).toBe('CLI exited with an error');
    expect(describeSleep({ reason: 'crashed', at, exitCode: 0 })).toBe('CLI exited (code 0)');
    expect(describeSleep({ reason: 'crashed', at, exitCode: 17 })).toBe('CLI exited (code 17)');
  });
});
