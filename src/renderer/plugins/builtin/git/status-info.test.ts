import { describe, expect, it } from 'vitest';
import { statusInfo, TAB_STATUS_COLORS } from './status-info';

describe('statusInfo colors', () => {
  it.each([
    ['A', 'text-ctp-success', 'text-ctp-green'],
    ['D', 'text-ctp-error', 'text-ctp-red'],
    ['M', 'text-ctp-warning', 'text-ctp-yellow'],
    ['??', 'text-ctp-accent', 'text-ctp-accent'],
  ])('keeps the card and tab colors for %s', (code, card, tab) => {
    expect(statusInfo(code).color).toBe(card);
    expect(statusInfo(code, TAB_STATUS_COLORS).color).toBe(tab);
  });
});
