import React from 'react';
import { act, cleanup, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { AgentInfo } from '../../../../shared/plugin-types';
import type { Agent } from '../../../../shared/types';
import { useAgentStore } from '../../../stores/agentStore';
import { useChatStore } from '../../../stores/chatStore';
import { useRemoteProjectStore } from '../../../stores/remoteProjectStore';
import { createAgentsAPI } from '../../plugin-api-agents';
import { createMockAPI, createMockContext } from '../../testing';
import { agentCardFields } from './canvas-operations';
import { useCanvasAgents } from './canvas-agents';
import { useCanvasAttention } from './canvas-attention';
import { getProjectCanvasStore, MainPanel } from './main';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useAgentStore.setState({ agents: {}, agentDetailedStatus: {} });
  useChatStore.setState({ agents: {}, live: {} });
  useRemoteProjectStore.setState({ remoteAgents: {}, remoteAgentDetailedStatus: {} });
});

async function board(projectId: string) {
  const agents = Array.from({ length: 10 }, (_, i): Agent => ({
    id: `agent-${i}`, name: `Agent ${i}`, projectId, kind: 'durable', color: 'blue', status: 'sleeping',
  }));
  const local = Object.fromEntries(agents.map(a => [a.id, a]));
  useAgentStore.setState({ agents: local, agentDetailedStatus: {} });
  const projectPath = `/tmp/${projectId}`;
  const api = createMockAPI({
    context: { mode: 'project', projectId, projectPath },
    agents: createAgentsAPI(createMockContext({ projectId, projectPath })),
  });
  const list = vi.spyOn(api.agents, 'list');
  const detail = vi.spyOn(api.agents, 'getDetailedStatus');
  const subscribe = vi.spyOn(api.agents, 'onAnyChange');
  const headers: string[] = [];
  const bodies: string[] = [];
  api.widgets.AgentAvatar = ({ agentId }) => { headers.push(agentId); return null; };
  api.widgets.SleepingAgent = ({ agentId }) => { bodies.push(agentId); return null; };
  const store = getProjectCanvasStore(projectId);
  const panel = render(<MainPanel api={api} />);
  await waitFor(() => expect(screen.getByTestId('canvas-add-button')).toBeVisible());
  const ids: string[] = [];
  act(() => {
    for (const [index, agent] of agents.entries()) {
      const id = store.getState().addView('agent', { x: index * 600, y: 10 });
      store.getState().updateView(id, agentCardFields(agent.id, agent, []));
      ids.push(id);
    }
  });
  expect(new Set(headers)).toEqual(new Set(Object.keys(local)));
  expect(new Set(bodies)).toEqual(new Set(Object.keys(local)));
  const reset = () => {
    headers.length = bodies.length = 0;
    list.mockClear();
    detail.mockClear();
  };
  reset();
  const card = (i: number) => within(screen.getByTestId(`canvas-view-${ids[i]}`));
  return { api, local, store, panel, headers, bodies, list, detail, subscribe, card, reset };
}

it('updates only the affected card and shares the status read with attention tracking', async () => {
  const { headers, bodies, list, detail, card, reset, api, store } = await board('canvas-agent-detail');
  const { result } = renderHook(() => useCanvasAttention(store.getState().views, api));
  const alert = { state: 'needs_permission' as const, message: 'Approve', timestamp: 1 };
  act(() => useAgentStore.setState({ agentDetailedStatus: { 'agent-3': alert } }));
  expect(card(3).getByTestId('canvas-view-attention')).toHaveTextContent('Needs you');
  expect(new Set(headers)).toEqual(new Set(['agent-3']));
  expect(new Set(bodies)).toEqual(new Set(['agent-3']));
  expect(detail).toHaveBeenCalledTimes(10);
  expect(list).not.toHaveBeenCalled();

  reset();
  const changed = { ...alert, message: 'Different question' };
  act(() => useAgentStore.setState({ agentDetailedStatus: { 'agent-3': changed } }));
  expect(result.current.get(store.getState().views[3].id)?.message).toBe('Different question');
  act(() => useAgentStore.setState({ agentDetailedStatus: { 'agent-3': changed, other: alert } }));
  expect(headers).toEqual([]);
  expect(bodies).toEqual([]);
  expect(list).not.toHaveBeenCalled();
  act(() => useAgentStore.setState({ agentDetailedStatus: {} }));
  expect(card(3).queryByTestId('canvas-view-attention')).toBeNull();
  expect(new Set(headers)).toEqual(new Set(['agent-3']));
});

