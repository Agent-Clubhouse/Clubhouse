import { describe, expect, it } from 'vitest';
import { AgentResumeError, AgentTransitionError } from './agent-transition';
import { runtimeSwitchErrorDetails } from './agent-runtime-switch-errors';

describe('runtime-switch outcome messages', () => {
  it('reports a busy transition as no change, without suggesting the agent stopped', () => {
    const details = runtimeSwitchErrorDetails(new AgentTransitionError());
    expect(details).toMatchObject({ code: 'agent_transition_busy', status: 409 });
    expect(details?.message).toContain('Nothing was changed by this request');
    expect(details?.message).not.toMatch(/stopped|restarted/);
  });

  it.each(['resume_unverified', 'resume_failed'] as const)('reports %s as stopped without a restart', (code) => {
    const details = runtimeSwitchErrorDetails(new AgentResumeError(code));
    expect(details).toMatchObject({ code, status: 409 });
    expect(details?.message).toContain('previous runtime stopped');
    expect(details?.message).toContain('Nothing was restarted');
    expect(details?.message).not.toContain(code);
    expect(details?.message).toContain(code === 'resume_unverified' ? 'could not be verified' : 'could not be resumed');
  });

  it('leaves unrelated and lookalike errors to the existing handler rather than inventing an outcome', () => {
    expect(runtimeSwitchErrorDetails(new Error('provider failed'))).toBeNull();
    expect(runtimeSwitchErrorDetails({ code: 'resume_failed' })).toBeNull();
    expect(runtimeSwitchErrorDetails(undefined)).toBeNull();
  });
});
