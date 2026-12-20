import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent, GitInfo, Project } from '../../shared/types';
import { useAgentStore } from '../stores/agentStore';
import { useProjectStore } from '../stores/projectStore';
import { useRemoteProjectStore } from '../stores/remoteProjectStore';
import { useAnnexClientStore } from '../stores/annexClientStore';
import { AgentPanelShell } from './AgentPanelShell';
import { panelScopeKey, useAgentPanelStore } from './agentPanelStore';

vi.mock('./AgentPanelFilesSurface', () => ({ AgentPanelFilesSurface: () => <div>Shared files</div> }));
const scope = { hostId: 'local', projectId: 'project', agentId: 'agent' };
const agent = { id: 'agent', projectId: 'project', kind: 'durable', worktreePath: '/work/agent' } as Agent;
const file = { path: 'branch.ts', status: 'modified' as const, additions: 1, deletions: 1, binary: false };
const info = { hasGit: true, branch: 'feature', status: [{ path: 'working.ts', status: 'M', staged: false }] } as GitInfo;
const choose = (value: string) => fireEvent.change(screen.getByRole('combobox', { name: /^Changes scope$/ }), { target: { value } });

beforeEach(() => {
  localStorage.clear();
  useAgentPanelStore.setState({ panels: {}, activeScope: null });
  useAgentStore.setState({ agents: { agent }, activeAgentId: 'agent' });
  useProjectStore.setState({ projects: [{ id: 'project', name: 'Project', path: '/work' } as Project] });
  useRemoteProjectStore.setState({ remoteAgents: {}, satelliteProjects: {} });
  useAnnexClientStore.setState({ satellites: [] });
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(1000);
  vi.spyOn(window.clubhouse.chat, 'onEvent').mockReturnValue(() => {});
  vi.spyOn(window.clubhouse.agent, 'onHookEvent').mockReturnValue(() => {});
  vi.spyOn(window.clubhouse.annexClient, 'onSatelliteEvent').mockReturnValue(() => {});
  vi.spyOn(window.clubhouse.git, 'info').mockResolvedValue(info);
  vi.spyOn(window.clubhouse.git, 'diff').mockResolvedValue({ original: 'old', modified: 'new' });
  vi.spyOn(window.clubhouse.git, 'branchChanges').mockResolvedValue({ available: true, base: 'main', files: [file] });
  vi.spyOn(window.clubhouse.git, 'branchFilePatch').mockResolvedValue({ patch: '@@ -1 +1 @@\n-old\n+new' });
  vi.spyOn(window.clubhouse.chat, 'listCheckpoints').mockResolvedValue([]);
  vi.spyOn(window.clubhouse.chat, 'getChanges').mockResolvedValue({ available: true, files: [{ ...file, path: 'turn.ts' }], patch: '@@ -1 +1 @@\n-old\n+new' });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); vi.useRealTimers(); });

