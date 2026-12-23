import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createAgentsAPI } from './plugin-api-agents';
import { createMockContext } from './testing';
import { useAgentStore } from '../stores/agentStore';
import { useProjectStore } from '../stores/projectStore';
import { useRemoteProjectStore } from '../stores/remoteProjectStore';

describe('agents API session readers', () => {
  const listSessions = vi.fn(async () => [{ sessionId: 's1', startedAt: '', lastActiveAt: '' }]);
  const getSessionSummary = vi.fn(async () => null);
  const readSessionTranscript = vi.fn(async () => null);

  beforeEach(() => {
    listSessions.mockClear();
    getSessionSummary.mockClear();
    readSessionTranscript.mockClear();
    Object.assign(window.clubhouse.agent, { listSessions, getSessionSummary, readSessionTranscript });
    useProjectStore.setState({ projects: [{ id: 'p1', name: 'one', path: '/projects/one' }] as never });
    useAgentStore.setState({ agents: { a1: { id: 'a1', projectId: 'p1', name: 'alpha', orchestrator: 'claude-code' } } as never });
  });

  it('falls back to the agent\'s project path in an app-scope plugin', async () => {
    const api = createAgentsAPI(createMockContext({ scope: 'app', projectId: undefined, projectPath: undefined }));
    await expect(api.listSessions('a1')).resolves.toHaveLength(1);
    expect(listSessions).toHaveBeenCalledWith('/projects/one', 'a1', 'claude-code');
    await api.getSessionSummary('a1', 's1');
    expect(getSessionSummary).toHaveBeenCalledWith('/projects/one', 'a1', 's1', 'claude-code');
    await api.readSessionTranscript('a1', 's1', 0, 10);
    expect(readSessionTranscript).toHaveBeenCalledWith('/projects/one', 'a1', 's1', 0, 10, 'claude-code');
  });

  it('keeps using the plugin\'s project path when it has one', async () => {
    const api = createAgentsAPI(createMockContext({ projectPath: '/projects/ctx' }));
    await api.listSessions('a1');
    expect(listSessions).toHaveBeenCalledWith('/projects/ctx', 'a1', 'claude-code');
  });

  it('returns nothing for an unknown local agent with no project path', async () => {
    const api = createAgentsAPI(createMockContext({ scope: 'app', projectId: undefined, projectPath: undefined }));
    await expect(api.listSessions('nope')).resolves.toEqual([]);
    expect(listSessions).not.toHaveBeenCalled();
  });

  it('reads a remote agent\'s sessions from its paired computer, and nothing when that fails', async () => {
    const id = 'remote||host||a9';
    const sessionList = vi.fn().mockResolvedValueOnce([{ sessionId: 's9' }]).mockRejectedValue(new Error('offline'));
    const sessionTranscript = vi.fn().mockResolvedValueOnce({ events: [] }).mockRejectedValue(new Error('offline'));
    const sessionSummary = vi.fn().mockResolvedValueOnce({ summary: 'done' }).mockRejectedValue(new Error('offline'));
    Object.assign(window.clubhouse.annexClient, { sessionList, sessionTranscript, sessionSummary });
    useRemoteProjectStore.setState({ remoteAgents: { [id]: { id, projectId: 'remote||host||p9', orchestrator: 'codex-cli' } } as never });
    const api = createAgentsAPI(createMockContext({ projectPath: '/projects/ctx' }));

    await expect(api.listSessions(id)).resolves.toEqual([{ sessionId: 's9' }]);
    expect(sessionList).toHaveBeenCalledWith('host', 'a9', 'p9', 'codex-cli');
    await expect(api.readSessionTranscript(id, 's9', 5, 10)).resolves.toEqual({ events: [] });
    expect(sessionTranscript).toHaveBeenCalledWith('host', 'a9', 's9', 'p9', 5, 10, 'codex-cli');
    await expect(api.getSessionSummary(id, 's9')).resolves.toEqual({ summary: 'done' });
    expect(sessionSummary).toHaveBeenCalledWith('host', 'a9', 's9', 'p9', 'codex-cli');

    await expect(api.listSessions(id)).resolves.toEqual([]);
    await expect(api.readSessionTranscript(id, 's9', 5, 10)).resolves.toBeNull();
    await expect(api.getSessionSummary(id, 's9')).resolves.toBeNull();
    expect(listSessions).not.toHaveBeenCalled();
    useRemoteProjectStore.setState({ remoteAgents: {} });
  });
});

it('refuses plugin resume before ordinary list recovery or spawn (#3686)', async () => {
  const spawn = vi.fn();
  useProjectStore.setState({ projects: [{ id: 'p1', path: '/proj' }] } as never);
  useAgentStore.setState({ agents: { a1: { id: 'a1', kind: 'durable', projectId: 'p1' } }, spawnDurableAgent: spawn } as never);
  window.clubhouse.agent.listDurable = vi.fn().mockResolvedValue([{ id: 'a1', access: 'full_access' }]);
  window.clubhouse.agent.getDurableConfig = vi.fn().mockRejectedValue(new Error('Cannot verify the saved execution policy'));
  const api = createAgentsAPI(createMockContext());
  await expect(api.resume('a1')).rejects.toThrow('Cannot verify');
  expect(window.clubhouse.agent.getDurableConfig).toHaveBeenCalledWith('/proj', 'a1', true);
  expect(window.clubhouse.agent.listDurable).not.toHaveBeenCalled();
  expect(spawn).not.toHaveBeenCalled();
});
