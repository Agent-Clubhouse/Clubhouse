import { describe, expect, it, vi } from 'vitest';
import { deferred, deferredVoid } from '../../../test/deferred';
import {
  AgentResumeError, AgentTransitionError, agentTransitionBusy, agentTransitionGeneration,
  asAgentActivity, assertProviderSelection, noteProviderSelection, withAgentActivity, withAgentTransition,
} from './agent-transition';

describe('agent lifecycle errors', () => {
  it('gives a stable busy code and retry advice', () => {
    expect(new AgentTransitionError()).toMatchObject({
      code: 'agent_transition_busy',
      message: 'The agent is changing state. Refresh before trying again.',
    });
  });

  it.each(['resume_failed', 'resume_unverified'] as const)('preserves the resume failure %s', (code) => {
    expect(new AgentResumeError(code)).toMatchObject({ code, message: code });
  });
});

describe('agent transitions', () => {
  it('counts overlapping activities at entry and blocks transitions until the last one settles', async () => {
    const id = 'overlap';
    expect(agentTransitionGeneration(id)).toBe(0);
    const first = deferred<string>();
    const pending = withAgentActivity(id, () => first.promise);
    expect(agentTransitionGeneration(id)).toBe(1);
    expect(agentTransitionBusy(id)).toBe(true);

    const failure = new Error('write failed');
    await expect(withAgentActivity(id, async () => { throw failure; })).rejects.toBe(failure);
    expect(agentTransitionGeneration(id)).toBe(2);
    expect(agentTransitionBusy(id)).toBe(true);
    const change = vi.fn();
    await expect(withAgentTransition(id, change)).rejects.toBeInstanceOf(AgentTransitionError);
    expect(change).not.toHaveBeenCalled();

    first.resolve('started');
    await expect(pending).resolves.toBe('started');
    expect(agentTransitionBusy(id)).toBe(false);
    expect(agentTransitionGeneration(id)).toBe(2);
    await expect(withAgentTransition(id, async () => 'switched')).resolves.toBe('switched');
    expect(agentTransitionGeneration(id)).toBe(2);
  });

  it('refuses outside callers immediately while a reservation is pending, then admits them', async () => {
    const id = 'switch';
    const gate = deferred<string>();
    const pending = withAgentTransition(id, () => gate.promise);
    expect(agentTransitionBusy(id)).toBe(true);
    const competitor = vi.fn();
    await expect(withAgentActivity(id, competitor)).rejects.toBeInstanceOf(AgentTransitionError);
    await expect(withAgentTransition(id, competitor)).rejects.toBeInstanceOf(AgentTransitionError);
    expect(competitor).not.toHaveBeenCalled();
    expect(agentTransitionGeneration(id)).toBe(0);

    gate.resolve('ready');
    await expect(pending).resolves.toBe('ready');
    expect(agentTransitionBusy(id)).toBe(false);
    await expect(withAgentActivity(id, async () => 'started')).resolves.toBe('started');
  });

  it('allows activity across awaits only for the owner of that specific agent', async () => {
    await withAgentTransition('outer', async () => {
      await withAgentTransition('inner', async () => {
        await expect(withAgentActivity('outer', async () => 'wrong owner')).rejects.toBeInstanceOf(AgentTransitionError);
        await expect(withAgentActivity('inner', async () => 'inner write')).resolves.toBe('inner write');
      });
      expect(agentTransitionBusy('inner')).toBe(false);
      expect(agentTransitionBusy('outer')).toBe(true);
      await expect(withAgentTransition('outer', async () => 'nested')).rejects.toBeInstanceOf(AgentTransitionError);
      await expect(withAgentActivity('outer', async () => 'outer write')).resolves.toBe('outer write');
      expect(agentTransitionGeneration('outer')).toBe(1);
      expect(agentTransitionBusy('outer')).toBe(true);
    });
    expect(agentTransitionBusy('outer')).toBe(false);
  });

  it('does not let a delayed callback from a past reservation enter a later one for the same agent', async () => {
    const gate = deferredVoid();
    let delayed: Promise<string>;
    await withAgentTransition('reused', async () => {
      // The continuation retains this reservation's async context after it ends.
      delayed = gate.promise.then(() => withAgentActivity('reused', async () => 'stale write'));
    });
    await withAgentTransition('reused', async () => {
      gate.resolve();
      await expect(delayed).rejects.toBeInstanceOf(AgentTransitionError);
      expect(agentTransitionGeneration('reused')).toBe(0);
    });
  });

  it('releases failed transitions and activities and propagates the original failure', async () => {
    const failure = new Error('cannot resume');
    const fail = async () => { throw failure; };
    await expect(withAgentTransition('retry', fail)).rejects.toBe(failure);
    expect(agentTransitionBusy('retry')).toBe(false);
    await expect(withAgentActivity('retry', fail)).rejects.toBe(failure);
    expect(agentTransitionBusy('retry')).toBe(false);
  });

  it('wraps a change under its agent id and preserves the project, trailing arguments and result', async () => {
    const result = { changed: true };
    const change = asAgentActivity(async (...args: [string, string, number, boolean]) => {
      expect(args).toEqual(['project', 'wrapped', 42, false]);
      expect(agentTransitionBusy('project')).toBe(false);
      expect(agentTransitionBusy('wrapped')).toBe(true);
      return result;
    });
    await expect(change('project', 'wrapped', 42, false)).resolves.toBe(result);
    expect(agentTransitionBusy('wrapped')).toBe(false);
    expect(agentTransitionGeneration('wrapped')).toBe(1);
  });
});

describe('provider selection', () => {
  it('refuses only stale selections after a switch', () => {
    const check = (provider?: string) => assertProviderSelection('provider', provider);
    expect(() => check('first')).not.toThrow();
    noteProviderSelection('provider', 'first');
    expect(() => check()).not.toThrow();
    expect(() => check('first')).not.toThrow();
    noteProviderSelection('provider', 'second');
    noteProviderSelection('other', 'first');
    expect(() => check('first')).toThrow(AgentTransitionError);
    expect(() => check('second')).not.toThrow();
  });
});
