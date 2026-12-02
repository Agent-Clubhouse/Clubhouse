/** The receiving Dispatcher's controller reads (#4011): its own tool, its own grants, only for the federated caller. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  enabled: true, dispatcherId: 'dispatcher' as string | null, controller: 'controller' as string | undefined,
  direction: true, revision: 1, grants: [{ action: 'agent.read' }] as unknown[], callTool: vi.fn(),
}));
const PEER = Array(16).fill('bb').join(':');
vi.mock('electron', () => ({ app: { isPackaged: false, getPath: () => '/tmp' }, BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('./log-service', () => ({ appLog: vi.fn() }));
vi.mock('./dispatcher/dispatcher-service', () => ({ getDispatcherAgentId: () => state.dispatcherId, isDispatcherEnabled: () => state.enabled }));
vi.mock('./dispatcher-federation', () => ({ remoteFederationController: (machine: string) => machine === PEER && state.controller ? { agentId: state.controller } : undefined }));
vi.mock('./dispatcher-federation-policy', async (original) => ({
  ...await original<typeof import('./dispatcher-federation-policy')>(),
  federationDirection: (from: { agentId: string; machineId?: string }, to: { agentId: string }) =>
    state.direction && from.machineId === PEER && from.agentId === state.controller && to.agentId === state.dispatcherId ? { from, to } : undefined,
}));
vi.mock('./clubhouse-mcp/grant-check', () => ({ callerGrants: () => state.grants }));
vi.mock('./agent-grants-store', () => ({ getAgentGrantRevision: () => state.revision }));
vi.mock('./clubhouse-mcp/tool-registry', () => ({ callTool: state.callTool, runAgentToolForRemoteCaller: vi.fn() }));
vi.mock('./annex-agent-calls', () => ({
  isNetworkComputer: () => true,
  validDispatcherReadArgs: (tool: string, args: Record<string, unknown>) => ['list_helpers', 'list_handoffs', 'list_pending_approvals'].includes(tool)
    && !!args && !Array.isArray(args) && !('machine' in args) && JSON.stringify(args).length <= 4096,
}));
vi.mock('./agent-runtime', () => ({ getAgentRuntime: () => undefined }));
vi.mock('./dispatcher-federation-context', () => ({ federationTurnOpen: () => false, withFederationInput: vi.fn() }));
vi.mock('./dispatcher-federation-runtime', () => ({ countFederatedDuplicate: vi.fn(), federatedRequests: () => undefined, receiveFederatedNewsCause: vi.fn(), receiveFederatedRequest: vi.fn() }));
vi.mock('./dispatcher-follower-news', () => ({ isForwardedNewsCall: () => false, receiveFollowerNews: vi.fn() }));

import { readForController } from './dispatcher-federation-receiver';

const request = (over: Record<string, unknown> = {}) => ({ machine: PEER, callerId: 'controller', targetId: 'dispatcher', tool: 'list_helpers', args: {}, ...over });
const ok = { content: [{ type: 'text' as const, text: '{"helpers":[]}' }] };

describe('readForController', () => {
  beforeEach(() => {
    Object.assign(state, { enabled: true, dispatcherId: 'dispatcher', controller: 'controller', direction: true, revision: 1, grants: [{ action: 'agent.read' }] });
    state.callTool.mockReset(); state.callTool.mockResolvedValue(ok);
  });
  afterEach(() => vi.clearAllMocks());

  it('runs the same tool as this computer\'s own Dispatcher, without the machine argument', async () => {
    const read = await readForController(request({ tool: 'list_handoffs', args: { direction: 'sent' } }), () => {});
    expect(state.callTool).toHaveBeenCalledWith('dispatcher', 'list_handoffs', { direction: 'sent' });
    expect(read).toMatchObject({ result: ok }); if ('result' in read) read.assertCurrent();
  });

  it('returns an Ask first refusal from this Dispatcher\'s own registry as the result', async () => {
    const ask = { content: [{ type: 'text' as const, text: '{"code":"ask_first"}' }], isError: true };
    state.callTool.mockResolvedValueOnce(ask);
    expect(await readForController(request({ tool: 'list_pending_approvals' }), () => {})).toMatchObject({ result: ask });
  });

  it('refuses while this computer\'s Dispatcher is off', async () => {
    state.enabled = false;
    expect(await readForController(request(), () => {})).toMatchObject({ status: 403, error: 'dispatcher_off' });
    expect(state.callTool).not.toHaveBeenCalled();
  });

  it('refuses without an authorized controller direction', async () => {
    state.direction = false;
    expect(await readForController(request(), () => {})).toMatchObject({ status: 403, error: 'not_connected' });
    expect(state.callTool).not.toHaveBeenCalled();
  });

  it('refuses a caller that is not the sending computer\'s Dispatcher', async () => {
    expect(await readForController(request({ callerId: 'ordinary-agent' }), () => {})).toMatchObject({ status: 403, error: 'not_dispatcher' });
    state.controller = undefined;
    expect(await readForController(request(), () => {})).toMatchObject({ status: 403, error: 'not_dispatcher' });
    expect(state.callTool).not.toHaveBeenCalled();
  });

  it('refuses another target and a tool outside the read set', async () => {
    expect(await readForController(request({ targetId: 'someone-else' }), () => {})).toMatchObject({ status: 404, error: 'wrong_target' });
    expect(await readForController(request({ tool: 'start_helper' }), () => {})).toMatchObject({ status: 403, error: 'tool_not_allowed' });
    expect(await readForController(request({ args: { machine: 'elsewhere' } }), () => {})).toMatchObject({ status: 400, error: 'invalid_read' });
    expect(state.callTool).not.toHaveBeenCalled();
  });

  it.each([
    ['its grants change', () => { state.grants = []; }],
    ['its grant revision changes', () => { state.revision = 2; }],
    ['the Dispatcher turns off', () => { state.enabled = false; }],
    ['the controller changes', () => { state.controller = 'replacement'; }],
  ])('withholds the result when %s during the read', async (_name, change) => {
    state.callTool.mockImplementationOnce(async () => { change(); return ok; });
    await expect(readForController(request(), () => {})).rejects.toThrow('dispatcher_read_retired');
  });

  it('fails the final publication check after a later grant change', async () => {
    const read = await readForController(request(), () => {});
    state.revision = 3;
    expect(() => 'result' in read && read.assertCurrent()).toThrow('dispatcher_read_retired');
  });
});
