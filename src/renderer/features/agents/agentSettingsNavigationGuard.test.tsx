/**
 * Unsaved agent settings edits are asked about before ANY navigation unmounts
 * the pane (#4509). The check lives in the store actions, so these drive the
 * real stores and the real leave dialog, not each call site.
 */
import { useEffect } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent } from '../../../shared/types';
import { useChromeFlagStore } from '../../chrome/chromeFlag';
import { useChromeStore } from '../../chrome/chromeStore';
import { useChromeScope } from '../../chrome/scope';
import { useAgentStore } from '../../stores/agentStore';
import { useQuickAgentStore } from '../../stores/quickAgentStore';
import { useProjectStore } from '../../stores/projectStore';
import { useUIStore } from '../../stores/uiStore';
import { useAgentSettingsPages, requestLeaveAgentSettings } from './agentSettingsPages';
import { LeaveSettingsDialog } from './settings/LeaveSettingsDialog';

function agent(id: string, projectId = 'p1'): Agent {
  return { id, projectId, name: id, kind: 'durable', status: 'sleeping', color: 'indigo' } as Agent;
}

const TITLE = 'Leave with unsaved changes?';

function Harness() {
  const dirtyPages = useAgentSettingsPages((s) => s.dirtyPages);
  return <LeaveSettingsDialog dirtyPages={dirtyPages} />;
}

function dirty() {
  act(() => useAgentSettingsPages.getState().setDirtyPages(['instructions']));
}

function settingsOpenOn(id: string) {
  act(() => useAgentStore.getState().openAgentSettings(id));
}

const agents = () => useAgentStore.getState();

