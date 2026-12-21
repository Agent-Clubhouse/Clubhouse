import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { getCommandActions } from './command-actions';
import { useChromeFlagStore } from '../../chrome/chromeFlag';
import { useAgentPanelStore, panelScopeKey } from '../../chrome/agentPanelStore';
import { useUIStore } from '../../stores/uiStore';
import { useProjectStore } from '../../stores/projectStore';
import { useAgentStore } from '../../stores/agentStore';

/** ⌘1–5 and ⌥⌘1–9 in the new shell (docs/chrome-redesign-spec.md §5.3), against the real stores. */

const run = (id: string) => getCommandActions().find((a) => a.id === id)!.execute();
const agent = (id: string, kind: string, status = 'running') => ({ id, projectId: 'p1', name: id, kind, status, color: 'blue' });

beforeEach(() => {
  useChromeFlagStore.setState({ enabled: true });
  useProjectStore.setState({ projects: [{ id: 'p1', name: 'A', path: '/a' }] as never, activeProjectId: 'p1' });
  useUIStore.setState({ explorerTab: 'agents', projectExplorerTab: {} });
  useAgentStore.setState({
    agents: {
      s1: agent('s1', 'durable', 'sleeping'),
      q1: agent('q1', 'quick'),
      d1: agent('d1', 'durable'),
      d2: agent('d2', 'durable'),
    } as never,
    activeAgentId: null,
  });
});

afterEach(() => useChromeFlagStore.setState({ enabled: false }));

describe('new-shell shortcut actions', () => {
  it('retires tab-N and registers fixed panel slots and toggle', () => {
    const scope = { hostId: 'local', projectId: 'p1', agentId: 'd1' };
    useAgentPanelStore.setState({ panels: {}, activeScope: scope });
    expect(getCommandActions().filter(a => a.id.startsWith('tab-'))).toHaveLength(0);
    run('panel-surface-4');
    expect(useAgentPanelStore.getState().panels[panelScopeKey(scope)]).toMatchObject({ open: true, surface: 'browser' });
    run('panel-surface-5');
    expect(useAgentPanelStore.getState().panels[panelScopeKey(scope)]).toMatchObject({ open: true, surface: 'artifacts' });
    run('toggle-agent-panel');
    expect(useAgentPanelStore.getState().panels[panelScopeKey(scope)].open).toBe(false);
    useAgentPanelStore.getState().setActiveScope(null);
    expect(getCommandActions().some(a => a.id === 'panel-surface-1')).toBe(false);
    expect(useAgentPanelStore.getState().panels[panelScopeKey(scope)].surface).toBe('artifacts');
  });

  it('keeps Dispatcher Browser and Artifacts in fixed slots and ignores forbidden surfaces', () => {
    const scope = { hostId: 'local', projectId: 'dispatcher', agentId: 'chat', allowedSurfaces: ['browser', 'artifacts'] as const };
    useAgentPanelStore.setState({ panels: {}, activeScope: scope });
    expect(getCommandActions().filter(action => action.id.startsWith('panel-surface-')).map(action => action.id))
      .toEqual(['panel-surface-4', 'panel-surface-5']);
    run('panel-surface-4');
    run('panel-surface-4');
    expect(useAgentPanelStore.getState().panels[panelScopeKey(scope)]).toMatchObject({ open: false, surface: 'browser' });
  });

  it('switch-agent-N counts the sidebar rows: awake durable, quick, then sleeping', () => {
    run('switch-agent-1');
    expect(useAgentStore.getState().activeAgentId).toBe('d1');
    run('switch-agent-3');
    expect(useAgentStore.getState().activeAgentId).toBe('q1');
    run('switch-agent-4');
    expect(useAgentStore.getState().activeAgentId).toBe('s1');
    useAgentStore.setState({ activeAgentId: null });
    run('switch-agent-5');
    expect(useAgentStore.getState().activeAgentId).toBeNull();
  });

  it('switch-agent-N keeps counting durable agents only in the legacy shell', () => {
    useChromeFlagStore.setState({ enabled: false });
    run('switch-agent-1');
    expect(useAgentStore.getState().activeAgentId).toBe('s1');
    run('switch-agent-3');
    expect(useAgentStore.getState().activeAgentId).toBe('d2');
  });
});
