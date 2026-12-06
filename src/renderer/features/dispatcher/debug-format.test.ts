import { describe, expect, it } from 'vitest';
import {
  formatExpiryCountdown,
  formatHelperStatus,
  formatModelBadge,
  formatScribeSpend,
  formatScribeStatus,
} from './debug-format';

describe('Dispatcher debug formatting helpers (#4757)', () => {
  it('formats provider, model and effort badge without empty segments', () => {
    expect(formatModelBadge('claude-code', 'sonnet', 'high', (id) => (id === 'claude-code' ? 'Claude Code' : id ?? '')))
      .toBe('Claude Code · sonnet · high');
    expect(formatModelBadge('codex-cli', 'gpt-5-mini', null)).toBe('codex-cli · gpt-5-mini');
    expect(formatModelBadge(null, null, null)).toBeNull();
  });

  it('formats scribe expiry countdowns cleanly', () => {
    const now = Date.parse('2026-12-05T12:00:00.000Z');
    expect(formatExpiryCountdown(null, now)).toBeNull();
    expect(formatExpiryCountdown('not-a-date', now)).toBeNull();
    expect(formatExpiryCountdown('2026-12-05T11:59:00.000Z', now)).toBe('Expired');
    expect(formatExpiryCountdown('2026-12-05T12:00:30.000Z', now)).toBe('<1m left');
    expect(formatExpiryCountdown('2026-12-05T12:25:00.000Z', now)).toBe('25m left');
    expect(formatExpiryCountdown('2026-12-05T14:00:00.000Z', now)).toBe('2h left');
    expect(formatExpiryCountdown('2026-12-05T14:15:00.000Z', now)).toBe('2h 15m left');
    expect(formatExpiryCountdown('2026-12-07T15:00:00.000Z', now)).toBe('2d 3h left');
  });

  it('formats helper and scribe statuses without em dashes or colons', () => {
    expect(formatHelperStatus('running')).toBe('Running');
    expect(formatHelperStatus('sleeping')).toBe('Sleeping');
    expect(formatHelperStatus('disposed')).toBe('Disposed');
    expect(formatScribeStatus('active', true)).toBe('Running pass');
    expect(formatScribeStatus('active', false)).toBe('Active');
    expect(formatScribeStatus('paused', false)).toBe('Paused');
    expect(formatScribeStatus('stopped', false)).toBe('Stopped');
    expect(formatScribeStatus('expired', false)).toBe('Expired');
  });

  it('keeps absent scribe token figures as unknown rather than 0', () => {
    expect(formatScribeSpend({
      inputTokens: null,
      cachedInputTokens: null,
      cacheWriteTokens: null,
      outputTokens: null,
      reasoningTokens: null,
      turns: 0,
    })).toBe('0 turns, tokens unknown');

    expect(formatScribeSpend({
      inputTokens: 1500,
      cachedInputTokens: 200,
      cacheWriteTokens: null,
      outputTokens: null,
      reasoningTokens: null,
      turns: 1,
    })).toBe('1 turn, 1,500 input, output unknown, 200 cached');
  });
});
