import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../mcp-call-gate', async (original) => ({
  ...await original<typeof import('../mcp-call-gate')>(),
  mcpCallAccess: () => 'open',
}));

const mocks = vi.hoisted(() => ({
  registryGet: vi.fn(),
  getDurableConfig: vi.fn(),
  writeMoveHandoff: vi.fn(),
  remoteCaller: undefined as { agentId: string; machineId: string } | undefined,
  askOrigin: undefined as { name: string; machineName: string } | undefined,
}));

vi.mock('../../annex-agent-calls', async (original) => ({
  ...await original<typeof import('../../annex-agent-calls')>(),
  currentRemoteCaller: () => mocks.remoteCaller as ReturnType<typeof import('../../annex-agent-calls').currentRemoteCaller>,
}));

vi.mock('../ask-origin', async (original) => ({
  ...await original<typeof import('../ask-origin')>(),
  remoteAskOrigin: () => mocks.askOrigin,
}));

vi.mock('../../agent-registry', () => ({
  agentRegistry: { get: mocks.registryGet },
}));

vi.mock('../../agent-config', () => ({
  getDurableConfig: mocks.getDurableConfig,
}));

vi.mock('../../provider-move-handoff', async (original) => ({
  ...await original<typeof import('../../provider-move-handoff')>(),
  writeMoveHandoff: mocks.writeMoveHandoff,
}));

vi.mock('../../log-service', () => ({ appLog: vi.fn() }));

import {
  callTool,
  getScopedToolList,
  listToolGrants,
  _resetForTesting,
} from '../tool-registry';
import { setMcpCaller, setMcpCallerQuick, _resetMcpCallGateForTesting } from '../mcp-call-gate';
import { setDispatcherChatAgent, _resetDispatcherGateForTesting } from '../dispatcher-gate';
import { registerMoveHandoffTools } from './move-handoff-tools';

describe('write_move_handoff MCP tool (#5886)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.remoteCaller = undefined;
    mocks.askOrigin = undefined;
    _resetForTesting();
    _resetMcpCallGateForTesting();
    _resetDispatcherGateForTesting();
    registerMoveHandoffTools();

    setMcpCaller('agent-1', '/proj', {});
    mocks.registryGet.mockImplementation((id: string) =>
      id === 'agent-1' ? { projectPath: '/proj', orchestrator: 'claude-code', runtime: 'chat' } : undefined,
    );
    mocks.getDurableConfig.mockResolvedValue({
      id: 'agent-1',
      name: 'lead',
      color: 'blue',
      createdAt: '2026-12-16T00:00:00.000Z',
      orchestrator: 'claude-code',
    });
    mocks.writeMoveHandoff.mockResolvedValue({
      handoff: {
        version: 1,
        handoffId: 'handoff-uuid-1',
        agentId: 'agent-1',
        projectPath: '/proj',
        writtenAt: '2026-12-16T12:00:00.000Z',
        fromProvider: 'claude-code',
        summary: 'Working on #5886 Part 2.',
        helpers: [],
        digest: 'a'.repeat(64),
      },
      bytes: 256,
      helperCount: 2,
      dirtyFiles: 3,
      truncated: false,
    });
  });

  it('registers with agent.read on self grant and INTERNAL_WRITE annotations', () => {
    const entry = listToolGrants().find((t) => t.name === 'write_move_handoff');
    expect(entry).toMatchObject({
      kind: 'global',
      name: 'write_move_handoff',
      group: 'agentMoveHandoff',
      grant: { actions: ['agent.read'], target: 'self' },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    });
    expect(getScopedToolList('agent-1').map((t) => t.name)).toContain('write_move_handoff');
  });

  it('writes a durable agent self-handoff and returns metadata', async () => {
    const result = await callTool('agent-1', 'write_move_handoff', { summary: 'Working on #5886 Part 2.' });
    expect(result.isError).toBeFalsy();
    expect(mocks.writeMoveHandoff).toHaveBeenCalledExactlyOnceWith('agent-1', '/proj', 'Working on #5886 Part 2.');
    expect(JSON.parse(result.content[0].text!)).toEqual({
      handoffId: 'handoff-uuid-1',
      writtenAt: '2026-12-16T12:00:00.000Z',
      bytes: 256,
      helperCount: 2,
      dirtyFiles: 3,
    });
  });

  it('rejects empty summary and unexpected arguments (forging agentId or helpers)', async () => {
    expect((await callTool('agent-1', 'write_move_handoff', {})).isError).toBe(true);
    expect((await callTool('agent-1', 'write_move_handoff', { summary: '   ' })).isError).toBe(true);
    expect((await callTool('agent-1', 'write_move_handoff', { summary: 'ok', agentId: 'other-agent' })).isError).toBe(true);
    expect((await callTool('agent-1', 'write_move_handoff', { summary: 'ok', helpers: [] })).isError).toBe(true);
    expect(mocks.writeMoveHandoff).not.toHaveBeenCalled();
  });

  it('refuses quick agents, scribes, and Dispatcher chat via the agentMoveHandoff group gate', async () => {
    setMcpCallerQuick('quick-1', '/proj');
    setMcpCaller('scribe-1', '/proj', { scribe: true, scribeTargets: [{ kind: 'any' }] });
    setMcpCaller('chat-1', '/proj', {});
    setDispatcherChatAgent('chat-1', true);

    for (const caller of ['quick-1', 'scribe-1', 'chat-1']) {
      expect(getScopedToolList(caller).map((t) => t.name)).not.toContain('write_move_handoff');
      const res = await callTool(caller, 'write_move_handoff', { summary: 'attempt' });
      expect(res.isError, caller).toBe(true);
    }
    expect(mocks.writeMoveHandoff).not.toHaveBeenCalled();
  });

  it('refuses disposed or non-running callers', async () => {
    mocks.getDurableConfig.mockResolvedValueOnce({
      id: 'agent-1',
      name: 'lead',
      color: 'blue',
      createdAt: '2026-12-16T00:00:00.000Z',
      disposedAt: '2026-12-16T11:00:00.000Z',
    });
    expect((await callTool('agent-1', 'write_move_handoff', { summary: 'x' })).isError).toBe(true);

    mocks.registryGet.mockReturnValue(undefined);
    expect((await callTool('agent-1', 'write_move_handoff', { summary: 'x' })).isError).toBe(true);
    expect(mocks.writeMoveHandoff).not.toHaveBeenCalled();
  });

  it('refuses remote callers and remote ask origins as defense in depth', async () => {
    mocks.remoteCaller = { agentId: 'remote-1', machineId: 'peer-1' };
    const remoteRes = await callTool('agent-1', 'write_move_handoff', { summary: 'remote attempt' });
    expect(remoteRes.isError).toBe(true);
    expect(remoteRes.content[0].text).toContain('local agent itself');

    mocks.remoteCaller = undefined;
    mocks.askOrigin = { name: 'Peer', machineName: 'Remote' };
    const originRes = await callTool('agent-1', 'write_move_handoff', { summary: 'origin attempt' });
    expect(originRes.isError).toBe(true);
    expect(originRes.content[0].text).toContain('local agent itself');

    expect(mocks.writeMoveHandoff).not.toHaveBeenCalled();
  });
});
