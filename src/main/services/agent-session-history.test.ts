import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableAgentConfig, SessionInfo } from '../../shared/types';
import { getDurableConfig } from './agent-config-queries';
import { readAgentsEntry, writeAgents } from './agent-config-store';
import {
  addSessionEntry, getSessionHistory, quarantineSession, touchSessionEntry, updateSessionName,
} from './agent-session-history';

vi.mock('./agent-config-queries', () => ({ getDurableConfig: vi.fn() }));
vi.mock('./agent-config-store', () => ({ readAgentsEntry: vi.fn(), writeAgents: vi.fn() }));

const project = path.resolve('test-project');
const start = '2026-01-01T00:00:00.000Z';
const later = '2026-02-01T00:00:00.000Z';
const session = (sessionId: string, lastActiveAt = start): SessionInfo => ({ sessionId, startedAt: start, lastActiveAt });
let agent: DurableAgentConfig;
const peer: DurableAgentConfig = Object.freeze({ id: 'b', name: 'B', color: 'green', createdAt: start, lastSessionId: 'other' });

beforeEach(() => {
  agent = { id: 'a', name: 'A', color: 'blue', createdAt: start, orchestrator: 'codex' };
  const agents = [peer, agent];
  vi.mocked(getDurableConfig).mockImplementation(async (_, id) => agents.find(a => a.id === id) ?? null);
  vi.mocked(readAgentsEntry).mockResolvedValue({ agents, agentsById: new Map(agents.map(a => [a.id, a])) });
  vi.mocked(writeAgents).mockResolvedValue();
});

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe('quarantineSession', () => {
  it('clears a matching resume id but keeps the session visible and persists the whole project', async () => {
    const saved = { ...agent, sessionHistory: [session('bad')], quarantinedSessionIds: ['bad'] };
    agent.lastSessionId = 'bad';
    agent.sessionHistory = [session('bad')];
    vi.mocked(writeAgents).mockImplementationOnce(async (scope, records) => {
      expect(scope).toBe(project);
      expect(records).toStrictEqual([peer, saved]);
    });
    expect(await quarantineSession(project, 'a', 'bad')).toBe(true);
    expect(getDurableConfig).toHaveBeenCalledWith(project, 'a', { forLaunch: true });
    expect(getDurableConfig).toHaveBeenCalledBefore(vi.mocked(readAgentsEntry));
    expect(readAgentsEntry).toHaveBeenCalledExactlyOnceWith(project);
    expect(writeAgents).toHaveBeenCalledOnce();
  });

  it('refreshes repeated ids and evicts the oldest beyond twenty, leaving another resume id alone', async () => {
    const ids = Array.from({ length: 20 }, (_, i) => String(i));
    agent.quarantinedSessionIds = [...ids];
    agent.lastSessionId = 'current';
    expect(await quarantineSession(project, 'a', '4')).toBe(false);
    const refreshed = [...ids.slice(0, 4), ...ids.slice(5), '4'];
    expect(agent.quarantinedSessionIds).toEqual(refreshed);
    await quarantineSession(project, 'a', 'new');
    expect(agent.quarantinedSessionIds).toEqual([...refreshed.slice(1), 'new']);
    expect(agent.lastSessionId).toBe('current');
  });
});

describe('addSessionEntry', () => {
  it('checks saved settings and the commit fence before touching history', async () => {
    const fence = vi.fn(() => { throw new Error('stale launch'); });
    await expect(addSessionEntry(project, 'a', session('late'), fence)).rejects.toThrow('stale launch');
    expect(getDurableConfig).toHaveBeenCalledWith(project, 'a', { forLaunch: true });
    expect(readAgentsEntry).toHaveBeenCalledWith(project);
    expect(readAgentsEntry).toHaveBeenCalledBefore(fence);
    expect(agent).not.toHaveProperty('sessionHistory');
    expect(agent).not.toHaveProperty('lastSessionId');
    expect(writeAgents).not.toHaveBeenCalled();
  });

  it('replaces a matching entry, keeping the friendly name until a new one is provided', async () => {
    agent.sessionHistory = [{ ...session('one'), friendlyName: 'Work' }, session('two')];
    await addSessionEntry(project, 'a', { ...session('one', later), friendlyName: '' });
    expect(agent.sessionHistory).toEqual([{ ...session('one', later), friendlyName: 'Work' }, session('two')]);
    await addSessionEntry(project, 'a', { ...session('one', later), friendlyName: 'Review' });
    expect(agent.sessionHistory[0].friendlyName).toBe('Review');
    expect(writeAgents).toHaveBeenCalledTimes(2);
  });

  it('preserves insertion order at 50 sessions and keeps the most recently active 50 on overflow', async () => {
    const entries = Array.from({ length: 50 }, (_, i) => session(String(i), new Date(Date.parse(start) + i).toISOString()));
    agent.sessionHistory = entries.slice(0, 49);
    await addSessionEntry(project, 'a', entries[49]);
    expect(agent.sessionHistory).toEqual(entries);
    await addSessionEntry(project, 'a', session('new', later));
    expect(agent.sessionHistory).toEqual([session('new', later), ...entries.slice(1).reverse()]);
  });

  it.each([
    ['codex', 'codex', 'next'], ['codex', 'claude-code', 'current'],
    ['codex', undefined, 'next'], [undefined, 'codex', 'next'],
  ] as const)('agent provider %s and session provider %s leave resume at %s', async (provider, orchestrator, expected) => {
    agent.orchestrator = provider;
    agent.quarantinedSessionIds = ['unrelated'];
    agent.lastSessionId = 'current';
    const entry = { ...session('next'), orchestrator };
    await addSessionEntry(project, 'a', entry);
    expect(agent.lastSessionId).toBe(expected);
    expect(agent.sessionHistory).toEqual([entry]);
    expect(writeAgents).toHaveBeenCalledExactlyOnceWith(project, [peer, agent]);
  });

  it('does not reinstate a quarantined session even from the current provider', async () => {
    agent.quarantinedSessionIds = ['blocked'];
    await addSessionEntry(project, 'a', { ...session('blocked'), orchestrator: 'codex' });
    expect(agent.lastSessionId).toBeUndefined();
    expect(agent.sessionHistory?.[0].sessionId).toBe('blocked');
  });

  it('propagates failed verification without opening the mutable store', async () => {
    vi.mocked(getDurableConfig).mockRejectedValue(new Error('unverified'));
    await expect(addSessionEntry(project, 'a', session('new'))).rejects.toThrow('unverified');
    expect(readAgentsEntry).not.toHaveBeenCalled();
    expect(writeAgents).not.toHaveBeenCalled();
  });

  it('reports a rejected save to the caller', async () => {
    const failure = new Error('Storage unavailable');
    vi.mocked(writeAgents).mockRejectedValueOnce(failure);
    await expect(addSessionEntry(project, 'a', session('new'))).rejects.toBe(failure);
  });
});