describe('agent panel Changes host', () => {
  it('switches Uncommitted, Branch and Last turn with shared Git rows and an honest missing-baseline explanation', async () => {
    useAgentPanelStore.getState().toggle(scope, 'changes');
    render(<AgentPanelShell scope={scope}><div>Chat</div></AgentPanelShell>);
    expect(screen.getByRole('combobox', { name: /^Changes scope$/ })).toHaveValue('uncommitted');
    await screen.findByText('working.ts');
    fireEvent.click(screen.getByTestId('changes-file-row'));
    await waitFor(() => expect(window.clubhouse.git.diff).toHaveBeenCalledWith('/work/agent', 'working.ts', false, 'HEAD'));
    choose('branch');
    await screen.findByText('branch.ts');
    expect(window.clubhouse.git.branchChanges).toHaveBeenCalledWith('/work/agent', undefined);
    fireEvent.click(screen.getByTestId('changes-file-row'));
    await waitFor(() => expect(window.clubhouse.git.branchFilePatch).toHaveBeenCalledWith('/work/agent', 'branch.ts', undefined));
    choose('turn');
    await screen.findByText(/No last-turn baseline has been recorded yet/);
    expect(window.clubhouse.chat.getChanges).not.toHaveBeenCalled();
    expect(screen.queryByTestId('changes-file-row')).toBeNull();
    expect(useAgentPanelStore.getState().panels[panelScopeKey(scope)].changesScope).toBe('turn');
  });

  it('uses the recorded latest turn and loads only its actual checkpoint diff', async () => {
    vi.mocked(window.clubhouse.chat.listCheckpoints).mockResolvedValue([
      { sessionId: 'session', turnId: 'new-turn', start: 'new-baseline', end: 'new-end', startedAt: 20 },
      { sessionId: 'session', turnId: 'old-turn', start: 'old-baseline', end: 'old-end', startedAt: 10 },
    ]);
    useAgentPanelStore.getState().update(scope, { open: true, surface: 'changes', changesScope: 'turn' });
    render(<AgentPanelShell scope={scope}><div>Chat</div></AgentPanelShell>);
    await screen.findByText('turn.ts');
    expect(window.clubhouse.chat.getChanges).toHaveBeenCalledWith('agent', { turnId: 'new-turn' });
    fireEvent.click(screen.getByTestId('changes-file-row'));
    await waitFor(() => expect(window.clubhouse.chat.getChanges).toHaveBeenCalledWith('agent', { turnId: 'new-turn' }, 'turn.ts'));
    expect(window.clubhouse.git.diff).not.toHaveBeenCalled();
    expect(window.clubhouse.git.branchChanges).not.toHaveBeenCalled();
  });

  it('clears the Changes dot on view and keeps background polling from flashing existing rows', async () => {
    vi.useFakeTimers();
    useAgentPanelStore.getState().markChanged(scope, 'changes');
    useAgentPanelStore.getState().update(scope, { open: true, surface: 'changes' });
    render(<AgentPanelShell scope={scope}><div>Chat</div></AgentPanelShell>);
    await act(async () => { await Promise.resolve(); });
    expect(useAgentPanelStore.getState().panels[panelScopeKey(scope)].changed.changes).toBe(false);
    expect(screen.getByText('working.ts')).toBeInTheDocument();
    let resolve: (value: GitInfo) => void = () => {};
    vi.mocked(window.clubhouse.git.info).mockImplementation(() => new Promise(done => { resolve = done; }));
    act(() => vi.advanceTimersByTime(3000));
    expect(screen.getByText('working.ts')).toBeInTheDocument();
    expect(screen.queryByText('Loading changes…')).toBeNull();
    await act(async () => { resolve(info); });
  });

  it.each(['agent edit', 'Refresh', 'poll'] as const)('refreshes an expanded diff after %s when Git status is unchanged', async trigger => {
    if (trigger === 'poll') vi.useFakeTimers();
    let modified = 'first version';
    vi.mocked(window.clubhouse.git.diff).mockImplementation(async () => ({ original: 'original version', modified }));
    useAgentPanelStore.getState().toggle(scope, 'changes');
    render(<AgentPanelShell scope={scope}><div>Chat</div></AgentPanelShell>);
    await act(async () => { await Promise.resolve(); });
    const row = screen.getByTestId('changes-file-row');
    fireEvent.click(row);
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByTestId('chat-diff-card')).toHaveTextContent('first version');
    modified = 'second version';
    if (trigger === 'agent edit') act(() => useAgentPanelStore.getState().agentEdited(scope, 'working.ts', [{ startLine: 1, endLine: 1 }]));
    else if (trigger === 'Refresh') fireEvent.click(screen.getByRole('button', { name: /^Refresh changes$/ }));
    else act(() => vi.advanceTimersByTime(3000));
    await act(async () => { await Promise.resolve(); });
    expect(screen.getByTestId('chat-diff-card')).toHaveTextContent('second version');
    expect(screen.getByTestId('chat-diff-card')).not.toHaveTextContent('first version');
    expect(screen.getByTestId('changes-file-row')).toBe(row);
    expect(row).toHaveAttribute('aria-expanded', 'true');
    expect(screen.queryByText('Loading changes…')).toBeNull();
    expect(window.clubhouse.git.diff).toHaveBeenCalledTimes(2);
    expect(window.clubhouse.git.info).toHaveBeenCalledTimes(2);
  });

  it('scopes Annex Git reads to host/project/agent and never calls local file or Git APIs', async () => {
    const remoteScope = { hostId: 'remote:pinned', projectId: 'project', agentId: 'agent' };
    useAnnexClientStore.setState({ satellites: [{ id: 'paired', fingerprint: 'PINNED', state: 'connected', connectionGeneration: 1 } as never] });
    useRemoteProjectStore.setState({ remoteAgents: { 'remote||paired||agent': { ...agent, id: 'remote||paired||agent', projectId: 'remote||paired||project', worktreePath: '/host/worktree' } },
      satelliteProjects: { paired: [{ id: 'remote||paired||project', path: '/host/project' } as never] } });
    vi.spyOn(window.clubhouse.annexClient, 'gitOperation').mockImplementation(async (_host, _project, request) =>
      request.operation === 'branch-changes' ? { available: true, base: 'main', files: [file] } : info);
    vi.spyOn(window.clubhouse.annexClient, 'agentChanges').mockResolvedValue({ status: 'ok', value: {
      version: 1, readOnly: true, agentId: 'agent', observedAt: 1, scope: 'turn', state: 'no-checkpoint', branch: null, base: null,
      sessionId: null, turnId: null, live: false, shared: false, files: [], totalFiles: 0, offset: 0, nextOffset: null,
      uncompared: 0, skippedLarge: [], skippedRepos: [], skippedOmitted: 0,
    } });
    useAgentPanelStore.getState().toggle(remoteScope, 'changes');
    render(<AgentPanelShell scope={remoteScope}><div>Remote chat</div></AgentPanelShell>);
    await screen.findByText('working.ts');
    expect(window.clubhouse.annexClient.gitOperation).toHaveBeenCalledWith('paired', 'project', {
      operation: 'info', agentId: 'agent', expectedWorktreePath: '/host/worktree',
    });
    choose('branch');
    await screen.findByText('branch.ts');
    expect(window.clubhouse.annexClient.gitOperation).toHaveBeenCalledWith('paired', 'project', expect.objectContaining({
      operation: 'branch-changes', agentId: 'agent', expectedWorktreePath: '/host/worktree',
    }));
    choose('turn');
    await screen.findByText(/No last-turn baseline has been recorded yet/);
    expect(window.clubhouse.annexClient.agentChanges).toHaveBeenCalledWith('paired', 'agent', { scope: 'turn', offset: 0 });
    expect(window.clubhouse.git.info).not.toHaveBeenCalled();
    expect(window.clubhouse.git.branchChanges).not.toHaveBeenCalled();
    expect(window.clubhouse.chat.listCheckpoints).not.toHaveBeenCalled();
  });

  it('discards an old in-flight read when switching to another project or host', async () => {
    let resolve: (value: GitInfo) => void = () => {};
    vi.mocked(window.clubhouse.git.info).mockImplementation(() => new Promise(done => { resolve = done; }));
    useAgentPanelStore.getState().toggle(scope, 'changes');
    const view = render(<AgentPanelShell scope={scope}><div>Chat</div></AgentPanelShell>);
    const unavailable = { ...scope, hostId: 'remote:missing', projectId: 'another-project' };
    useAgentPanelStore.getState().toggle(unavailable, 'changes');
    view.rerender(<AgentPanelShell scope={unavailable}><div>Another chat</div></AgentPanelShell>);
    await act(async () => { resolve(info); });
    expect(screen.getByText(/This agent worktree is unavailable/)).toBeInTheDocument();
    expect(screen.queryByText('working.ts')).toBeNull();
  });
});
