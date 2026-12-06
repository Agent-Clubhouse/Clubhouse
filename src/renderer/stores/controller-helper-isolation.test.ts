import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableAgentConfig } from '../../shared/types';
import { useAgentStore } from './agentStore';

describe('controller helper negative UI isolation (#4749 PR 1)', () => {
  beforeEach(() => {
    useAgentStore.setState({
      agents: {},
      activeAgentId: null,
      agentDetailedStatus: {},
    });
  });

  it('agentStore.loadDurableAgents filters out controllerHelper records so project sidebars, canvas and command palette never see them', async () => {
    const regular: DurableAgentConfig = {
      id: 'durable_regular',
      name: 'regular-agent',
      color: 'indigo',
      createdAt: '2026-12-01T00:00:00.000Z',
    };
    const controllerHelper: DurableAgentConfig = {
      id: 'durable_ctrl_helper',
      name: 'ctrl-helper',
      color: 'cyan',
      createdAt: '2026-12-01T00:00:01.000Z',
      parentAgentId: 'controller_1',
      controllerHelper: true,
    };

    window.clubhouse.agent.listDurable = vi.fn().mockResolvedValue([regular, controllerHelper]);
    window.clubhouse.agent.getRunningStatuses = vi.fn().mockResolvedValue([]);

    await useAgentStore.getState().loadDurableAgents('proj_1', '/tmp/proj-1');

    const loadedIds = Object.keys(useAgentStore.getState().agents);
    expect(loadedIds).toEqual(['durable_regular']);
    expect(useAgentStore.getState().agents['durable_ctrl_helper']).toBeUndefined();
  });
});