describe('touchSessionEntry', () => {
  it('verifies launch settings before reading even the previous session', async () => {
    vi.mocked(getDurableConfig).mockRejectedValueOnce(new Error('invalid policy'));
    await expect(touchSessionEntry(project, 'a', 'live', 'codex')).rejects.toThrow('invalid policy');
    expect(getDurableConfig).toHaveBeenCalledExactlyOnceWith(project, 'a', { forLaunch: true });
    expect(readAgentsEntry).not.toHaveBeenCalled();
  });

  it('starts a new session at the current time by default', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(later));
    await touchSessionEntry(project, 'a', 'live', 'codex');
    expect(agent.sessionHistory).toEqual([{ sessionId: 'live', startedAt: later, lastActiveAt: later, orchestrator: 'codex' }]);
    expect(agent.lastSessionId).toBe('live');
  });

  it('keeps the matching start and name across a cache reload before the write', async () => {
    // The cache can reload between the initial lookup and the verified write.
    const previous = { ...agent, sessionHistory: [
      session('other'), { ...session('live', '2026-01-10T00:00:00Z'), friendlyName: 'Task' },
    ] };
    vi.mocked(readAgentsEntry).mockResolvedValueOnce({ agents: [previous], agentsById: new Map([['a', previous]]) });
    agent.sessionHistory = [session('other')];
    await touchSessionEntry(project, 'a', 'live', 'codex', later);
    expect(readAgentsEntry).toHaveBeenNthCalledWith(1, project);
    expect(agent.sessionHistory).toEqual([session('other'), { ...session('live', later), friendlyName: 'Task', orchestrator: 'codex' }]);
    expect(writeAgents).toHaveBeenCalledExactlyOnceWith(project, [peer, agent]);
  });
});

describe('updateSessionName and getSessionHistory', () => {
  it.each([null, ''])('renames and clears just the chosen session with %j', async cleared => {
    agent.sessionHistory = [session('first'), session('next')];
    await updateSessionName(project, 'a', 'next', 'New');
    expect(agent.sessionHistory).toEqual([session('first'), { ...session('next'), friendlyName: 'New' }]);
    await updateSessionName(project, 'a', 'next', cleared);
    expect(agent.sessionHistory[1]).not.toHaveProperty('friendlyName');
    expect(writeAgents).toHaveBeenCalledTimes(2);
    expect(writeAgents).toHaveBeenLastCalledWith(project, [peer, agent]);
  });

  it('reads recent activity first without reordering stored history or opening a writable entry', async () => {
    const old = session('old', '2026-02-01T01:00:00+02:00');
    const recent = session('recent', later);
    const first = session('first');
    agent.sessionHistory = [first, recent, old];
    expect(await getSessionHistory(project, 'a')).toEqual([recent, old, first]);
    expect(agent.sessionHistory).toEqual([first, recent, old]);
    expect(getDurableConfig).toHaveBeenCalledExactlyOnceWith(project, 'a');
    expect(readAgentsEntry).not.toHaveBeenCalled();
  });

  it('ignores missing agents and unknown names without creating history or calling a fence', async () => {
    const fence = vi.fn();
    expect(await getSessionHistory(project, 'missing')).toEqual([]);
    expect(await quarantineSession(project, 'missing', 'id')).toBe(false);
    await addSessionEntry(project, 'missing', session('id'), fence);
    await updateSessionName(project, 'missing', 'id', 'unknown');
    await updateSessionName(project, 'a', 'id', 'unknown');
    agent.sessionHistory = [session('other')];
    await updateSessionName(project, 'a', 'id', 'unknown');
    expect(fence).not.toHaveBeenCalled();
    expect(writeAgents).not.toHaveBeenCalled();
  });

  it('does not save a partial rename when the store cannot be read', async () => {
    vi.mocked(readAgentsEntry).mockRejectedValueOnce(new Error('read failed'));
    await expect(updateSessionName(project, 'a', 'id', 'work')).rejects.toThrow('read failed');
    expect(writeAgents).not.toHaveBeenCalled();
  });
});
