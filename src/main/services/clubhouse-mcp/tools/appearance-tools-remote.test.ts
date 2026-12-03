import { beforeEach, describe, expect, it, vi } from 'vitest';

// Another computer's controller renames a project here. The receiving Dispatcher runs the same
// update_project handler as a local call (#4011), through the real registry, so the project argument
// is resolved by this computer's own appearance rules. The gate is covered in mcp-call-gate.test.ts.
vi.mock('../mcp-call-gate', async (original) => ({ ...await original<typeof import('../mcp-call-gate')>(), mcpCallAccess: () => 'open' }));

const mocks = vi.hoisted(() => ({
  updateProjectAppearance: vi.fn(async () => ({ id: 'p2', displayName: 'Shiny' })),
}));

vi.mock('../../log-service', () => ({ appLog: vi.fn() }));
vi.mock('../../appearance-service', async () => {
  class AppearanceError extends Error {
    constructor(readonly code: string, message: string) { super(message); }
  }
  return { AppearanceError, updateProjectAppearance: mocks.updateProjectAppearance, updateAgentAppearance: vi.fn(), renameAgent: vi.fn() };
});
vi.mock('../dispatcher-gate', async (importOriginal) => ({
  ...await importOriginal<typeof import('../dispatcher-gate')>(),
  isDispatcherAgent: (id: string) => id === 'receiving-dispatcher',
}));
// The authenticated network publication is a fixture too; the production guard remains enforced.
vi.mock('../../annex-agent-calls', async (original) => ({ ...await original<typeof import('../../annex-agent-calls')>(),
  isNetworkComputer: () => true, captureControllerPublication: () => ({ current: () => true }),
}));
vi.mock('../../dispatcher-federation', async (original) => ({ ...await original<typeof import('../../dispatcher-federation')>(), remoteFederationController: () => ({ agentId: 'sender-controller' }) }));
vi.mock('../../dispatcher-federation-policy', async (original) => ({ ...await original<typeof import('../../dispatcher-federation-policy')>(), federationDirection: () => ({}), federationMessageDirection: () => undefined }));
vi.mock('../../dispatcher/dispatcher-service', async (original) => ({ ...await original<typeof import('../../dispatcher/dispatcher-service')>(), getDispatcherAgentId: () => 'receiving-dispatcher', isDispatcherEnabled: () => true }));

import { agentRegistry } from '../../agent-registry';
import { callTool, _resetForTesting } from '../tool-registry';
import { federationReceiver } from '../../dispatcher-federation-receiver';
import { registerAppearanceTools } from './appearance-tools';

const origin = { machineId: 'peer', machineName: 'Peer', agentId: 'sender-controller', agentName: 'Sender' };

beforeEach(() => {
  vi.clearAllMocks();
  for (const id of [...agentRegistry.getAllRegistrations().keys()]) agentRegistry.untrack(id);
  _resetForTesting();
  registerAppearanceTools();
  agentRegistry.register('receiving-dispatcher', { projectPath: '/dispatcher', orchestrator: 'claude-code', runtime: 'chat' });
});

describe('update_project for a controller on another computer (#4011)', () => {
  it('renames the project a local Dispatcher call would, with the same scope and arguments', async () => {
    await callTool('receiving-dispatcher', 'update_project', { project: 'two', display_name: 'Shiny' });
    const local = mocks.updateProjectAppearance.mock.calls[0];
    mocks.updateProjectAppearance.mockClear();

    const result = await federationReceiver.receive({
      origin, targetId: 'receiving-dispatcher', deliveryId: 'call', cause: { rootId: 'root', depth: 0 }, tool: 'update_project',
      args: { project: 'two', display_name: 'Shiny', machine: 'third', idempotency_key: 'k' },
    });

    expect(result.isError).toBeUndefined();
    expect(mocks.updateProjectAppearance).toHaveBeenCalledTimes(1);
    expect(mocks.updateProjectAppearance.mock.calls[0]).toEqual(local);
    expect(local[0]).toMatchObject({ scope: 'all', agentId: 'receiving-dispatcher' });
    expect(local[1]).toBe('two');
    expect(local[2]).toMatchObject({ displayName: 'Shiny' });
  });
});
