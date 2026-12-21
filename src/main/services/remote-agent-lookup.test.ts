import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentConfigTarget } from './agent-config-reader';
import { AgentConfigTargetNotFoundError } from './agent-config-target-error';
import { isSelectedRemoteAgentTarget, resolveRemoteAgentLookupContext } from './remote-agent-lookup';

const lookup = vi.hoisted(() => vi.fn());
vi.mock('./agent-config-reader', () => ({ resolveAgentConfigTarget: lookup }));
beforeEach(() => { lookup.mockReset(); });
const target = (id: string, disposedAt?: string): AgentConfigTarget => ({
  agent: { id, name: 'Selected', color: 'blue', ...(disposedAt && { disposedAt }) },
  project: { id: 'p', name: 'Project', path: '/host/project' },
} as AgentConfigTarget);

describe('remote selected-agent lookup context', () => {
  it.each(['agent', 'dispatcher', 'dispatcher-chat'])('keeps strict inventory assembly at the existing store boundary for %s', async id => {
    const context = target(id);
    const pending = Promise.resolve(context);
    lookup.mockReturnValue(pending);
    expect(resolveRemoteAgentLookupContext(id)).toBe(pending);
    expect(await pending).toBe(context);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledWith(id, undefined, { strict: true });
  });
  it.each([
    { kind: 'not-found', create: () => new AgentConfigTargetNotFoundError() },
    { kind: 'unreadable', create: () => new Error('unreadable inventory') },
  ])('preserves typed rejection identity for $kind', async ({ create }) => {
    const error = create();
    lookup.mockImplementation(async () => { throw error; });
    let caught: unknown;
    try {
      await resolveRemoteAgentLookupContext('agent');
    } catch (err) { /* telemetry-exempt: capture the expected test rejection for identity assertions. */
      caught = err;
    }
    expect(caught).toBe(error);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(lookup).toHaveBeenCalledWith('agent', undefined, { strict: true });
  });
  it('requires the exact selected id and excludes disposed agents without modifying the snapshot', () => {
    const context = target('agent');
    expect(isSelectedRemoteAgentTarget(context, 'agent')).toBe(true);
    expect(isSelectedRemoteAgentTarget(context, 'Selected')).toBe(false);
    expect(isSelectedRemoteAgentTarget(target('agent', '2026-01-01'), 'agent')).toBe(false);
    expect(context).toEqual(target('agent'));
  });
});