describe('agent settings navigation guard (#4509)', () => {
  beforeEach(() => {
    useAgentSettingsPages.getState().reset();
    useAgentStore.setState({
      agents: { a1: agent('a1'), a2: agent('a2'), b1: agent('b1', 'p2') },
      activeAgentId: null,
      agentSettingsOpenFor: null,
      projectActiveAgent: {},
    });
    useProjectStore.setState({
      projects: [
        { id: 'p1', name: 'p1', path: '/p1' },
        { id: 'p2', name: 'p2', path: '/p2' },
      ] as never,
      activeProjectId: 'p1',
      gitStatus: { p1: true, p2: true },
    });
    useUIStore.setState({ explorerTab: 'agents', previousExplorerTab: null, projectExplorerTab: {}, dispatcherOpen: false, activeHostId: null });
    useChromeFlagStore.setState({ enabled: true });
    useChromeStore.setState({ projectScopeId: null, newAgent: null });
    useQuickAgentStore.setState({ selectedCompletedId: null });
    render(<Harness />);
  });
  afterEach(() => {
    cleanup();
    useAgentSettingsPages.getState().reset();
  });

  const dialogShown = () => screen.queryByText(TITLE) !== null;
  const leave = () => fireEvent.click(screen.getByText('Leave'));
  const cancel = () => fireEvent.click(screen.getByTestId('confirm-destructive-cancel'));

  describe('with unsaved edits', () => {
    beforeEach(() => {
      settingsOpenOn('a1');
      dirty();
    });

    it('asks before switching the active agent; Cancel keeps the pane, Leave switches', () => {
      act(() => agents().setActiveAgent('a2', 'p1'));
      expect(dialogShown()).toBe(true);
      expect(agents().activeAgentId).toBe('a1');
      expect(agents().agentSettingsOpenFor).toBe('a1');

      cancel();
      expect(dialogShown()).toBe(false);
      expect(agents().activeAgentId).toBe('a1');
      expect(agents().agentSettingsOpenFor).toBe('a1');
      expect(useAgentSettingsPages.getState().dirtyPages).toEqual(['instructions']);

      act(() => agents().setActiveAgent('a2', 'p1'));
      act(() => leave());
      expect(dialogShown()).toBe(false);
      expect(agents().activeAgentId).toBe('a2');
      expect(agents().agentSettingsOpenFor).toBeNull();
      expect(agents().projectActiveAgent.p1).toBe('a2');
    });

    it('asks before switching the explorer tab; Cancel keeps the tab, Leave switches', () => {
      act(() => useUIStore.getState().setExplorerTab('canvas', 'p1'));
      expect(dialogShown()).toBe(true);
      expect(useUIStore.getState().explorerTab).toBe('agents');

      cancel();
      expect(useUIStore.getState().explorerTab).toBe('agents');
      expect(agents().agentSettingsOpenFor).toBe('a1');

      act(() => useUIStore.getState().setExplorerTab('canvas', 'p1'));
      act(() => leave());
      expect(useUIStore.getState().explorerTab).toBe('canvas');
      expect(useUIStore.getState().projectExplorerTab.p1).toBe('canvas');
      expect(agents().agentSettingsOpenFor).toBeNull();
    });

    it('asks before the app menu / shortcuts open Settings', () => {
      act(() => useUIStore.getState().setExplorerTab('settings'));
      expect(dialogShown()).toBe(true);
      expect(useUIStore.getState().explorerTab).toBe('agents');
      cancel();
      act(() => useUIStore.getState().toggleSettings());
      expect(dialogShown()).toBe(true);
      expect(useUIStore.getState().explorerTab).toBe('agents');
      act(() => leave());
      expect(useUIStore.getState().explorerTab).toBe('settings');
    });

    it('asks before restoring a project agent; Cancel keeps it, Leave restores', () => {
      useAgentStore.setState({ projectActiveAgent: { p1: 'a2' } });
      act(() => agents().restoreProjectAgent('p1'));
      expect(dialogShown()).toBe(true);
      expect(agents().activeAgentId).toBe('a1');

      cancel();
      expect(agents().activeAgentId).toBe('a1');
      expect(agents().agentSettingsOpenFor).toBe('a1');

      act(() => agents().restoreProjectAgent('p1'));
      act(() => leave());
      expect(agents().activeAgentId).toBe('a2');
      expect(agents().agentSettingsOpenFor).toBeNull();
    });

    it('holds a whole project switch (project, tab and agent) behind one prompt and runs it in order on Leave', () => {
      useAgentStore.setState({ projectActiveAgent: { p2: 'b1' } });
      act(() => {
        useProjectStore.getState().setActiveProject('p2');
        useUIStore.getState().restoreProjectView('p2');
        useUIStore.getState().setExplorerTab('canvas', 'p2');
        agents().restoreProjectAgent('p2');
      });
      expect(dialogShown()).toBe(true);
      expect(useProjectStore.getState().activeProjectId).toBe('p1');
      expect(agents().activeAgentId).toBe('a1');

      cancel();
      expect(useProjectStore.getState().activeProjectId).toBe('p1');
      expect(agents().agentSettingsOpenFor).toBe('a1');

      act(() => {
        useProjectStore.getState().setActiveProject('p2');
        agents().restoreProjectAgent('p2');
      });
      act(() => leave());
      expect(dialogShown()).toBe(false);
      expect(useProjectStore.getState().activeProjectId).toBe('p2');
      expect(agents().activeAgentId).toBe('b1');
      expect(agents().agentSettingsOpenFor).toBeNull();
    });

    it('asks before closing settings or opening another agent\'s settings', () => {
      act(() => agents().closeAgentSettings());
      expect(dialogShown()).toBe(true);
      expect(agents().agentSettingsOpenFor).toBe('a1');
      cancel();
      act(() => agents().openAgentSettings('a2'));
      expect(dialogShown()).toBe(true);
      expect(agents().agentSettingsOpenFor).toBe('a1');
      act(() => leave());
      expect(agents().agentSettingsOpenFor).toBe('a2');
      expect(agents().activeAgentId).toBe('a2');
    });

    it('still asks once through requestLeaveAgentSettings and runs what follows on Leave', () => {
      const next = vi.fn();
      act(() => requestLeaveAgentSettings(next));
      expect(dialogShown()).toBe(true);
      expect(next).not.toHaveBeenCalled();
      act(() => leave());
      expect(next).toHaveBeenCalledTimes(1);
      expect(agents().agentSettingsOpenFor).toBeNull();
    });

    it('does not ask when the navigation leaves the pane where it is', () => {
      act(() => {
        useUIStore.getState().setExplorerTab('agents', 'p1');
        useProjectStore.getState().setActiveProject('p1');
        agents().openAgentSettings('a1');
      });
      expect(dialogShown()).toBe(false);
      expect(agents().agentSettingsOpenFor).toBe('a1');
    });

    it('closes the pane without a prompt when the agent whose settings are open is removed', () => {
      act(() => agents().removeAgent('a1'));
      expect(dialogShown()).toBe(false);
      expect(agents().agents.a1).toBeUndefined();
      expect(agents().activeAgentId).not.toBe('a1');
    });
  });

  describe('navigation made of several store calls (#5329 review)', () => {
    beforeEach(() => {
      settingsOpenOn('a1');
      dirty();
    });

    function notification(projectId: string, agentId: string) {
      useProjectStore.getState().setActiveProject(projectId);
      useUIStore.getState().setExplorerTab('agents', projectId);
      useAgentStore.getState().setActiveAgent(agentId, projectId);
    }

    it('keeps request order when a later request is a no-op against the current state', () => {
      act(() => { notification('p2', 'b1'); notification('p1', 'a2'); });
      expect(dialogShown()).toBe(true);
      act(() => leave());
      expect(agents().activeAgentId).toBe('a2');
      expect(useProjectStore.getState().activeProjectId).toBe('p1');
    });

    it('still runs a no-op at once when nothing is queued', () => {
      act(() => {
        useProjectStore.getState().setActiveProject('p1');
        useUIStore.getState().setExplorerTab('agents', 'p1');
      });
      expect(dialogShown()).toBe(false);
      expect(useUIStore.getState().projectExplorerTab.p1).toBe('agents');
    });

    it('holds the project scope change behind the prompt, so the pane and its prompt stay (project header click)', () => {
      function SettingsPane() {
        useEffect(() => () => useAgentSettingsPages.getState().setDirtyPages([]), []);
        return <LeaveSettingsDialog dirtyPages={['instructions']} />;
      }
      function ScopedRoute() {
        const scope = useChromeScope('p1');
        return scope?.kind === 'project' ? <div data-testid="project-home" /> : <SettingsPane />;
      }
      cleanup();
      render(<ScopedRoute />);
      act(() => {
        useProjectStore.getState().setActiveProject('p1');
        agents().setActiveAgent(null, 'p1');
        useChromeStore.getState().setProjectScope('p1');
      });
      expect(screen.queryByTestId('project-home')).toBeNull();
      expect(dialogShown()).toBe(true);

      act(() => cancel());
      expect(useChromeStore.getState().projectScopeId).toBeNull();
      expect(agents().agentSettingsOpenFor).toBe('a1');

      act(() => {
        agents().setActiveAgent(null, 'p1');
        useChromeStore.getState().setProjectScope('p1');
      });
      act(() => leave());
      expect(useChromeStore.getState().projectScopeId).toBe('p1');
      expect(agents().activeAgentId).toBeNull();
    });

    it('asks before the Dispatcher view, the New agent page or a finished quick agent replaces the pane', () => {
      act(() => useUIStore.getState().setDispatcherOpen(true));
      expect(dialogShown()).toBe(true);
      expect(useUIStore.getState().dispatcherOpen).toBe(false);
      cancel();

      act(() => useChromeStore.getState().openNewAgent('durable', 'p1'));
      expect(dialogShown()).toBe(true);
      expect(useChromeStore.getState().newAgent).toBeNull();
      cancel();

      act(() => useQuickAgentStore.getState().selectCompleted('done-1'));
      expect(dialogShown()).toBe(true);
      expect(useQuickAgentStore.getState().selectedCompletedId).toBeNull();
      act(() => leave());
      expect(useQuickAgentStore.getState().selectedCompletedId).toBe('done-1');
    });

    it('drops the queued navigation when the dialog goes away (the agent was removed)', () => {
      act(() => agents().setActiveAgent('a2', 'p1'));
      expect(useAgentSettingsPages.getState().pendingLeave).not.toBeNull();
      cleanup();
      expect(useAgentSettingsPages.getState().pendingLeave).toBeNull();
    });

    it('runs the queued navigation when a save empties the dirty pages before the question is answered', () => {
      act(() => agents().setActiveAgent('a2', 'p1'));
      expect(dialogShown()).toBe(true);
      // The in-flight save finishes and the pane reports nothing unsaved.
      act(() => useAgentSettingsPages.getState().setDirtyPages([]));
      expect(dialogShown()).toBe(false);
      expect(useAgentSettingsPages.getState().pendingLeave).toBeNull();
      expect(agents().activeAgentId).toBe('a2');
      expect(agents().agentSettingsOpenFor).toBeNull();
    });

    it('drops the queued navigation when the settings owner unmounts (releaseDirtyPages)', () => {
      act(() => agents().setActiveAgent('a2', 'p1'));
      expect(useAgentSettingsPages.getState().pendingLeave).not.toBeNull();
      act(() => useAgentSettingsPages.getState().releaseDirtyPages());
      expect(useAgentSettingsPages.getState().pendingLeave).toBeNull();
      expect(useAgentSettingsPages.getState().dirtyPages).toEqual([]);
      expect(agents().activeAgentId).toBe('a1');
    });
  });

  describe('without unsaved edits', () => {
    beforeEach(() => settingsOpenOn('a1'));

    it('navigates immediately and never shows the dialog', () => {
      act(() => agents().setActiveAgent('a2', 'p1'));
      expect(agents().activeAgentId).toBe('a2');
      expect(agents().agentSettingsOpenFor).toBeNull();

      settingsOpenOn('a1');
      act(() => useUIStore.getState().setExplorerTab('canvas', 'p1'));
      expect(useUIStore.getState().explorerTab).toBe('canvas');

      settingsOpenOn('a1');
      useUIStore.setState({ explorerTab: 'agents' });
      act(() => {
        useProjectStore.getState().setActiveProject('p2');
        agents().restoreProjectAgent('p2');
      });
      expect(useProjectStore.getState().activeProjectId).toBe('p2');
      expect(agents().activeAgentId).toBeNull();
      expect(dialogShown()).toBe(false);
    });
  });

  it('does not ask when settings are closed, whatever the dirty list says', () => {
    dirty();
    act(() => agents().setActiveAgent('a2', 'p1'));
    expect(dialogShown()).toBe(false);
    expect(agents().activeAgentId).toBe('a2');
  });
});
