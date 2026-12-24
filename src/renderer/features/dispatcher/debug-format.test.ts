import { describe, expect, it } from 'vitest';
import { formatHelperStatus, formatModelBadge } from './debug-format';

describe('Dispatcher debug formatting helpers (#4757)', () => {
  it('formats provider, model and effort badge without empty segments', () => {
    expect(formatModelBadge('claude-code', 'sonnet', 'high', (id) => (id === 'claude-code' ? 'Claude Code' : id ?? '')))
      .toBe('Claude Code · sonnet · high');
    expect(formatModelBadge('codex-cli', 'gpt-5-mini', null)).toBe('codex-cli · gpt-5-mini');
    expect(formatModelBadge(null, null, null)).toBeNull();
  });

  it('formats helper statuses without em dashes or colons', () => {
    expect(formatHelperStatus('running')).toBe('Running');
    expect(formatHelperStatus('sleeping')).toBe('Sleeping');
    expect(formatHelperStatus('disposed')).toBe('Disposed');
  });
});
