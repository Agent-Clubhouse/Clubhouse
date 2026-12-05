/**
 * The agent lifecycle events plugins get (#4505): `agent:spawned` once per start
 * and `agent:completed` once per process exit, through the real stores and bus.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent, DurableAgentConfig } from '../shared/types';
import { initAppEventBridge } from './app-event-bridge';
import { pluginEventBus } from './plugins/plugin-events';
import { useAgentStore } from './stores/agentStore';

type Hook = (agentId: string, event: { kind: string; toolName?: string; timestamp: number }) => void;
type Exit = (agentId: string, exitCode: number) => Promise<void> | void;

let hook: Hook;
let exit: Exit;
let waking: (agentId: string) => void;
let awoke: (agentId: string) => void;
let startedElsewhere: (agent: Record<string, unknown>) => void;
let teardown: (() => void) | undefined;
let seen: Array<[string, unknown]>;
const listening: Array<{ dispose: () => void }> = [];

const agent: Agent = {
  id: 'agent-1', projectId: 'proj-1', name: 'bold-falcon', kind: 'durable', status: 'sleeping', color: 'indigo',
};
const config = { id: 'agent-1', name: 'bold-falcon', color: 'indigo', createdAt: '2026-01-01T00:00:00.000Z' } as DurableAgentConfig;

const events = (name: string) => seen.filter(([event]) => event === name).map(([, payload]) => payload);
const tool = (kind: string) => hook(agent.id, { kind, toolName: 'Bash', timestamp: 1 });

function capture<T extends object>(api: T, name: keyof T, take: (callback: never) => void) {
  vi.spyOn(api, name as never).mockImplementation(((callback: never) => { take(callback); return () => {}; }) as never);
}

function start(agents: Record<string, Agent> = { [agent.id]: agent }) {
  useAgentStore.setState({ agents, agentSpawnedAt: {}, agentDetailedStatus: {} });
  teardown = initAppEventBridge();
}

// The bridge registers and reads more than the shared window mock has; the rest does nothing.
beforeAll(() => {
  const apis = window.clubhouse as unknown as Record<string, object>;
  for (const [name, api] of Object.entries(apis)) {
    if (!api || typeof api !== 'object') continue;
    apis[name] = new Proxy(api, {
      get: (target, key) => Reflect.get(target, key) ?? (String(key).startsWith('on') ? () => () => {} : async () => null),
    });
  }
});

beforeEach(() => {
  seen = [];
  vi.mocked(window.clubhouse.app.getPendingProtocolAction).mockResolvedValue(null);
  capture(window.clubhouse.agent, 'onHookEvent', (callback) => { hook = callback; });
  capture(window.clubhouse.pty, 'onExit', (callback) => { exit = callback; });
  capture(window.clubhouse.agent, 'onAgentWaking', (callback) => { waking = callback; });
  capture(window.clubhouse.agent, 'onAgentAwoke', (callback) => { awoke = callback; });
  capture(window.clubhouse.annex, 'onAgentSpawned', (callback) => { startedElsewhere = callback; });
  for (const name of ['agent:spawned', 'agent:completed', 'agent:hook', 'agent:status-changed']) {
    listening.push(pluginEventBus.on(name, (payload) => seen.push([name, payload])));
  }
});

afterEach(() => {
  teardown?.();
  teardown = undefined;
  listening.splice(0).forEach((subscription) => subscription.dispose());
  vi.restoreAllMocks();
});

describe('agent lifecycle plugin events (#4505)', () => {
  it('reports one start across five tool calls and two turns, and one completion at the exit', async () => {
    start();
    waking(agent.id);
    awoke(agent.id);
    for (let i = 0; i < 3; i++) { tool('pre_tool'); tool('post_tool'); }
    tool('stop');
    for (let i = 0; i < 2; i++) { tool('pre_tool'); tool('post_tool'); }
    tool('stop');

    expect(events('agent:spawned')).toEqual([{ agentId: agent.id, name: agent.name }]);
    expect(events('agent:completed')).toEqual([]);
    // Every hook event still goes out as itself.
    expect(events('agent:hook')).toHaveLength(12);
    expect(events('agent:hook')[0]).toEqual({ agentId: agent.id, kind: 'pre_tool', toolName: 'Bash', timestamp: 1 });

    await exit(agent.id, 3);
    expect(events('agent:completed')).toEqual([{ agentId: agent.id, exitCode: 3, name: agent.name }]);
    expect(events('agent:spawned')).toHaveLength(1);
  });

  it('reports a start made in this window once, hooks that arrive during it included', async () => {
    let started!: () => void;
    vi.spyOn(window.clubhouse.agent, 'spawnAgent').mockImplementation(() => new Promise<never>((resolve) => { started = resolve as () => void; }));
    start();
    const spawning = useAgentStore.getState().spawnDurableAgent('proj-1', '/project', config, false);
    expect(events('agent:spawned')).toEqual([]);
    tool('pre_tool');
    started();
    await spawning;
    expect(events('agent:spawned')).toEqual([{ agentId: agent.id, name: agent.name }]);
  });

  it('reports an agent started by main or a phone, which first appears running', () => {
    start({});
    startedElsewhere({ id: 'quick-1', name: 'quiet-otter', kind: 'quick', status: 'running', projectId: 'proj-1', prompt: 'go' });
    expect(events('agent:spawned')).toEqual([{ agentId: 'quick-1', name: 'quiet-otter' }]);
  });

  it('does not report an agent that was already running when the events started', () => {
    start({ [agent.id]: { ...agent, status: 'running' } });
    tool('pre_tool');
    useAgentStore.setState((s) => ({ agents: { ...s.agents, [agent.id]: { ...s.agents[agent.id], name: 'renamed' } } }));
    expect(events('agent:spawned')).toEqual([]);
  });

  it('does not report an agent a window finds running as it first loads the project', async () => {
    vi.spyOn(window.clubhouse.agent, 'listDurable').mockResolvedValue([config]);
    vi.spyOn(window.clubhouse.agent, 'getRunningStatuses').mockResolvedValue([agent.id]);
    start({});
    await useAgentStore.getState().loadDurableAgents('proj-reopened', '/reopened');
    expect(useAgentStore.getState().agents[agent.id].status).toBe('running');
    expect(events('agent:spawned')).toEqual([]);

    // A later start the window only learns of from a reload is reported.
    useAgentStore.getState().updateAgentStatus(agent.id, 'sleeping', 0);
    await useAgentStore.getState().loadDurableAgents('proj-reopened', '/reopened');
    expect(events('agent:spawned')).toEqual([{ agentId: agent.id, name: agent.name }]);
  });

  it('emits agent:status-changed on status transitions, skips unchanged updates and initial appearances, and stops after teardown', async () => {
    start();

    waking(agent.id);
    awoke(agent.id);
    await exit(agent.id, 0);

    expect(events('agent:status-changed')).toEqual([
      { agentId: agent.id, status: 'waking', prevStatus: 'sleeping', name: agent.name },
      { agentId: agent.id, status: 'running', prevStatus: 'waking', name: agent.name },
      { agentId: agent.id, status: 'sleeping', prevStatus: 'running', name: agent.name },
    ]);

    // Unrelated state updates without a status change do not re-emit.
    useAgentStore.setState((s) => ({
      agents: { ...s.agents, [agent.id]: { ...s.agents[agent.id], name: 'renamed' } },
    }));
    // An agent appearing for the first time has no previous status to transition from.
    startedElsewhere({ id: 'quick-2', name: 'calm-lynx', kind: 'quick', status: 'running', projectId: 'proj-1', prompt: 'run' });
    expect(events('agent:status-changed')).toHaveLength(3);

    // Teardown unsubscribes from useAgentStore.
    teardown?.();
    teardown = undefined;
    useAgentStore.getState().updateAgentStatus(agent.id, 'running');
    expect(events('agent:status-changed')).toHaveLength(3);
  });
});
