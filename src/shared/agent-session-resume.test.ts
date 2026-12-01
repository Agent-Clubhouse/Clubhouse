import { describe, expect, it } from 'vitest';
import { isAgentSessionResumeResult } from './agent-session-resume';
describe('selected-session result admission', () => {
  const resumed = { version: 1, agentId: 'a', sessionId: 'selected', resumed: true, started: true };
  it('accepts only the selected resume or explicit blocked fresh result', () => {
    expect(isAgentSessionResumeResult(resumed, 'a', 'selected')).toBe(true);
    expect(isAgentSessionResumeResult({ ...resumed, resumed: false, sessionId: null }, 'a', 'selected')).toBe(true);
  });
  it.each([null, {}, { ...resumed, agentId: 'other' }, { ...resumed, sessionId: 'different' }, { ...resumed, started: false }, { ...resumed, version: 2 }, { ...resumed, resumed: false }])('rejects an unconfirmed or mismatched host result %j', (result) => {
    expect(isAgentSessionResumeResult(result, 'a', 'selected')).toBe(false);
  });
});
