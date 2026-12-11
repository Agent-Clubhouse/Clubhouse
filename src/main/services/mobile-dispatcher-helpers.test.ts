import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./dispatcher/dispatcher-service', () => ({ getDispatcherRoleAgent: vi.fn() }));
vi.mock('./dispatcher/dispatcher-paths', () => ({ getDispatcherPath: vi.fn(() => '/base/dispatcher') }));
vi.mock('./helper-index', () => ({ listHelpersEverywhere: vi.fn() }));
vi.mock('./agent-registry', () => ({ agentRegistry: { get: vi.fn() } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));

import { getDispatcherRoleAgent } from './dispatcher/dispatcher-service';
import { listHelpersEverywhere } from './helper-index';
import { agentRegistry } from './agent-registry';
import { DISPATCHER_HELPER_LABEL, oldestPermissionEvent, runningDispatcherHelperIds } from './mobile-dispatcher-helpers';

const entry = (id: string, over: Record<string, unknown> = {}, controllerHelper = true) =>
  ({ projectPath: '/base/dispatcher', config: { id, name: `named-${id}`, ...over }, ...(controllerHelper && { controllerHelper }) });

describe('Dispatcher helper rows (#5685)', () => {
  beforeEach(() => {
    vi.mocked(getDispatcherRoleAgent).mockReturnValue({ agentId: 'controller', savedProvider: null });
    vi.mocked(agentRegistry.get).mockImplementation(((id: string) => (id.startsWith('live') ? { orchestrator: 'claude-code' } : undefined)) as never);
  });

  it('lists only running, undisposed helpers of the Dispatcher controller', async () => {
    vi.mocked(listHelpersEverywhere).mockResolvedValue([
      entry('live_a'),
      entry('live_flagged_on_config', { controllerHelper: true }, false),
      entry('stopped_b'),
      entry('live_disposed', { disposedAt: '2026-12-11T00:00:00.000Z' }),
      entry('live_project_helper', {}, false),
    ] as never);
    expect(await runningDispatcherHelperIds()).toEqual(['live_a', 'live_flagged_on_config']);
    expect(listHelpersEverywhere).toHaveBeenCalledWith('/base/dispatcher', 'controller');
  });

  it('lists none when the helper index cannot be read', async () => {
    vi.mocked(listHelpersEverywhere).mockRejectedValue(Object.assign(new Error('unreadable'), { code: 'EACCES' }));
    expect(await runningDispatcherHelperIds()).toEqual([]);
  });

  it('lists nothing without a Dispatcher controller', async () => {
    vi.mocked(getDispatcherRoleAgent).mockReturnValue(null);
    vi.mocked(listHelpersEverywhere).mockClear();
    expect(await runningDispatcherHelperIds()).toEqual([]);
    expect(listHelpersEverywhere).not.toHaveBeenCalled();
  });

  it('uses the fixed label and builds the event from the oldest request only', () => {
    expect(DISPATCHER_HELPER_LABEL).toBe('Dispatcher helper');
    const base = { toolName: 'Bash', timeoutMs: 1 };
    const event = oldestPermissionEvent('h', 's1', [
      { ...base, requestId: 'newer', agentId: 'h', createdAt: 20, toolInput: { command: 'b' } },
      { ...base, requestId: 'other-agent', agentId: 'x', createdAt: 1 },
      { ...base, requestId: 'oldest', agentId: 'h', createdAt: 10, toolInput: { command: 'a' }, message: 'Run the tests', reason: { summary: 'Matches a rule' } },
    ]);
    expect(event).toMatchObject({ type: 'permission_request', agentId: 'h', sessionId: 's1', ts: 10,
      data: { requestId: 'oldest', title: 'Run the tests', toolName: 'Bash', rawInput: { command: 'a' }, reason: { summary: 'Matches a rule' } } });
    expect(oldestPermissionEvent('h', null, [])).toBeUndefined();
  });
});
