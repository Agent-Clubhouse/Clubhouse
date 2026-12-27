import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { Agent } from '../../../../shared/types';
import { useAgentStore } from '../../../stores/agentStore';
import { useHelpersEverywhere } from './cross-project';
import { useOrchestrationConfig } from './orchestration-hooks';

const lead: Agent = { id: 'lead', projectId: 'a', kind: 'durable', name: 'Lead', status: 'sleeping', color: 'blue' };
const other: Agent = { ...lead, id: 'other', projectId: 'b' };
const child: Agent = { ...other, id: 'child', parentAgentId: lead.id, status: 'running' };

function usePanel(agent: Agent, path: string | undefined) {
  const config = useOrchestrationConfig(path, agent);
  const helpers = useHelpersEverywhere(path, agent.id);
  return { config, helpers };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useAgentStore.setState({ agents: {}, agentDetailedStatus: {} });
});

it('scans one shared rail once and skips scans on detailed status events', async () => {
  let scans = 0;
  const tracked = (agents: Record<string, Agent>) => new Proxy(agents, {
    ownKeys(target) { scans++; return Reflect.ownKeys(target); },
  });
  const configs = vi.spyOn(window.clubhouse.agent, 'listDurable').mockResolvedValue([]);
  const helpers = vi.spyOn(window.clubhouse.agent, 'listHelpers').mockResolvedValue([]);
  useAgentStore.setState({ agents: tracked({ lead, other, child }) });
  await act(async () => { renderHook(() => [usePanel(lead, '/a'), usePanel(other, '/b'), usePanel(lead, '/a')]); });
  expect(scans).toBe(1);
  configs.mockClear();
  helpers.mockClear();
  scans = 0;
  await act(async () => {
    for (let i = 1; i <= 10; i++) {
      useAgentStore.getState().handleHookEvent(child.id, { kind: 'pre_tool', toolName: 'Read', timestamp: i });
    }
  });
  expect(useAgentStore.getState().agentDetailedStatus.child.timestamp).toBe(10);
  expect(scans).toBe(0);
  await act(async () => useAgentStore.setState({ agents: tracked({ lead, other, child: { ...child, name: 'New' } }) }));
  expect(scans).toBe(1);
  expect(configs).not.toHaveBeenCalled();
  expect(helpers).not.toHaveBeenCalled();
});

it('refreshes the project and the direct parent independently across projects', async () => {
  const configs = vi.spyOn(window.clubhouse.agent, 'listDurable').mockResolvedValue([]);
  const helpers = vi.spyOn(window.clubhouse.agent, 'listHelpers').mockResolvedValue([]);
  useAgentStore.setState({ agents: { lead, other, child } });
  await act(async () => { renderHook(() => [usePanel(lead, '/a'), usePanel(other, '/b')]); });

  const change = async (next: Agent | null, projects: string[], parents: string[]) => {
    configs.mockClear();
    helpers.mockClear();
    await act(async () => useAgentStore.setState({ agents: next ? { lead, other, child: next } : { lead, other } }));
    expect(configs.mock.calls.map(([path]) => path).sort()).toEqual(projects);
    expect(helpers.mock.calls.map(([, id]) => id).sort()).toEqual(parents);
  };

  const asleep: Agent = { ...child, status: 'sleeping' };
  await change(asleep, ['/b'], ['lead']);
  const failed = { ...asleep, creationFailed: true };
  await change(failed, ['/b'], ['lead']);
  const moved = { ...failed, projectId: 'a' };
  await change(moved, ['/a', '/b'], ['lead']);
  const reassigned = { ...moved, parentAgentId: 'other' };
  await change(reassigned, ['/a'], ['lead', 'other']);
  await change({ ...reassigned, parentAgentId: undefined }, ['/a'], ['other']);
  await change(null, ['/a'], []);
  await change({ ...child, kind: 'quick' }, [], []);
  await change(child, ['/b'], ['lead']);
  await change(null, ['/b'], ['lead']);
});

it('ignores a disabled panel and starts with the current rail when enabled', async () => {
  let scans = 0;
  const agents = new Proxy({ lead, other, child }, { ownKeys(target) { scans++; return Reflect.ownKeys(target); } });
  useAgentStore.setState({ agents });
  const configs = vi.spyOn(window.clubhouse.agent, 'listDurable').mockResolvedValue([]);
  const helpers = vi.spyOn(window.clubhouse.agent, 'listHelpers').mockResolvedValue([]);
  const panel = renderHook((enabled) => usePanel(lead, enabled ? '/a' : undefined), { initialProps: false });
  expect(scans).toBe(0);
  expect(configs).not.toHaveBeenCalled();
  expect(helpers).not.toHaveBeenCalled();
  await act(async () => panel.rerender(true));
  expect(scans).toBe(1);
  expect(configs).toHaveBeenCalledExactlyOnceWith('/a');
  expect(helpers).toHaveBeenCalledExactlyOnceWith('/a', 'lead', false, true);
});
