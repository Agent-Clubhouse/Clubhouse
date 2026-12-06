import { describe, expect, it } from 'vitest';
import {
  formatEvidenceSummary,
  formatScribeBytes,
  formatScribeDurationMinutes,
  formatScribeExpiry,
  formatScribeSpend,
  formatScribeTokenCount,
} from './scribe-ui';

describe('scribe-ui formatters', () => {
  it('formats absent spend metrics as unknown, never 0, while keeping reported 0 as 0', () => {
    expect(formatScribeTokenCount(null)).toBe('unknown');
    expect(formatScribeTokenCount(undefined)).toBe('unknown');
    expect(formatScribeTokenCount(Number.NaN)).toBe('unknown');
    expect(formatScribeTokenCount(0)).toBe('0');
    expect(formatScribeTokenCount(420)).toBe('420');
    expect(formatScribeTokenCount(12_500)).toBe('12.5k');
    expect(formatScribeTokenCount(1_500_000)).toBe('1.5M');

    const absent = formatScribeSpend({
      inputTokens: null,
      cachedInputTokens: null,
      cacheWriteTokens: null,
      outputTokens: null,
      reasoningTokens: null,
      turns: 2,
    });
    expect(absent.input).toBe('unknown');
    expect(absent.output).toBe('unknown');
    expect(absent.cachedInput).toBe('unknown');
    expect(absent.reasoning).toBe('unknown');
    expect(absent.turns).toBe('2 turns');
    expect(absent.summary).toBe('2 turns · tokens unknown');

    const partial = formatScribeSpend({
      inputTokens: 0,
      cachedInputTokens: null,
      cacheWriteTokens: null,
      outputTokens: 350,
      reasoningTokens: null,
      turns: 1,
    });
    expect(partial.input).toBe('0');
    expect(partial.output).toBe('350');
    expect(partial.cachedInput).toBe('unknown');
    expect(partial.turns).toBe('1 turn');
    expect(partial.summary).toBe('1 turn · 0 in, 350 out');

    const missingTurns = formatScribeSpend({
      inputTokens: null,
      cachedInputTokens: null,
      cacheWriteTokens: null,
      outputTokens: null,
      reasoningTokens: null,
      turns: undefined,
    });
    expect(missingTurns.turns).toBe('unknown');
    expect(missingTurns.summary).toBe('unknown · tokens unknown');

    const zeroTurns = formatScribeSpend({
      inputTokens: null,
      cachedInputTokens: null,
      cacheWriteTokens: null,
      outputTokens: null,
      reasoningTokens: null,
      turns: 0,
    });
    expect(zeroTurns.turns).toBe('0 turns');
  });

  it('formats bytes, durations, expiry, and evidence summaries cleanly', () => {
    expect(formatScribeBytes(512)).toBe('512 B');
    expect(formatScribeBytes(2048)).toBe('2.0 KB');
    expect(formatScribeBytes(50 * 1024 * 1024)).toBe('50.0 MB');

    expect(formatScribeDurationMinutes(30)).toBe('30m');
    expect(formatScribeDurationMinutes(150)).toBe('2h 30m');
    expect(formatScribeDurationMinutes(24 * 60)).toBe('1d');

    const now = Date.UTC(2026, 11, 5, 12, 0, 0);
    const twoHoursLater = new Date(now + 2 * 60 * 60_000).toISOString();
    expect(formatScribeExpiry(twoHoursLater, now, 'idle').countdown).toBe('2h left');
    expect(formatScribeExpiry(twoHoursLater, now, 'stopped').countdown).toBe('Stopped');
    expect(formatScribeExpiry(new Date(now - 60_000).toISOString(), now, 'idle').countdown).toBe('Expired');

    expect(formatEvidenceSummary([])).toBe('No linked evidence');
    expect(
      formatEvidenceSummary([
        { agentId: 'lead', machineId: 'studio', model: 'codex-mini', excerpt: 'Stalled waiting for answer' },
      ]),
    ).toBe('1 evidence ref · lead · on studio · codex-mini · Stalled waiting for answer');
  });
});
