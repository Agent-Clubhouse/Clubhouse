import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerGlobalTool } from '../tool-registry';
import { logFailure } from '../../log-failure';
import {
  CONNECTION_SWITCH_NAMES, DEFAULT_CONTROLS_PAGE, MAX_CONTROLS_PAGE, DispatcherControlError, connectOrchestrators,
  disconnectOrchestrators, listOrchestratorControls, setOrchestratorHelpers,
} from '../../dispatcher-controls';
import { registerDispatcherControlTools } from './dispatcher-control-tools';

// The registry enforces these declarations. Exercise the actual handlers and
// guardedAnswer without installing global tools or changing any connections.
vi.mock('../tool-registry', () => ({ registerGlobalTool: vi.fn() }));
vi.mock('../../log-failure', () => ({ logFailure: vi.fn() }));
vi.mock('../../dispatcher-controls', async () => {
  const { CONNECTION_SWITCHES } = await import('../../../../shared/connection-grants');
  return {
    DEFAULT_CONTROLS_PAGE: 10, MAX_CONTROLS_PAGE: 25,
    CONNECTION_SWITCH_NAMES: CONNECTION_SWITCHES.map(({ tool }) => tool),
    DispatcherControlError: class extends Error {
      constructor(readonly code: string, message: string) { super(message); }
    },
    connectOrchestrators: vi.fn(), disconnectOrchestrators: vi.fn(),
    listOrchestratorControls: vi.fn(), setOrchestratorHelpers: vi.fn(),
  };
});

const calls = [
  {
    name: 'set_orchestrator_helpers', run: setOrchestratorHelpers,
    args: { agent_id: 'a', cross_project_helpers: false, max_helpers: 3 },
    grant: { actions: ['agent.configure'], target: 'agent_arg', from: { args: ['agent_id'] } },
  },
  {
    name: 'connect_orchestrators', run: connectOrchestrators,
    args: { from: 'a', to: 'b', two_way: true, allow: ['send_message'], allow_back: [] },
    grant: { actions: ['connection.manage'], target: 'agent_arg', from: { args: ['from', 'to'] } },
  },
  {
    name: 'disconnect_orchestrators', run: disconnectOrchestrators,
    args: { from: 'a', to: 'b', two_way: false },
    grant: { actions: ['connection.manage'], target: 'agent_arg' },
  },
  {
    name: 'list_orchestrator_controls', run: listOrchestratorControls,
    args: { agent_id: 'b', limit: 2, cursor: '4', audit: 0 },
    grant: { actions: ['agent.read'], target: 'connected' },
  },
];

function tool(name: string) {
  const registration = vi.mocked(registerGlobalTool).mock.calls.find(([id]) => id === name);
  if (!registration) throw new Error(`Missing tool ${name}`);
  const [, { inputSchema }, handler, options] = registration;
  return { inputSchema, handler, options };
}

describe('registerDispatcherControlTools', () => {
  beforeEach(() => registerDispatcherControlTools());
  afterEach(() => { vi.resetAllMocks(); });

  it('registers exactly the four controls with dispatcher-only grants', () => {
    expect(registerGlobalTool).toHaveBeenCalledTimes(calls.length);
    for (const { name, grant } of calls) {
      expect(tool(name).options).toStrictEqual({ group: 'dispatcher', grant });
    }
  });

  it('requires the agent for helper changes and leaves all list filters optional', () => {
    expect(tool('set_orchestrator_helpers').inputSchema).toMatchObject({
      type: 'object', required: ['agent_id'],
      properties: { agent_id: { type: 'string' }, cross_project_helpers: { type: 'boolean' }, max_helpers: { type: 'number' } },
    });
    const list = tool('list_orchestrator_controls').inputSchema;
    expect(list.required).toBeUndefined();
    expect(list.properties).toMatchObject({
      agent_id: { type: 'string' }, cursor: { type: 'string' }, audit: { type: 'number' },
      limit: { type: 'number', description: expect.stringContaining(`up to ${MAX_CONTROLS_PAGE}, default ${DEFAULT_CONTROLS_PAGE}`) },
    });
  });

  it('requires both link ends and offers directional tool allowlists only for connect', () => {
    const links = { from: { type: 'string' }, to: { type: 'string' }, two_way: { type: 'boolean' } };
    const allow = { type: 'array', items: { type: 'string', enum: CONNECTION_SWITCH_NAMES } };
    const connect = tool('connect_orchestrators').inputSchema;
    const disconnect = tool('disconnect_orchestrators').inputSchema;
    for (const schema of [connect, disconnect]) {
      expect(schema).toMatchObject({ type: 'object', required: ['from', 'to'], properties: links });
    }
    expect(connect.properties).toMatchObject({ allow, allow_back: allow });
    expect(Object.keys(disconnect.properties!).sort()).toEqual(Object.keys(links).sort());
  });

  it.each(calls)('passes the caller and arguments to $name and returns compact JSON', async ({ name, run, args }) => {
    vi.mocked(run).mockResolvedValue({ rows: [{ name: 'α' }], more: false });
    expect(await tool(name).handler('dispatcher-id', args)).toStrictEqual({
      content: [{ type: 'text', text: '{"rows":[{"name":"α"}],"more":false}' }],
    });
    expect(run).toHaveBeenCalledExactlyOnceWith('dispatcher-id', args);
  });

  it('returns a control refusal without logging or including the internal code', async () => {
    vi.mocked(connectOrchestrators).mockRejectedValue(new DispatcherControlError('not_dispatcher', 'Only the Dispatcher.'));
    expect(await tool('connect_orchestrators').handler('other', { from: 'a', to: 'b' })).toStrictEqual({
      isError: true, content: [{ type: 'text', text: 'Only the Dispatcher.' }],
    });
    expect(logFailure).not.toHaveBeenCalled();
  });

  it.each(calls)('attributes unexpected $name failures without echoing arguments or stack', async ({ name, run, args }) => {
    const error = new Error('Store unavailable');
    vi.mocked(run).mockRejectedValue(error);
    expect(await tool(name).handler('caller', args)).toStrictEqual({
      isError: true, content: [{ type: 'text', text: 'Store unavailable' }],
    });
    expect(logFailure).toHaveBeenCalledExactlyOnceWith('core:mcp', `${name} failed`, error, { agentId: 'caller' });
  });
});
