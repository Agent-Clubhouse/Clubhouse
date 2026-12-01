import { describe, expect, it } from 'vitest';
import { isStartupStatus } from './startup-status';
const pending = { version: 1, generation: '12345678-1234-1234-1234-123456789012', phase: 'awaiting-safe-mode-choice', decisionRequired: true, safeMode: null };
describe('bounded informational startup contract', () => {
  it('accepts pending human choice and known completed state', () => {
    expect(isStartupStatus(pending)).toBe(true);
    expect(isStartupStatus({ ...pending, phase: 'ready', decisionRequired: false, safeMode: true })).toBe(true);
  });
  it.each([{ version: 2 }, { generation: '-'.repeat(36) }, { phase: 'unknown' }, { decisionRequired: false }, { safeMode: false }, { credentials: 'not-allowed' }, { phase: 'ready', decisionRequired: false }])('refuses unknown or contradictory startup metadata %j', change => {
    expect(isStartupStatus({ ...pending, ...change })).toBe(false);
  });
});
