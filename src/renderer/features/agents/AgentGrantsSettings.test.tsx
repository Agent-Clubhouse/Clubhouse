import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as path from 'path';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { grantRows, type AgentGrantsView, type GrantRow } from '../../../shared/agent-grant-changes';
import { defaultGrants } from '../../../shared/default-grants';
import { AgentGrantsSettings, groupGrantRows } from './AgentGrantsSettings';
import { useMcpBindingStore } from '../../stores/mcpBindingStore';
import { useAgentStore } from '../../stores/agentStore';
import { useAgentDetailsStore } from './details/detailsStore';

const PROJECT = path.join('/work', 'proj');
const agent = { id: 'lead', name: 'epic-lead' };

const row = (r: Partial<GrantRow> & Pick<GrantRow, 'action' | 'target'>): GrantRow => ({
  mode: 'allow', defaultMode: 'allow', source: 'every_agent', fixed: false, ...r,
});

/** Out of page order on purpose: the page sorts groups by target. */
function defaultsView(): AgentGrantsView {
  return {
    helper: true,
    dispatcher: false,
    orchestrates: true,
    rows: [
      row({ action: 'settings.app.read', target: { kind: 'app' } }),
      row({ action: 'agent.wake', target: { kind: 'my_helpers' }, source: 'structural' }),
      row({ action: 'agent.read', target: { kind: 'self' } }),
      row({ action: 'agent.message', target: { kind: 'parent' }, source: 'structural', fixed: true }),
      row({ action: 'project.read', target: { kind: 'project', project: 'own' } }),
      row({ action: 'agent.message', target: { kind: 'connected' } }),
      row({ action: 'agent.sleep', target: { kind: 'my_helpers' }, source: 'structural' }),
    ],
  };
}

function withChange(view: AgentGrantsView, action: string, mode: GrantRow['mode']): AgentGrantsView {
  return {
    ...view,
    rows: view.rows.map((r) => (r.action === action ? { ...r, mode, source: r.mode === mode ? r.source : 'user' } : r)),
  };
}

function radios(name: string) {
  return within(screen.getByRole('radiogroup', { name }));
}

beforeEach(() => {
  useMcpBindingStore.setState({ bindings: [] });
  useAgentDetailsStore.setState({ open: false, focus: null });
  useAgentStore.setState({
    agents: { lead: { ...agent, projectId: 'p1', kind: 'durable', status: 'sleeping', color: 'teal' } },
    agentSettingsOpenFor: 'lead',
  });
  window.clubhouse.agent.getGrants = vi.fn(async () => defaultsView());
  window.clubhouse.agent.getGrantTools = vi.fn(async () => ({ 'agent.message': ['send_file', 'send_message', 'wake_agent'] }));
  window.clubhouse.agent.setGrant = vi.fn(async () => defaultsView());
  window.clubhouse.agent.resetGrants = vi.fn(async () => defaultsView());
  window.clubhouse.agent.undoGrantChange = vi.fn(async () => defaultsView());
});

