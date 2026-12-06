import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook } from '@testing-library/react';
import type { DurableAgentConfig } from '../../shared/types';
import { groupProjectAgents } from '../chrome/sidebar/treeModel';
import { useCommandSource } from '../features/command-palette/use-command-source';
import { refreshDispatcherDebugHelpers, useDispatcherDebugStore } from '../features/dispatcher/dispatcherDebug';
import { useAgentStore } from './agentStore';
import { useProjectStore } from './projectStore';

describe('controller helper and scribe negative UI isolation (#4749, #4757)', () => {
  beforeEach(() => {
    useAgentStore.setState({
      agents: {},
      activeAgentId: null,
      agentDetailedStatus: {},
    });
    useProjectStore.setState({
      projects: [{ id: 'proj_1', name: 'App', path: '/tmp/proj-1' }] as never,
      activeProjectId: 'proj_1',
    });
    useDispatcherDebugStore.setState({
      on: false,
      workOpen: false,
      debugTarget: null,
      helpers: [],
      scribes: [],
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    useDispatcherDebugStore.setState({
      on: false,
      workOpen: false,
      debugTarget: null,
      helpers: [],
      scribes: [],
    });
  });

  it('agentStore.loadDurableAgents filters out controllerHelper and scribe records whether debug is off or on', async () => {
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
    const scribeHelper: DurableAgentConfig = {
      id: 'durable_scribe_pass',
      name: 'scribe-watch-p1',
      color: 'cyan',
      createdAt: '2026-12-01T00:00:02.000Z',
      parentAgentId: 'controller_1',
      controllerHelper: true,
      scribe: true,
    };

    window.clubhouse.agent.listDurable = vi.fn().mockResolvedValue([regular, controllerHelper, scribeHelper]);
    window.clubhouse.agent.getRunningStatuses = vi.fn().mockResolvedValue([]);

    // Debug off
    await useAgentStore.getState().loadDurableAgents('proj_1', '/tmp/proj-1');
    expect(Object.keys(useAgentStore.getState().agents)).toEqual(['durable_regular']);

    // Debug on + debug helpers & scribes loaded into useDispatcherDebugStore
    vi.spyOn(window.clubhouse.dispatcher.inspector, 'helpers').mockResolvedValue({
      helpers: [{
        agentId: 'durable_ctrl_helper',
        name: 'ctrl-helper',
        status: 'running',
        provider: 'claude-code',
        model: 'sonnet',
        effort: null,
        createdAt: '2026-12-01T00:00:01.000Z',
        startedAt: 1000,
      }],
      scribes: [{
        scribeId: 'watch',
        title: 'Watch',
        status: 'active',
        running: true,
        activeHelperAgentId: 'durable_scribe_pass',
        latestHelperAgentId: 'durable_scribe_pass',
        provider: 'codex-cli',
        model: 'gpt-5-mini',
        effort: null,
        expiresAt: null,
        createdAt: 1000,
        updatedAt: 2000,
        lastPass: 1,
        lastPassAt: 1500,
        cursor: 5,
        brief: 'Watch agents.',
        goals: [],
        workingNotes: null,
        rawEventCount: 5,
        episodeCount: 1,
        openFindingsCount: 0,
        spend: { inputTokens: null, cachedInputTokens: null, cacheWriteTokens: null, outputTokens: null, reasoningTokens: null, turns: 1 },
      }],
    });
    useDispatcherDebugStore.setState({ on: true });
    await refreshDispatcherDebugHelpers();
    await useAgentStore.getState().loadDurableAgents('proj_1', '/tmp/proj-1');

    // Debug store holds them, but agentStore, regular project sidebars, canvas sources, and command palette never see them.
    expect(useDispatcherDebugStore.getState().helpers).toHaveLength(1);
    expect(useDispatcherDebugStore.getState().scribes).toHaveLength(1);

    const storeAgents = useAgentStore.getState().agents;
    expect(Object.keys(storeAgents)).toEqual(['durable_regular']);
    expect(storeAgents['durable_ctrl_helper']).toBeUndefined();
    expect(storeAgents['durable_scribe_pass']).toBeUndefined();

    const grouped = groupProjectAgents(Object.values(storeAgents).filter((a) => a.projectId === 'proj_1'));
    expect([...grouped.durable, ...grouped.sleeping, ...grouped.quick].map((a) => a.id)).toEqual(['durable_regular']);

    const { result } = renderHook(() => useCommandSource());
    const labels = result.current.map((item) => item.label);
    expect(labels).not.toContain('ctrl-helper');
    expect(labels).not.toContain('scribe-watch-p1');
    expect(labels).not.toContain('Watch');
  });
});
