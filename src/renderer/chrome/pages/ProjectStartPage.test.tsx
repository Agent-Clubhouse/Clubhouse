import { describe, it, expect, beforeEach, vi } from 'vitest';
import React from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

vi.mock('../../hooks/useModelOptions', () => ({
  useModelOptions: () => ({ options: [{ id: 'default', label: 'Default' }, { id: 'opus', label: 'Opus' }], loading: false }),
}));

import { ProjectStartPage } from './ProjectStartPage';
import { useAgentStore } from '../../stores/agentStore';
import { useQuickAgentStore } from '../../stores/quickAgentStore';
import { useOrchestratorStore } from '../../stores/orchestratorStore';
import { useUIStore } from '../../stores/uiStore';
import { useChromeStore } from '../chromeStore';
import { useGroupProjectsNavStore } from '../../features/group-projects/groupProjectsNavStore';
import type { Project } from '../../../shared/types';

const project = { id: 'p1', name: 'Clubhouse', path: '/tmp/ch' } as Project;
let spawnQuickAgent: ReturnType<typeof vi.fn>;
let spawnDurableAgent: ReturnType<typeof vi.fn>;

beforeEach(() => {
    window.clubhouse.agent.getDurableConfig = vi.fn(async (projectPath, id) => (await window.clubhouse.agent.listDurable(projectPath)).find((c: { id: string }) => c.id === id));
  spawnQuickAgent = vi.fn().mockResolvedValue('q-new');
  spawnDurableAgent = vi.fn().mockResolvedValue('a2');
  useAgentStore.setState({
    agents: {
      a1: { id: 'a1', projectId: 'p1', name: 'gallant-swift', kind: 'durable', status: 'running', color: 'blue' },
      a2: { id: 'a2', projectId: 'p1', name: 'sleepy-owl', kind: 'durable', status: 'sleeping', color: 'green' },
      b1: { id: 'b1', projectId: 'p2', name: 'other-owl', kind: 'durable', status: 'sleeping', color: 'green' },
    } as never,
    spawnQuickAgent,
    spawnDurableAgent,
  } as never);
  useOrchestratorStore.setState({ allOrchestrators: [{ id: 'claude-code', displayName: 'Claude Code' }] as never, enabled: ['claude-code'] });
  useQuickAgentStore.setState({
    completedAgents: {
      p1: [
        { id: 'q1', projectId: 'p1', name: 'fix-flaky', mission: 'Fix the flaky test', summary: 'Deflaked it', filesModified: ['a.ts'], exitCode: 0, completedAt: Date.now() - 5 * 60_000 },
        { id: 'q2', projectId: 'p1', name: 'triage', mission: 'Triage issues', summary: null, filesModified: [], exitCode: 1, completedAt: Date.now() },
      ],
    },
    selectedCompletedId: null,
  });
  useChromeStore.setState({ projectScopeId: 'p1' });
  useUIStore.setState({ explorerTab: 'agents' });
});

const type = (text: string) => fireEvent.change(screen.getByTestId('start-page-prompt'), { target: { value: text } });

describe('ProjectStartPage Group projects link (#3544)', () => {
  it('opens the hub as this project\'s view, with an All groups escape in the hub', () => {
    useGroupProjectsNavStore.setState({ route: { groupId: 'gp-x' }, view: { kind: 'all' }, query: '' });
    render(<ProjectStartPage project={project} />);
    fireEvent.click(screen.getByTestId('start-page-group-projects'));
    expect(useUIStore.getState().explorerTab).toBe('plugin:app:group-projects');
    expect(useGroupProjectsNavStore.getState()).toMatchObject({ route: null, view: { kind: 'project', projectId: 'p1' } });
    expect(screen.getByRole('button', { name: 'Group projects' })).toBeTruthy();
  });
});

