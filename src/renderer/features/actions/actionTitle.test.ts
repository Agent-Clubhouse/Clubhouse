import { describe, expect, it } from 'vitest';
import { actionTitle } from './useActions';

const names = {} as Parameters<typeof actionTitle>[1];

describe('actionTitle', () => {
  it('keeps a name with no request ID', () => {
    expect(actionTitle({ name: 'Nightly summary' }, names)).toBe('Nightly summary');
  });

  it('drops a raw request ID from a name that says more', () => {
    expect(actionTitle({ name: 'Wake reviewer (req_abc123)' }, names)).toBe('Wake reviewer');
  });

  it('falls back to plain words when the name is only a request ID', () => {
    expect(actionTitle({ name: 'req_abc123' }, names)).toBe('Request follow-up');
    expect(actionTitle({ name: 'Request req_abc123' }, names)).toBe('Request follow-up');
  });
});
