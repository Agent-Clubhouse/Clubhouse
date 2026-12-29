import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../mcp-call-gate', async (original) => ({
  ...await original<typeof import('../mcp-call-gate')>(),
  mcpCallAccess: () => 'open',
}));

const mocks = vi.hoisted(() => ({
  registryGet: vi.fn(),
  getDurableConfig: vi.fn(),
  writeMoveHandoff: vi.fn(),
  readMoveTranscriptPage: vi.fn(),
  appLog: vi.fn(),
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

vi.mock('../../provider-move-bootstrap', async (original) => ({
  ...await original<typeof import('../../provider-move-bootstrap')>(),
  readMoveTranscriptPage: mocks.readMoveTranscriptPage,
}));

vi.mock('../../log-service', () => ({ appLog: mocks.appLog }));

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
    setMcpCaller('scribe-1', '/proj', { scribe: true });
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

describe('read_move_transcript MCP tool', () => {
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
      id === 'agent-1' ? { projectPath: '/proj', orchestrator: 'codex-cli', runtime: 'chat' } : undefined,
    );
    mocks.getDurableConfig.mockResolvedValue({
      id: 'agent-1',
      name: 'lead',
      color: 'blue',
      createdAt: '2026-12-16T00:00:00.000Z',
      orchestrator: 'codex-cli',
      providerMove: {
        previousProvider: 'claude-code',
        targetProvider: 'codex-cli',
        reason: 'quota_exhausted',
        movedAt: '2026-12-29T12:00:00.000Z',
        transcriptSessionId: 'prior-sess-1',
        bootstrapPending: false,
      },
    });
    mocks.readMoveTranscriptPage.mockResolvedValue({
      sessionId: 'prior-sess-1',
      items: [
        { seq: 4, kind: 'user', text: 'Finish the release' },
        { seq: 5, kind: 'assistant', text: 'Working on it.' },
      ],
      hasMore: true,
      nextBeforeSeq: 4,
      truncated: false,
    });
  });

  it('registers with agent.read on self grant and INTERNAL_READ annotations', () => {
    const entry = listToolGrants().find((t) => t.name === 'read_move_transcript');
    expect(entry).toMatchObject({
      kind: 'global',
      name: 'read_move_transcript',
      group: 'agentMoveHandoff',
      grant: { actions: ['agent.read'], target: 'self' },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    });
    expect(getScopedToolList('agent-1').map((t) => t.name)).toContain('read_move_transcript');
  });

  it('defaults sessionId to config.providerMove.transcriptSessionId and logs metadata only', async () => {
    const result = await callTool('agent-1', 'read_move_transcript', {});
    expect(result.isError).toBeFalsy();
    expect(mocks.readMoveTranscriptPage).toHaveBeenCalledExactlyOnceWith('agent-1', {
      sessionId: 'prior-sess-1',
      beforeSeq: undefined,
      limit: undefined,
    });
    expect(JSON.parse(result.content[0].text!)).toEqual({
      sessionId: 'prior-sess-1',
      items: [
        { seq: 4, kind: 'user', text: 'Finish the release' },
        { seq: 5, kind: 'assistant', text: 'Working on it.' },
      ],
      hasMore: true,
      nextBeforeSeq: 4,
      truncated: false,
    });
    expect(mocks.appLog).toHaveBeenCalledWith('core:mcp', 'info', 'read_move_transcript: read', {
      meta: { agentId: 'agent-1', itemCount: 2, hasMore: true, truncated: false },
    });
  });

  it('passes explicit sessionId, beforeSeq, and limit through to readMoveTranscriptPage', async () => {
    const result = await callTool('agent-1', 'read_move_transcript', {
      sessionId: 'older-sess',
      beforeSeq: 12,
      limit: 10,
    });
    expect(result.isError).toBeFalsy();
    expect(mocks.readMoveTranscriptPage).toHaveBeenCalledExactlyOnceWith('agent-1', {
      sessionId: 'older-sess',
      beforeSeq: 12,
      limit: 10,
    });
  });

  it('rejects unexpected arguments, invalid types, out-of-range bounds, and unsafe sessionId values', async () => {
    const invalidCalls: Record<string, unknown>[] = [
      { agentId: 'other-agent' },
      { maxChars: 99999 },
      { sessionId: '' },
      { sessionId: '   ' },
      { sessionId: '../other' },
      { sessionId: 'a/b' },
      { sessionId: 'a\\b' },
      { sessionId: 'bad\x07id' },
      { sessionId: 'x'.repeat(129) },
      { beforeSeq: 0 },
      { beforeSeq: -5 },
      { beforeSeq: 1.5 },
      { limit: 0 },
      { limit: 51 },
      { limit: 2.5 },
    ];
    for (const args of invalidCalls) {
      const res = await callTool('agent-1', 'read_move_transcript', args);
      expect(res.isError, JSON.stringify(args)).toBe(true);
    }
    expect(mocks.readMoveTranscriptPage).not.toHaveBeenCalled();
  });

  it('refuses quick agents, scribes, Dispatcher chat, disposed agents, and unregistered callers', async () => {
    setMcpCallerQuick('quick-1', '/proj');
    setMcpCaller('scribe-1', '/proj', { scribe: true });
    setMcpCaller('chat-1', '/proj', {});
    setDispatcherChatAgent('chat-1', true);

    for (const caller of ['quick-1', 'scribe-1', 'chat-1']) {
      expect(getScopedToolList(caller).map((t) => t.name)).not.toContain('read_move_transcript');
      expect((await callTool(caller, 'read_move_transcript', {})).isError, caller).toBe(true);
    }

    mocks.getDurableConfig.mockResolvedValueOnce({
      id: 'agent-1',
      name: 'lead',
      color: 'blue',
      createdAt: '2026-12-16T00:00:00.000Z',
      disposedAt: '2026-12-16T11:00:00.000Z',
    });
    expect((await callTool('agent-1', 'read_move_transcript', {})).isError).toBe(true);

    mocks.registryGet.mockReturnValue(undefined);
    expect((await callTool('agent-1', 'read_move_transcript', {})).isError).toBe(true);

    expect(mocks.readMoveTranscriptPage).not.toHaveBeenCalled();
  });

  it('refuses remote callers and remote ask origins as defense in depth', async () => {
    mocks.remoteCaller = { agentId: 'remote-1', machineId: 'peer-1' };
    const remoteRes = await callTool('agent-1', 'read_move_transcript', {});
    expect(remoteRes.isError).toBe(true);
    expect(remoteRes.content[0].text).toContain('local agent itself');

    mocks.remoteCaller = undefined;
    mocks.askOrigin = { name: 'Peer', machineName: 'Remote' };
    const originRes = await callTool('agent-1', 'read_move_transcript', {});
    expect(originRes.isError).toBe(true);
    expect(originRes.content[0].text).toContain('local agent itself');

    expect(mocks.readMoveTranscriptPage).not.toHaveBeenCalled();
  });
});