describe('Clubhouse permissions page (#2971)', () => {
  it.each([0, 1, 3])('explains a non-orchestrating template with %i outgoing connections (#3275)', async (count) => {
    const traits = { helper: false, dispatcher: false, orchestrates: false, crossProject: false };
    window.clubhouse.agent.getGrants = vi.fn(async () => ({
      ...traits, rows: grantRows(defaultGrants(traits), undefined),
    }));
    useMcpBindingStore.setState({ bindings: [
      ...Array.from({ length: count }, (_, i) => ({ agentId: 'lead', targetId: `other-${i}`, targetKind: 'agent' as const, label: `Other ${i}` })),
      { agentId: 'incoming', targetId: 'lead', targetKind: 'agent', label: 'epic-lead' },
      { agentId: 'lead', targetId: 'browser', targetKind: 'browser', label: 'Browser' },
    ] });
    render(<AgentGrantsSettings agent={agent} projectPath={PROJECT} />);
    const groups = await screen.findAllByTestId('agent-connection-summary');
    for (const summary of groups) {
      expect(summary).toHaveTextContent(`${count} outgoing ${count === 1 ? 'connection.' : 'connections.'}`);
      expect(summary).toHaveTextContent("the tool's per-direction switch");
      if (count === 0) expect(summary).toHaveTextContent('These grants currently reach no agents');
      else expect(summary).not.toHaveTextContent('These grants currently reach no agents');
    }
    fireEvent.click(within(groups[0]).getByRole('button', { name: 'Edit connections' }));
    expect(useAgentDetailsStore.getState().focus).toMatchObject({ agentId: 'lead', card: 'connections' });
    expect(useAgentDetailsStore.getState().open).toBe(true);
    expect(useAgentStore.getState().agentSettingsOpenFor).toBeNull();
  });

  it('updates the connection count when the live bindings change (#3275)', async () => {
    // The grants Promise mounts the summary asynchronously; finish that mount
    // before testing a synchronous update from its external store subscription.
    await act(async () => { render(<AgentGrantsSettings agent={agent} projectPath={PROJECT} />); });
    const summary = screen.getByTestId('agent-connection-summary');
    expect(summary).toHaveTextContent('0 outgoing connections.');
    act(() => useMcpBindingStore.setState({ bindings: [{ agentId: 'lead', targetId: 'other', targetKind: 'agent', label: 'Other' }] }));
    expect(summary).toHaveTextContent('1 outgoing connection.');
    expect(summary).not.toHaveTextContent('currently reach no agents');
  });

  it('reveals only the tools mapped to that row, without changing its grant (#3275)', async () => {
    render(<AgentGrantsSettings agent={agent} projectPath={PROJECT} />);
    const grant = await screen.findByTestId('agent-grant-row-agent.message@connected');
    const disclosure = grant.querySelector('details')!;
    expect(disclosure).not.toHaveAttribute('open');
    fireEvent.click(within(grant).getByText('MCP tools'));
    expect(disclosure).toHaveAttribute('open');
    expect([...disclosure.querySelectorAll('code')].map((c) => c.textContent)).toEqual(['send_file', 'send_message', 'wake_agent']);
    expect(disclosure).not.toHaveTextContent('clear_agent');
    expect(window.clubhouse.agent.setGrant).not.toHaveBeenCalled();
  });

  it('groups rows by target in page order, with where each comes from', async () => {
    render(<AgentGrantsSettings agent={agent} projectPath={PROJECT} />);
    await screen.findByRole('radiogroup', { name: 'Wake (Its helpers)' });
    expect(window.clubhouse.agent.getGrants).toHaveBeenCalledWith(PROJECT, 'lead');
    const headings = screen.getAllByRole('heading').map((h) => h.textContent);
    expect(headings).toEqual(['Itself', 'Its orchestrator', 'Its helpers', 'Connected agents', 'Its project', 'The app']);
    const helpers = within(screen.getByRole('region', { name: 'Its helpers' }));
    expect(helpers.getByText('Wake')).toBeInTheDocument();
    expect(helpers.getByText('Put to sleep')).toBeInTheDocument();
    expect(helpers.getAllByText('Built in')).toHaveLength(2);
    expect(within(screen.getByRole('region', { name: 'Itself' })).getByText('Default for all agents')).toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'Connected agents' })).getByText('Default for all agents')).toBeInTheDocument();
    expect(screen.queryByText('Every agent')).not.toBeInTheDocument();
    expect(radios('See status, output and settings (Itself)').getByRole('radio', { name: 'Allow' })).toBeChecked();
    // Nothing differs from its default yet.
    expect(screen.queryByRole('button', { name: 'Reset to defaults' })).not.toBeInTheDocument();
  });

  it.each(['none', 'user', 'dispatcher', 'template'] as const)('shows following only before an explicit choice and Reset for an own choice: %s', async source => {
    window.clubhouse.agent.getGrants = vi.fn(async () => ({ ...defaultsView(), rows: [row({ action: 'connection.read', target: { kind: 'self' }, mode: 'allow', defaultMode: 'allow', source, followsConnections: source === 'none' })] }));
    render(<AgentGrantsSettings agent={agent} projectPath={PROJECT} />);
    const group = await screen.findByRole('radiogroup', { name: 'View connections (Itself)' });
    expect(within(group).getByRole('radio', { name: 'Off' })).toBeEnabled();
    const hint = screen.queryByText('Follows Make and remove connections until you set it.');
    if (source === 'none') expect(hint).toBeInTheDocument(); else expect(hint).not.toBeInTheDocument();
    const reset = screen.queryByRole('button', { name: 'Reset to defaults' });
    if (source === 'user' || source === 'dispatcher') { expect(reset).toBeInTheDocument(); fireEvent.click(reset!); expect(window.clubhouse.agent.resetGrants).toHaveBeenCalledWith(PROJECT, 'lead'); }
    else expect(reset).not.toBeInTheDocument();
  });

  it.each(['connection.manage', 'connection.read'] as const)('locks a view only under an explicit wider view Allow: %s', async action => {
    const rows = grantRows(defaultGrants({ dispatcher: false, helper: false, orchestrates: false, crossProject: false }), { changes: [{ action, target: { kind: 'any' }, mode: 'allow' }] });
    window.clubhouse.agent.getGrants = vi.fn(async () => ({ ...defaultsView(), rows }));
    render(<AgentGrantsSettings agent={agent} projectPath={PROJECT} />);
    const group = await screen.findByRole('radiogroup', { name: 'View connections (Itself)' });
    const off = within(group).getByRole('radio', { name: 'Off' });
    const own = screen.getByTestId('agent-grant-row-connection.read@self');
    if (action === 'connection.read') {
      expect(off).toBeDisabled();
      expect(own).toHaveTextContent('Allowed by Every agent, project and library. Change it there.');
    } else {
      expect(off).toBeEnabled();
      expect(own).not.toHaveTextContent('Allowed by');
      fireEvent.click(off);
      expect(window.clubhouse.agent.setGrant).toHaveBeenCalledWith(PROJECT, 'lead', { action: 'connection.read', target: { kind: 'self' }, mode: 'off' });
    }
  });

  it('does not say a refused connected view still asks through a following wider Ask', async () => {
    const rows = grantRows(defaultGrants({ dispatcher: true, helper: false, orchestrates: false, crossProject: false }), { changes: [{ action: 'connection.read', target: { kind: 'connected' }, mode: 'off' }] });
    window.clubhouse.agent.getGrants = vi.fn(async () => ({ ...defaultsView(), rows }));
    render(<AgentGrantsSettings agent={agent} projectPath={PROJECT} />);
    const group = await screen.findByRole('radiogroup', { name: 'View connections (Connected agents)' });
    expect(within(group).getByRole('radio', { name: 'Off' })).toBeChecked();
    expect(within(group).getByRole('radio', { name: 'Ask first' })).toBeEnabled();
    expect(screen.getByTestId('agent-grant-row-connection.read@connected')).not.toHaveTextContent('Still asks first');
  });

  it('can explicitly choose the mode already shown while following', async () => {
    window.clubhouse.agent.getGrants = vi.fn(async () => ({ ...defaultsView(), rows: [row({ action: 'connection.read', target: { kind: 'self' }, source: 'none', followsConnections: true })] }));
    render(<AgentGrantsSettings agent={agent} projectPath={PROJECT} />);
    const group = await screen.findByRole('radiogroup', { name: 'View connections (Itself)' });
    fireEvent.click(within(group).getByRole('radio', { name: 'Allow' }));
    expect(window.clubhouse.agent.setGrant).toHaveBeenCalledWith(PROJECT, 'lead', { action: 'connection.read', target: { kind: 'self' }, mode: 'allow' });
  });

  it.each(['user', 'dispatcher'] as const)('does not offer Reset for another own %s row at its default value', async (source) => {
    window.clubhouse.agent.getGrants = vi.fn(async () => ({
      ...defaultsView(), rows: [row({ action: 'agent.read', target: { kind: 'self' }, source })],
    }));
    render(<AgentGrantsSettings agent={agent} projectPath={PROJECT} />);
    await screen.findByRole('radiogroup', { name: 'See status, output and settings (Itself)' });
    expect(screen.queryByRole('button', { name: 'Reset to defaults' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Use default' })).not.toBeInTheDocument();
  });

  it('hides following while an explicit view choice is being saved', async () => {
    window.clubhouse.agent.getGrants = vi.fn(async () => ({
      ...defaultsView(), rows: [row({ action: 'connection.read', target: { kind: 'self' }, mode: 'ask', defaultMode: 'ask', source: 'none', followsConnections: true })],
    }));
    window.clubhouse.agent.setGrant = vi.fn(() => new Promise<AgentGrantsView>(() => {}));
    render(<AgentGrantsSettings agent={agent} projectPath={PROJECT} />);
    const group = await screen.findByRole('radiogroup', { name: 'View connections (Itself)' });
    expect(screen.getByText('Follows Make and remove connections until you set it.')).toBeInTheDocument();
    fireEvent.click(within(group).getByRole('radio', { name: 'Off' }));
    expect(screen.queryByText('Follows Make and remove connections until you set it.')).not.toBeInTheDocument();
  });

  it('sorts groups the same way without rendering', () => {
    expect(groupGrantRows(defaultsView().rows).map((g) => g.label)).toEqual(
      ['Itself', 'Its orchestrator', 'Its helpers', 'Connected agents', 'Its project', 'The app'],
    );
  });

  it('sets one action on one target and shows the view main hands back', async () => {
    const saved = withChange(defaultsView(), 'agent.wake', 'ask');
    window.clubhouse.agent.setGrant = vi.fn(async () => saved);
    render(<AgentGrantsSettings agent={agent} projectPath={PROJECT} />);
    const group = await screen.findByRole('radiogroup', { name: 'Wake (Its helpers)' });
    fireEvent.click(within(group).getByRole('radio', { name: 'Ask first' }));
    expect(window.clubhouse.agent.setGrant).toHaveBeenCalledWith(PROJECT, 'lead', { action: 'agent.wake', target: { kind: 'my_helpers' }, mode: 'ask' });
    await waitFor(() => expect(within(screen.getByTestId('agent-grant-row-agent.wake@my_helpers')).getByText('Set by you')).toBeInTheDocument());
    expect(within(group).getByRole('radio', { name: 'Ask first' })).toBeChecked();
    expect(screen.getByRole('button', { name: 'Reset to defaults' })).toBeInTheDocument();
  });

  it('shows fixed rows disabled and always on', async () => {
    render(<AgentGrantsSettings agent={agent} projectPath={PROJECT} />);
    const fixed = await screen.findByRole('radiogroup', { name: 'Send messages and files (Its orchestrator)' });
    for (const radio of within(fixed).getAllByRole('radio')) expect(radio).toBeDisabled();
    expect(within(fixed).getByRole('radio', { name: 'Allow' })).toBeChecked();
    expect(within(screen.getByTestId('agent-grant-row-agent.message@parent')).getByText('Always on')).toBeInTheDocument();
    expect(radios('Send messages and files (Connected agents)').getByRole('radio', { name: 'Off' })).toBeEnabled();
  });

  it('disables a row a wider row allows, and names that row', async () => {
    window.clubhouse.agent.getGrants = vi.fn(async () => ({
      ...defaultsView(),
      rows: [
        row({ action: 'agent.create', target: { kind: 'project', project: 'own' }, source: 'structural', coveredBy: 'agent.create@project:any' }),
        row({ action: 'agent.create', target: { kind: 'project', project: 'any' }, source: 'structural' }),
      ],
    }));
    render(<AgentGrantsSettings agent={agent} projectPath={PROJECT} />);
    const covered = await screen.findByRole('radiogroup', { name: 'Create agents (Its project)' });
    for (const radio of within(covered).getAllByRole('radio')) expect(radio).toBeDisabled();
    expect(screen.getByText('Allowed by Every project. Change it there.')).toBeInTheDocument();
    expect(radios('Create agents (Every project)').getByRole('radio', { name: 'Off' })).toBeEnabled();
  });

  it('says an Off row still asks first through a wider row, and leaves it changeable (#4499)', async () => {
    window.clubhouse.agent.getGrants = vi.fn(async () => ({
      ...defaultsView(),
      rows: [
        row({ action: 'agent.create', target: { kind: 'project', project: 'own' }, mode: 'off', source: 'user', askedBy: 'agent.create@project:any' }),
        row({ action: 'agent.create', target: { kind: 'project', project: 'any' }, mode: 'ask', source: 'structural' }),
      ],
    }));
    window.clubhouse.agent.setGrant = vi.fn(() => new Promise<AgentGrantsView>(() => {}));
    render(<AgentGrantsSettings agent={agent} projectPath={PROJECT} />);
    const narrow = await screen.findByRole('radiogroup', { name: 'Create agents (Its project)' });
    expect(within(narrow).getByRole('radio', { name: 'Off' })).toBeChecked();
    for (const radio of within(narrow).getAllByRole('radio')) expect(radio).toBeEnabled();
    expect(screen.getByText('Still asks first through Every project.')).toBeInTheDocument();
    expect(screen.queryByText(/Allowed by/)).not.toBeInTheDocument();

    fireEvent.click(within(narrow).getByRole('radio', { name: 'Allow' }));
    expect(window.clubhouse.agent.setGrant).toHaveBeenCalledWith(PROJECT, 'lead', { action: 'agent.create', target: { kind: 'project', project: 'own' }, mode: 'allow' });
    // The note is about Off: it doesn't stay beside a newly picked mode while that saves.
    expect(screen.queryByText(/Still asks first/)).not.toBeInTheDocument();
  });

  it('offers Reset to defaults only with a change, and resets without asking', async () => {
    window.clubhouse.agent.getGrants = vi.fn(async () => withChange(defaultsView(), 'settings.app.read', 'off'));
    render(<AgentGrantsSettings agent={agent} projectPath={PROJECT} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Reset to defaults' }));
    expect(window.clubhouse.agent.resetGrants).toHaveBeenCalledWith(PROJECT, 'lead');
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Reset to defaults' })).not.toBeInTheDocument());
    expect(radios('See app settings (The app)').getByRole('radio', { name: 'Allow' })).toBeChecked();
  });

  it('puts a row back to its saved value and says so when the change fails', async () => {
    window.clubhouse.agent.setGrant = vi.fn(async () => { throw new Error('disk full'); });
    render(<AgentGrantsSettings agent={agent} projectPath={PROJECT} />);
    const group = await screen.findByRole('radiogroup', { name: 'See app settings (The app)' });
    fireEvent.click(within(group).getByRole('radio', { name: 'Off' }));
    expect(within(group).getByRole('radio', { name: 'Off' })).toBeChecked();
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't save that change, so it wasn't changed. Try again.");
    expect(within(screen.getByTestId('agent-grant-row-settings.app.read@app')).getByRole('alert')).toBeInTheDocument();
    expect(within(group).getByRole('radio', { name: 'Allow' })).toBeChecked();
  });

  it('says so when a reset fails', async () => {
    window.clubhouse.agent.getGrants = vi.fn(async () => withChange(defaultsView(), 'settings.app.read', 'off'));
    window.clubhouse.agent.resetGrants = vi.fn(async () => { throw new Error('nope'); });
    render(<AgentGrantsSettings agent={agent} projectPath={PROJECT} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Reset to defaults' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't reset to defaults, so nothing changed. Try again.");
    expect(radios('See app settings (The app)').getByRole('radio', { name: 'Off' })).toBeChecked();
  });

  it('shows plain loading, empty and failed reads', async () => {
    let resolve!: (v: AgentGrantsView) => void;
    window.clubhouse.agent.getGrants = vi.fn(() => new Promise<AgentGrantsView>((r) => { resolve = r; }));
    const { unmount } = render(<AgentGrantsSettings agent={agent} projectPath={PROJECT} />);
    expect(screen.getByText('Loading…')).toBeInTheDocument();
    resolve({ rows: [], helper: false, dispatcher: false, orchestrates: false });
    expect(await screen.findByText('epic-lead has no Clubhouse permissions to show.')).toBeInTheDocument();
    unmount();

    window.clubhouse.agent.getGrants = vi.fn()
      .mockRejectedValueOnce(new Error('gone'))
      .mockResolvedValueOnce(defaultsView());
    render(<AgentGrantsSettings agent={agent} projectPath={PROJECT} />);
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't read epic-lead's Clubhouse permissions.");
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('radiogroup', { name: 'Wake (Its helpers)' })).toBeInTheDocument();
  });

  it('shows agent.observe Off rows for an ordinary agent in plain English without em dashes and lets the user toggle them (#4750)', async () => {
    const traits = { helper: false, dispatcher: false, orchestrates: false, crossProject: false };
    window.clubhouse.agent.getGrants = vi.fn(async () => ({
      ...traits, rows: grantRows(defaultGrants(traits), undefined),
    }));
    render(<AgentGrantsSettings agent={agent} projectPath={PROJECT} />);
    const appRow = await screen.findByTestId('agent-grant-row-agent.observe@app');
    expect(appRow).not.toHaveTextContent('—');
    expect(within(appRow).getByRole('radio', { name: 'Off' })).toBeChecked();
    expect(within(appRow).getByRole('radio', { name: 'Allow' })).toBeEnabled();
    fireEvent.click(within(appRow).getByRole('radio', { name: 'Allow' }));
    await waitFor(() => expect(window.clubhouse.agent.setGrant).toHaveBeenCalledWith(PROJECT, 'lead', { action: 'agent.observe', target: { kind: 'app' }, mode: 'allow' }));
  });

  it('shows agent.observe on any as Allow for the Dispatcher and marks narrower observe rows covered (#4750)', async () => {
    const traits = { helper: false, dispatcher: true, orchestrates: false, crossProject: false };
    window.clubhouse.agent.getGrants = vi.fn(async () => ({
      ...traits, rows: grantRows(defaultGrants(traits), undefined),
    }));
    render(<AgentGrantsSettings agent={{ id: 'disp', name: 'Dispatcher' }} projectPath={PROJECT} />);
    const anyRow = await screen.findByTestId('agent-grant-row-agent.observe@any');
    expect(within(anyRow).getByRole('radio', { name: 'Allow' })).toBeChecked();
    expect(within(anyRow).getByRole('radio', { name: 'Off' })).toBeEnabled();
    const appRow = screen.getByTestId('agent-grant-row-agent.observe@app');
    expect(appRow).toHaveTextContent('Allowed by Every agent, project and library. Change it there.');
    for (const radio of within(appRow).getAllByRole('radio')) expect(radio).toBeDisabled();
  });
});

describe('remote Clubhouse permissions (#4666)', () => {
  const remoteTarget = { satelliteId: 'sat', projectId: 'p1', agentId: 'a1' };

  beforeEach(() => {
    window.clubhouse.annexClient.agentGetGrants = vi.fn(async () => defaultsView());
    window.clubhouse.annexClient.agentGetGrantTools = vi.fn(async () => ({ 'agent.message': ['send_message'] }));
    window.clubhouse.annexClient.agentSetGrant = vi.fn(async () => defaultsView());
    window.clubhouse.annexClient.agentResetGrants = vi.fn(async () => defaultsView());
    window.clubhouse.annexClient.agentUndoGrantChange = vi.fn(async () => defaultsView());
  });

  it('reads grants and tools from the selected host without calling local IPC or local connection summaries', async () => {
    render(<AgentGrantsSettings agent={{ id: 'remote||sat||a1', name: 'remote-lead' }} projectPath={undefined} remoteTarget={remoteTarget} />);
    await screen.findByRole('radiogroup', { name: 'Wake (Its helpers)' });
    expect(window.clubhouse.annexClient.agentGetGrants).toHaveBeenCalledWith('sat', 'p1', 'a1');
    expect(window.clubhouse.annexClient.agentGetGrantTools).toHaveBeenCalledWith('sat');
    expect(window.clubhouse.agent.getGrants).not.toHaveBeenCalled();
    expect(window.clubhouse.agent.getGrantTools).not.toHaveBeenCalled();
    expect(screen.queryByTestId('agent-connection-summary')).not.toBeInTheDocument();
  });

  it('writes a single grant change on explicit person click and resets grants on the selected host', async () => {
    const saved = withChange(defaultsView(), 'agent.wake', 'ask');
    window.clubhouse.annexClient.agentSetGrant = vi.fn(async () => saved);
    window.clubhouse.annexClient.agentResetGrants = vi.fn(async () => defaultsView());

    render(<AgentGrantsSettings agent={{ id: 'remote||sat||a1', name: 'remote-lead' }} projectPath={undefined} remoteTarget={remoteTarget} />);
    await screen.findByRole('radiogroup', { name: 'Wake (Its helpers)' });

    fireEvent.click(radios('Wake (Its helpers)').getByRole('radio', { name: 'Ask first' }));
    await waitFor(() => expect(window.clubhouse.annexClient.agentSetGrant).toHaveBeenCalledWith(
      'sat', 'p1', 'a1', { action: 'agent.wake', target: { kind: 'my_helpers' }, mode: 'ask' },
    ));
    expect(window.clubhouse.agent.setGrant).not.toHaveBeenCalled();

    const resetBtn = await screen.findByTestId('agent-grants-reset');
    fireEvent.click(resetBtn);
    await waitFor(() => expect(window.clubhouse.annexClient.agentResetGrants).toHaveBeenCalledWith('sat', 'p1', 'a1'));
    expect(window.clubhouse.agent.resetGrants).not.toHaveBeenCalled();
  });
});

describe('self-permission controls, warnings, history, and undo (#5889)', () => {
  it('shows confirmation warning before allowing grant.self.write and saves only after confirmation', async () => {
    const view: AgentGrantsView = {
      ...defaultsView(),
      rows: [row({ action: 'grant.self.write', target: { kind: 'self' }, mode: 'ask', defaultMode: 'ask', source: 'every_agent' })],
    };
    const allowedView: AgentGrantsView = {
      ...view,
      rows: [row({ action: 'grant.self.write', target: { kind: 'self' }, mode: 'allow', defaultMode: 'ask', source: 'user' })],
    };
    window.clubhouse.agent.getGrants = vi.fn(async () => view);
    window.clubhouse.agent.setGrant = vi.fn(async () => allowedView);

    render(<AgentGrantsSettings agent={agent} projectPath={PROJECT} />);
    const group = await screen.findByRole('radiogroup', { name: 'Change own permissions (Itself)' });
    fireEvent.click(within(group).getByRole('radio', { name: 'Allow' }));

    expect(screen.getByTestId('grant-self-write-allow-warning')).toBeInTheDocument();
    expect(window.clubhouse.agent.setGrant).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('grant-self-write-confirm-allow'));
    await waitFor(() => expect(window.clubhouse.agent.setGrant).toHaveBeenCalledWith(
      PROJECT, 'lead', { action: 'grant.self.write', target: { kind: 'self' }, mode: 'allow' },
    ));
    expect(await screen.findByTestId('grant-self-write-active-warning')).toBeInTheDocument();
  });

  it('displays Changed by itself badge, inline Undo, Recent permission changes, and Undo all self-changes', async () => {
    const viewWithSelf: AgentGrantsView = {
      ...defaultsView(),
      rows: [
        row({ action: 'settings.app.write', target: { kind: 'app' }, mode: 'allow', defaultMode: 'off', source: 'self' }),
      ],
      history: [
        {
          id: 'gh_self_1',
          at: '2026-12-16T00:00:00.000Z',
          action: 'settings.app.write',
          target: { kind: 'app' },
          beforeMode: 'off',
          afterMode: 'allow',
          by: 'self',
          reason: 'Tune app settings',
        },
      ],
    };
    window.clubhouse.agent.getGrants = vi.fn(async () => viewWithSelf);
    window.clubhouse.agent.undoGrantChange = vi.fn(async () => defaultsView());

    render(<AgentGrantsSettings agent={agent} projectPath={PROJECT} />);
    const rowEl = await screen.findByTestId('agent-grant-row-settings.app.write@app');
    expect(rowEl).toHaveTextContent('Changed by itself');
    expect(screen.getByTestId('agent-grants-history')).toHaveTextContent('Off → Allow');
    expect(screen.getByTestId('agent-grants-history')).toHaveTextContent('Tune app settings');

    fireEvent.click(screen.getByTestId('agent-grant-row-undo-settings.app.write@app'));
    await waitFor(() => expect(window.clubhouse.agent.undoGrantChange).toHaveBeenCalledWith(PROJECT, 'lead', 'gh_self_1'));
  });
});
