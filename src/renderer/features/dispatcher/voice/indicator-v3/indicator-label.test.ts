import { describe, expect, it } from 'vitest';
import { indicatorLabel } from './indicator-label';

describe('indicatorLabel', () => {
  it('names state, mute and attention without relying on colour', () => {
    expect(indicatorLabel('listen', false)).toBe('Voice call: listening');
    expect(indicatorLabel('listen', true)).toBe('Voice call: microphone muted');
    expect(indicatorLabel('speak', true)).toBe('Voice call: speaking, microphone muted');
    expect(indicatorLabel('think', false, true)).toBe('Voice call: thinking. Something needs you in Clubhouse.');
  });
});