it('shares one subscription, scopes the list to the project and keeps the picker live', async () => {
  const { store, local, list, headers, bodies, subscribe, panel, card } = await board('canvas-agent-list');
  const extra = { ...local['agent-0'], id: 'extra', name: 'New agent' };
  act(() => useAgentStore.setState({ agents: { ...local, extra: { ...extra, projectId: 'elsewhere' } } }));
  expect(headers).toEqual([]);
  expect(bodies).toEqual([]);
  expect(list).toHaveBeenCalledTimes(1);
  expect(subscribe).toHaveBeenCalledTimes(1);
  const dispose = vi.spyOn(subscribe.mock.results[0].value, 'dispose');
  act(() => { store.getState().addView('agent', { x: 0, y: 600 }); });
  expect(screen.queryByTestId('canvas-agent-pick-extra')).toBeNull();
  const changed = { ...local['agent-2'], name: 'Updated', model: 'new', status: 'error' as const };
  act(() => useAgentStore.setState({ agents: { ...local, extra, 'agent-2': changed } }));
  expect(screen.getByTestId('canvas-agent-pick-extra')).toHaveTextContent('New agent');
  expect(store.getState().views[2].metadata).toMatchObject({ agentName: 'Updated', model: 'new' });
  expect(card(2).getByRole('img', { name: 'Error' })).toBeVisible();
  expect(list).toHaveBeenCalledTimes(2);
  act(() => useAgentStore.setState({
    agentDetailedStatus: { extra: { state: 'tool_error', message: 'Failed', timestamp: 1 } },
  }));
  expect(within(screen.getByTestId('canvas-agent-pick-extra')).getByRole('img', { name: 'Error' })).toBeVisible();
  expect(list).toHaveBeenCalledTimes(2);
  panel.unmount();
  expect(dispose).toHaveBeenCalledTimes(1);
});

it('tracks chat and paired status through the same API as the card changes target and scope', () => {
  const app = createAgentsAPI(createMockContext({ scope: 'app', projectId: undefined, projectPath: undefined }));
  const local: Agent = { id: 'a', projectId: 'p', name: 'Local', status: 'running', kind: 'durable', color: 'blue' };
  const remote = { ...local, id: 'remote||peer||b', projectId: 'remote||peer||p', name: 'Remote' };
  useAgentStore.setState({ agents: { a: local } });
  useRemoteProjectStore.setState({ remoteAgents: { [remote.id]: remote } });
  const { result, rerender } = renderHook(({ api, id }) => useCanvasAgents(api, data => {
    const agent = data.byId.get(id);
    return agent ? { name: agent.name, state: data.detail(id)?.state } : null;
  }), { initialProps: { api: app, id: local.id } });
  act(() => useChatStore.getState().applyEvent({
    v: 2, agentId: local.id, sessionId: 's', seq: 1, ts: 1, type: 'session_state', data: { state: 'waiting_input' },
  }));
  expect(result.current).toEqual({ name: 'Local', state: 'needs_permission' });
  rerender({ api: app, id: remote.id });
  expect(result.current).toEqual({ name: 'Remote', state: undefined });
  act(() => useRemoteProjectStore.setState({
    remoteAgentDetailedStatus: { [remote.id]: { state: 'tool_error', message: 'Failed', timestamp: 1 } },
  }));
  expect(result.current).toEqual({ name: 'Remote', state: 'tool_error' });
  rerender({ api: createAgentsAPI(createMockContext({ projectId: 'p' })), id: remote.id });
  expect(result.current).toBeNull();
  act(() => useRemoteProjectStore.setState({ remoteAgents: {} }));
  rerender({ api: app, id: remote.id });
  expect(result.current).toBeNull();
});

it('rechecks the first subscription, shares notifications and forgets the list on last unmount', () => {
  const { agents } = createMockAPI();
  const list: AgentInfo[] = [{ id: 'a', projectId: 'p', name: 'First', kind: 'durable', color: 'blue', status: 'sleeping' }];
  agents.list = () => list;
  const dispose = vi.fn();
  let notify!: () => void;
  agents.onAnyChange = vi.fn(callback => {
    notify = callback;
    if (list[0].name === 'First') list[0] = { ...list[0], name: 'Between render and subscribe' };
    return { dispose };
  });
  const useName = () => useCanvasAgents(agents, data => data.byId.get('a')?.name);
  const first = renderHook(useName);
  expect(first.result.current).toBe('Between render and subscribe');
  const second = renderHook(useName);
  expect(agents.onAnyChange).toHaveBeenCalledTimes(1);
  first.unmount();
  expect(dispose).not.toHaveBeenCalled();
  list[0] = { ...list[0], name: 'Updated' };
  act(() => notify());
  expect(second.result.current).toBe('Updated');
  second.unmount();
  expect(dispose).toHaveBeenCalledTimes(1);
  list[0] = { ...list[0], name: 'While closed' };
  expect(renderHook(useName).result.current).toBe('While closed');
  expect(agents.onAnyChange).toHaveBeenCalledTimes(2);
});