describe('ProjectStartPage', () => {
  it('refuses a durable start before ordinary list recovery or spawn (#3686)', async () => {
    window.clubhouse.agent.listDurable = vi.fn().mockResolvedValue([{ id: 'a2', access: 'full_access' }]);
    window.clubhouse.agent.getDurableConfig = vi.fn().mockRejectedValue(new Error('Cannot verify the saved execution policy'));
    render(<ProjectStartPage project={project} />);
    fireEvent.change(screen.getByTestId('start-page-run-as'), { target: { value: 'a2' } });
    type('task');
    fireEvent.click(screen.getByTestId('start-page-start'));
    await waitFor(() => expect(window.clubhouse.agent.getDurableConfig).toHaveBeenCalledWith('/tmp/ch', 'a2', true));
    await waitFor(() => expect(screen.getByTestId('start-page-start')).not.toBeDisabled());
    expect(window.clubhouse.agent.listDurable).not.toHaveBeenCalled();
    expect(spawnDurableAgent).not.toHaveBeenCalled();
  });

  it('starts a quick agent at the project root and makes it the selection', async () => {
    render(<ProjectStartPage project={project} />);
    expect(screen.getByTestId('start-page')).toBeTruthy();
    expect((screen.getByTestId('start-page-start') as HTMLButtonElement).disabled).toBe(true);
    type('Fix the build');
    fireEvent.click(screen.getByTestId('start-page-start'));
    await waitFor(() => expect(spawnQuickAgent).toHaveBeenCalledWith('p1', '/tmp/ch', 'Fix the build', 'default', undefined, 'claude-code'));
    await waitFor(() => expect(useChromeStore.getState().projectScopeId).toBeNull());
  });

  it('keeps Start and its shortcut together when the row wraps', () => {
    render(<ProjectStartPage project={project} />);
    const group = screen.getByTestId('start-page-start-group');
    expect(group).toContainElement(screen.getByTestId('start-page-start'));
    expect(group).toHaveTextContent(/Enter\s*Start$/);
    expect(group).toHaveClass('whitespace-nowrap', 'flex-shrink-0');
  });

  it('submits with Cmd+Enter', async () => {
    render(<ProjectStartPage project={project} />);
    type('Fix the build');
    fireEvent.keyDown(screen.getByTestId('start-page-prompt'), { key: 'Enter', metaKey: true });
    await waitFor(() => expect(spawnQuickAgent).toHaveBeenCalled());
  });

  it('wakes a sleeping durable agent of this project with the prompt', async () => {
    const config = { id: 'a2', name: 'sleepy-owl', color: 'green', worktreePath: '/tmp/ch/.clubhouse/agents/sleepy-owl' };
    vi.spyOn(window.clubhouse.agent, 'listDurable').mockResolvedValue([config] as never);
    render(<ProjectStartPage project={project} />);
    const runAs = screen.getByTestId('start-page-run-as') as HTMLSelectElement;
    expect([...runAs.options].map((o) => o.textContent)).toEqual(['New quick agent', 'sleepy-owl']);
    fireEvent.change(runAs, { target: { value: 'a2' } });
    type('Pick up the review');
    expect(screen.getByTestId('start-page-start').textContent).toBe('Wake');
    fireEvent.click(screen.getByTestId('start-page-start'));
    await waitFor(() => expect(spawnDurableAgent).toHaveBeenCalledWith('p1', '/tmp/ch', config, false, 'Pick up the review'));
    expect(spawnQuickAgent).not.toHaveBeenCalled();
  });

  it('says so inline and keeps the prompt when starting fails before an agent exists', async () => {
    spawnQuickAgent.mockRejectedValueOnce(new Error('boom'));
    render(<ProjectStartPage project={project} />);
    type('Fix the build');
    fireEvent.click(screen.getByTestId('start-page-start'));
    await waitFor(() => expect(screen.getByTestId('start-page-error')).toBeTruthy());
    expect((screen.getByTestId('start-page-start') as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByTestId('start-page-prompt') as HTMLTextAreaElement).value).toBe('Fix the build');
    expect(useChromeStore.getState().projectScopeId).toBe('p1');
    type('Fix the build again');
    expect(screen.queryByTestId('start-page-error')).toBeNull();
  });

  it('says so inline when the durable agent to wake is gone', async () => {
    vi.spyOn(window.clubhouse.agent, 'listDurable').mockResolvedValue([] as never);
    render(<ProjectStartPage project={project} />);
    fireEvent.change(screen.getByTestId('start-page-run-as'), { target: { value: 'a2' } });
    type('Pick up the review');
    fireEvent.click(screen.getByTestId('start-page-start'));
    await waitFor(() => expect(screen.getByTestId('start-page-error')).toBeTruthy());
    expect(spawnDurableAgent).not.toHaveBeenCalled();
  });

  it('leaves focus where it was when opened', () => {
    render(<ProjectStartPage project={project} />);
    expect(document.activeElement).not.toBe(screen.getByTestId('start-page-prompt'));
  });

  it('lists finished quick agents to open, dismiss or clear', () => {
    render(<ProjectStartPage project={project} />);
    expect(screen.getByTestId('start-page-finished').textContent).toContain('Finished, waiting on you');
    expect(screen.getByTestId('start-page-finished-q1').textContent).toContain('Deflaked it');
    expect(screen.getByTestId('start-page-finished-q2').textContent).toContain('Exited with code 1');

    fireEvent.click(screen.getByTestId('start-page-finished-q1'));
    expect(useQuickAgentStore.getState().selectedCompletedId).toBe('q1');
    expect(useChromeStore.getState().projectScopeId).toBeNull();

    fireEvent.click(screen.getByLabelText('Dismiss triage'));
    expect(useQuickAgentStore.getState().completedAgents.p1.map((c) => c.id)).toEqual(['q1']);
    fireEvent.click(screen.getByText('Clear all'));
    expect(screen.queryByTestId('start-page-finished')).toBeNull();
  });

  it('shows a finished quick agent\'s markdown summary as plain text (#2092)', () => {
    const q1 = useQuickAgentStore.getState().completedAgents.p1[0];
    useQuickAgentStore.setState({ completedAgents: { p1: [{ ...q1, summary: '**Deflaked** the `retry` test' }] } });
    render(<ProjectStartPage project={project} />);
    const card = screen.getByTestId('start-page-finished-q1');
    expect(card.textContent).toContain('Deflaked the retry test');
    expect(card.textContent).not.toContain('**');
  });

  it('links to the project settings', () => {
    render(<ProjectStartPage project={project} />);
    fireEvent.click(screen.getByTestId('start-page-settings'));
    expect(useUIStore.getState()).toMatchObject({ explorerTab: 'settings', settingsContext: 'p1', settingsSubPage: 'project' });
  });
});
