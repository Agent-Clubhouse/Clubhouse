import { describe, it, expect, beforeEach, vi } from 'vitest';
import React from 'react';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { FirstRun } from './FirstRun';
import { useProjectStore } from '../../stores/projectStore';
import { useOrchestratorStore } from '../../stores/orchestratorStore';
import { useUIStore } from '../../stores/uiStore';

let pickAndAddProject: ReturnType<typeof vi.fn>;
let addProject: ReturnType<typeof vi.fn>;

beforeEach(() => {
  pickAndAddProject = vi.fn().mockResolvedValue(null);
  addProject = vi.fn().mockResolvedValue({ id: 'p1' });
  useProjectStore.setState({ projects: [], pickAndAddProject, addProject } as never);
  useOrchestratorStore.setState({
    allOrchestrators: [
      { id: 'claude-code', displayName: 'Claude Code' },
      { id: 'copilot-cli', displayName: 'GitHub Copilot' },
    ] as never,
    availability: {},
  });
  window.clubhouse.agent.checkOrchestrator = vi.fn(async (_path?: string, id?: string) => ({ available: id === 'claude-code' }));
});

describe('FirstRun', () => {
  it('welcomes, with three steps and the folder picker in step one', () => {
    render(<FirstRun />);
    const page = screen.getByTestId('first-run');
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Welcome to Clubhouse');
    const steps = within(page).getAllByRole('listitem').filter((li) => li.querySelector('h2'));
    expect(steps.map((s) => s.querySelector('h2')!.textContent)).toEqual(['Add a project', 'Start an agent', 'Review its changes']);
    expect(within(steps[0]).getByTestId('first-run-choose')).toBeTruthy();
    fireEvent.click(screen.getByTestId('first-run-choose'));
    expect(pickAndAddProject).toHaveBeenCalled();
    expect(page.textContent).not.toMatch(/Issues|experience/i);
  });

  it('shows which agent CLIs are installed, with an install link for the rest', async () => {
    render(<FirstRun />);
    const clis = screen.getByTestId('first-run-clis');
    await waitFor(() => expect(clis.textContent).toContain('Claude Codefound'));
    expect(within(clis).getByRole('button', { name: 'Install' })).toBeTruthy();
    expect(window.clubhouse.agent.checkOrchestrator).toHaveBeenCalledWith(undefined, 'copilot-cli');
  });

  it('calls no CLI missing while its check is still running (#5444)', () => {
    window.clubhouse.agent.checkOrchestrator = vi.fn(() => new Promise<never>(() => {}));
    render(<FirstRun />);
    const clis = screen.getByTestId('first-run-clis');
    expect(within(clis).getAllByText('checking')).toHaveLength(2);
    expect(within(clis).queryByRole('button', { name: 'Install' })).toBeNull();
    expect(clis.textContent).not.toContain('not found');
  });

  it('links a missing Antigravity CLI to the install page named by its descriptor (#3801)', async () => {
    useOrchestratorStore.setState({
      allOrchestrators: [
        { id: 'claude-code', displayName: 'Claude Code' },
        { id: 'antigravity-cli', displayName: 'Antigravity CLI' },
      ] as never,
      availability: {},
    });
    window.clubhouse.app.openExternalUrl = vi.fn().mockResolvedValue(undefined);
    render(<FirstRun />);
    const clis = screen.getByTestId('first-run-clis');
    await waitFor(() => expect(clis.textContent).toContain('Antigravity CLI'));
    const row = within(clis).getAllByRole('listitem').find((li) => li.textContent?.includes('Antigravity CLI'))!;
    await waitFor(() => expect(within(row).getByRole('button', { name: 'Install' })).toBeTruthy());
    fireEvent.click(within(row).getByRole('button', { name: 'Install' }));
    expect(window.clubhouse.app.openExternalUrl).toHaveBeenCalledWith('https://antigravity.google/docs/getting-started/');
    expect(window.clubhouse.agent.checkOrchestrator).toHaveBeenCalledWith(undefined, 'antigravity-cli');
  });

  it('shows the three provider mascots, awake, above the title', () => {
    render(<FirstRun />);
    const mascots = screen.getByTestId('first-run-mascots');
    expect(mascots.querySelectorAll('svg')).toHaveLength(3);
    expect(mascots.textContent).not.toContain('z');
    expect(mascots.compareDocumentPosition(screen.getByRole('heading', { level: 1 })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("leads each CLI with its mascot, dimmed when it isn't installed", async () => {
    render(<FirstRun />);
    const clis = screen.getByTestId('first-run-clis');
    await waitFor(() => expect(clis.textContent).toContain('found'));
    const rows = within(clis).getAllByRole('listitem');
    expect(rows.map((r) => r.querySelectorAll('[data-testid="agent-mascot"]').length)).toEqual([1, 1]);
    expect(rows[0].querySelector('.opacity-45')).toBeNull();
    expect(rows[1].querySelector('.opacity-45')).not.toBeNull();
  });

  it('offers Annex with Preview off and opens Annex control, since Annex is stable (#2811)', () => {
    window.clubhouse.app.isPreviewEligible = vi.fn().mockResolvedValue(false);
    const toggleSettings = vi.fn();
    useUIStore.setState({ explorerTab: 'agents', toggleSettings } as never);
    render(<FirstRun />);
    fireEvent.click(screen.getByTestId('first-run-annex'));
    expect(useUIStore.getState()).toMatchObject({ settingsContext: 'app', settingsSubPage: 'annex-control' });
    expect(toggleSettings).toHaveBeenCalled();
  });

  it('adds a dropped folder', () => {
    vi.spyOn(window.clubhouse, 'getPathForFile').mockReturnValue('/Users/me/src/site');
    render(<FirstRun />);
    const file = new File([], 'site');
    fireEvent.drop(screen.getByTestId('first-run'), { dataTransfer: { files: [file], types: ['Files'] } });
    expect(addProject).toHaveBeenCalledWith('/Users/me/src/site');
  });
});
