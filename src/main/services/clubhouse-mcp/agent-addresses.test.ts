import { describe, it, expect, vi } from 'vitest';

const SELF = Array.from({ length: 16 }, () => '01').join(':');
const OTHER = Array.from({ length: 16 }, () => 'ab').join(':');

vi.mock('../annex-identity', () => ({ getIdentity: vi.fn(() => ({ fingerprint: SELF.toUpperCase() })) }));

import { localizeAgentArgs } from './agent-addresses';
import * as annexIdentity from '../annex-identity';
import type { ToolGrant } from './tool-grants';

const grant = { actions: ['agent.message'], target: 'agent_arg', from: { args: ['agent_id', 'agent_ids'] } } as unknown as ToolGrant;

describe('machine-qualified agents in tool calls (#3063)', () => {
  it('makes this machine\'s addresses bare ids, singly and in lists, and leaves other arguments alone', () => {
    expect(localizeAgentArgs(grant, { agent_id: `durable_a@${SELF}`, agent_ids: ['durable_b', `durable_c@${SELF}`], message: 'hi@there' })).toEqual({
      args: { agent_id: 'durable_a', agent_ids: ['durable_b', 'durable_c'], message: 'hi@there' },
    });
  });

  it('keeps plain ids as they are', () => {
    expect(localizeAgentArgs(grant, { agent_id: 'durable_a' })).toEqual({ args: { agent_id: 'durable_a' } });
  });

  it('refuses an agent on another machine, naming the machine', () => {
    expect(localizeAgentArgs(grant, { agent_id: `durable_a@${OTHER}` })).toEqual({
      otherMachine: OTHER,
      message: 'This tool does not accept an agent on another machine. Use a listed tool on an existing connection to that target. If call_wire_tool is offered, pass the connection’s machine-qualified target and supported tool name. Your grants, connection controls and the receiving host’s permissions still apply.',
    });
    expect(localizeAgentArgs(grant, { agent_ids: ['durable_b', `durable_a@${OTHER}`] })).toMatchObject({ otherMachine: OTHER });
  });

  it('does nothing for a tool whose grant names no agent argument', () => {
    const none = { actions: ['project.read'], target: 'project' } as unknown as ToolGrant;
    const args = { agent_id: `durable_a@${OTHER}` };
    expect(localizeAgentArgs(none, args)).toEqual({ args });
    expect(localizeAgentArgs(undefined, args)).toEqual({ args });
  });

  it('covers the other agent targets: wire calls, connections, group members and helpers', () => {
    expect(localizeAgentArgs('called_tool' as ToolGrant, { target: `durable_a@${SELF}`, tool: 'x' })).toEqual({ args: { target: 'durable_a', tool: 'x' } });
    const connect = { actions: ['connection.manage'], target: 'agent_arg' } as unknown as ToolGrant;
    expect(localizeAgentArgs(connect, { from: `a@${SELF}`, to: `b@${SELF}` })).toEqual({ args: { from: 'a', to: 'b' } });
    const group = { actions: ['agent.message'], target: 'group_members' } as unknown as ToolGrant;
    expect(localizeAgentArgs(group, { target_agent_id: `a@${OTHER}` })).toMatchObject({ otherMachine: OTHER });
    const helpers = { actions: ['agent.read'], target: 'my_helpers' } as unknown as ToolGrant;
    expect(localizeAgentArgs(helpers, { helper: `h@${SELF}` })).toEqual({ args: { helper: 'h' } });
  });

  it('preserves explicitly supported remote arguments while localizing references to this machine', () => {
    const supported = { actions: ['connection.manage'], target: 'agent_arg', allowRemote: true,
      from: { args: ['agent_id', 'agent_ids'] } } as unknown as ToolGrant;
    expect(localizeAgentArgs(supported, { agent_id: `a@${OTHER}`, agent_ids: [`b@${SELF}`, `c@${OTHER}`] })).toEqual({
      args: { agent_id: `a@${OTHER}`, agent_ids: ['b', `c@${OTHER}`] },
    });
  });

  it('retains only the explicitly declared remote group member argument', () => {
    const group = { actions: ['agent.wake'], target: 'group_members', allowRemote: true } as ToolGrant;
    expect(localizeAgentArgs(group, { target_agent_id: `member@${OTHER}`, agent_id: `other@${OTHER}` })).toEqual({
      args: { target_agent_id: `member@${OTHER}`, agent_id: `other@${OTHER}` },
    });
    expect(localizeAgentArgs(group, { target_agent_id: `member@${SELF}` })).toEqual({ args: { target_agent_id: 'member' } });
    expect(localizeAgentArgs({ actions: ['agent.wake'], target: 'group_members' }, { target_agent_id: `member@${OTHER}` })).toMatchObject({ otherMachine: OTHER });
  });

  it('leaves a wire call to another machine as it is: the wire leads there (#3064)', () => {
    expect(localizeAgentArgs('called_tool' as ToolGrant, { target: `durable_a@${OTHER}`, tool: 'send_message' })).toEqual({ args: { target: `durable_a@${OTHER}`, tool: 'send_message' } });
  });

  it("reads this machine's identity only when a reference names a machine", () => {
    vi.mocked(annexIdentity.getIdentity).mockClear();
    localizeAgentArgs(grant, { agent_id: 'durable_a' });
    expect(annexIdentity.getIdentity).not.toHaveBeenCalled();
  });
});
