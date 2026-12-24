import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../log-service', () => ({ appLog: vi.fn() }));

import { appLog } from '../log-service';
import { guardedAnswer } from './guarded-answer';
import { errorResult, textResult } from './tool-result';

class Refused extends Error {}

describe('guardedAnswer', () => {
  beforeEach(() => vi.mocked(appLog).mockClear());

  it('answers what the work answers', async () => {
    expect(await guardedAnswer('a_tool', 'agent-1', () => textResult('Done'))).toStrictEqual(textResult('Done'));
    expect(appLog).not.toHaveBeenCalled();
  });

  it('tells the agent a refusal as it is, without logging it', async () => {
    const answer = await guardedAnswer('a_tool', 'agent-1', async () => { throw new Refused('Not that one.'); }, { refusals: [Refused], prefix: 'It failed: ' });
    expect(answer).toStrictEqual(errorResult('Not that one.'));
    expect(appLog).not.toHaveBeenCalled();
  });

  it('logs any other error and tells the agent what it says after the prefix', async () => {
    const failing = () => { throw new Error('Disk full.'); };
    expect(await guardedAnswer('a_tool', 'agent-1', failing, { refusals: [Refused], prefix: 'It failed: ' })).toStrictEqual(errorResult('It failed: Disk full.'));
    expect(await guardedAnswer('a_tool', 'agent-1', failing)).toStrictEqual(errorResult('Disk full.'));
    expect(vi.mocked(appLog).mock.calls).toEqual(Array(2).fill(['core:mcp', 'warn', 'a_tool failed', { meta: { agentId: 'agent-1', error: 'Disk full.' } }]));
  });
});
