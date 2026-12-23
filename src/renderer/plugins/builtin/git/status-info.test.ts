import { describe, expect, it } from 'vitest';
import { statusInfo } from './status-info';

describe('statusInfo colors', () => {
  it.each([
    ['A', 'text-ctp-success'],
    ['D', 'text-ctp-error'],
    ['M', 'text-ctp-warning'],
    ['??', 'text-ctp-accent'],
  ])('colors %s', (code, color) => {
    expect(statusInfo(code).color).toBe(color);
  });
});
