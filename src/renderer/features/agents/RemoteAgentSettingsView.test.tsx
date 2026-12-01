import { fireEvent, render, screen, waitFor, act } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent } from '../../../shared/types';
import { useAgentStore } from '../../stores/agentStore';
import { requestLeaveAgentSettings, useAgentSettingsPages } from './agentSettingsPages';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { RemoteAgentSettingsView } from './RemoteAgentSettingsView';

const agent = { id: 'remote||sat||a1', projectId: 'remote||sat||p1', name: 'Cached name', kind: 'durable', status: 'sleeping', color: 'teal' } as Agent;
const field = (value: string | number | null, editable = 'sleeping') => ({ value, editable });
function settings(name = 'Host name', provider = 'claude-code') {
  return { agentId: 'a1', projectId: 'p1', sleeping: true, orchestration: { orchestrate: false, access: 'same', control: 'hands-off', maxHelpers: 3, crossProjectHelpers: false, connectToDispatcher: true, autoHelpers: null, maxHelpersCap: 10, controls: ['hands-off', 'ask-before-start', 'ask-everything'], accessLevels: ['same', 'standard', 'auto', 'bypass'] }, settings: {
    name: field(name), color: field('blue'), emoji: field(null), model: field('host-model'),
    runtime: { ...field('default'), resolved: 'chat' }, access: { ...field('default'), choices: [{ id: 'default', label: 'Host default' }, { id: 'full', label: 'Full access' }] },
    idleSleep: field('inherit', 'always'), contextWindow: { ...field(null), choices: [{ id: 'large', label: 'Host large context' }] },
    orchestrator: { ...field(null), resolved: provider },
  } };
}
const read = vi.fn();
const command = vi.fn();
const close = vi.fn(() => useAgentStore.setState({ agentSettingsOpenFor: null }));
beforeEach(() => {
  vi.clearAllMocks();
  useAgentSettingsPages.getState().reset();
  useAgentStore.setState({ agentSettingsOpenFor: agent.id, closeAgentSettings: close });
  useAnnexClientStore.setState({ satellites: [{ id: 'sat', alias: 'Studio', state: 'connected' }] as never });
  window.clubhouse.annexClient.mobileRead = read;
  window.clubhouse.annexClient.chatCommand = command;
  read.mockResolvedValue(settings());
  command.mockResolvedValue({ status: 'completed', result: {} });
  vi.spyOn(window.clubhouse.agent, 'getDurableConfig');
});
const show = () => render(<RemoteAgentSettingsView agent={agent} />);

describe('remote agent settings edits', () => {
  it('uses the host raw saved values, and saves only changed fields after completion and readback', async () => {
    show();
    expect(await screen.findByLabelText('Name')).toHaveValue('Host name');
    expect(screen.getByLabelText('Model')).toHaveValue('host-model');
    expect(screen.getByLabelText('View on next wake')).toHaveValue('default');
    expect(screen.getByLabelText('Access on next wake')).toHaveValue('default');
    expect(screen.getByLabelText('Context on next wake')).toHaveValue('');
    expect(read).toHaveBeenCalledWith('sat', 'agent-settings', 'a1');
    read.mockResolvedValue(settings('New name'));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'New name' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(await screen.findByText('Saved on Studio. Values below were read back from that computer.')).toBeInTheDocument();
    expect(command).toHaveBeenCalledWith('sat', { type: 'agent.update', agentId: 'a1', name: 'New name' });
    expect(window.clubhouse.agent.getDurableConfig).not.toHaveBeenCalled();
    expect(useAgentSettingsPages.getState().dirtyPages).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(close).toHaveBeenCalledOnce();
    expect(screen.queryByText('Leave with unsaved changes?')).not.toBeInTheDocument();
  });

  it.each(['rejected', 'failed'])('shows a host %s result and retains the edited values', async (status) => {
    command.mockResolvedValue({ status, error: { message: 'Host refused this edit' } });
    show();
    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'Keep my draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Host refused this edit');
    expect(screen.getByLabelText('Name')).toHaveValue('Keep my draft');
    expect(screen.queryByText(/Saved on Studio/)).not.toBeInTheDocument();
    expect(read).toHaveBeenCalledTimes(1);
    expect(useAgentSettingsPages.getState().dirtyPages).toEqual(['settings']);
  });

  it('keeps drafts when host completion cannot be verified by readback', async () => {
    show();
    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'New name' } });
    read.mockRejectedValue(new Error('Host disconnected'));
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Host disconnected');
    expect(screen.getByLabelText('Name')).toHaveValue('New name');
    expect(screen.queryByText(/Saved on Studio/)).not.toBeInTheDocument();
  });

  it('does not substitute defaults for incomplete or unavailable host settings', async () => {
    read.mockResolvedValue({ agentId: 'a1', sleeping: true, settings: { name: field('Host') } });
    show();
    expect(await screen.findByRole('alert')).toHaveTextContent('incomplete');
    expect(screen.queryByLabelText('Name')).not.toBeInTheDocument();
    read.mockResolvedValue(settings());
    fireEvent.click(screen.getByRole('button', { name: 'Read settings again' }));
    expect(await screen.findByLabelText('Name')).toHaveValue('Host name');
  });

  it('uses the same unsaved Close guard as local settings and Cancel retains the draft', async () => {
    show();
    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'Unsaved remote name' } });
    expect(useAgentSettingsPages.getState().dirtyPages).toEqual(['settings']);
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(await screen.findByText('Leave with unsaved changes?')).toBeInTheDocument();
    expect(close).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('confirm-destructive-cancel'));
    expect(screen.getByLabelText('Name')).toHaveValue('Unsaved remote name');
    expect(useAgentSettingsPages.getState().dirtyPages).toEqual(['settings']);
    expect(useAgentSettingsPages.getState().pendingLeave).toBeNull();
  });

  it('guards navigation with a CLI-selection draft, and only confirmed discard runs its destination', async () => {
    show();
    fireEvent.change(await screen.findByLabelText('CLI ID'), { target: { value: 'codex-cli' } });
    const destination = vi.fn();
    act(() => requestLeaveAgentSettings(destination));
    expect(await screen.findByText('Leave with unsaved changes?')).toBeInTheDocument();
    expect(destination).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('confirm-destructive-cancel'));
    expect(screen.getByLabelText('CLI ID')).toHaveValue('codex-cli');
    act(() => requestLeaveAgentSettings(destination));
    fireEvent.click(screen.getByTestId('confirm-destructive-confirm'));
    expect(close).toHaveBeenCalledOnce();
    expect(destination).toHaveBeenCalledOnce();
    expect(useAgentSettingsPages.getState().dirtyPages).toEqual([]);
  });

  it('clears the shared dirty registration when its editor unmounts', async () => {
    const view = show();
    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'Draft' } });
    expect(useAgentSettingsPages.getState().dirtyPages).toEqual(['settings']);
    view.unmount();
    expect(useAgentSettingsPages.getState().dirtyPages).toEqual([]);
    expect(useAgentSettingsPages.getState().pendingLeave).toBeNull();
  });

  it('uses host editability while running and leaves unavailable setup fields absent', async () => {
    read.mockResolvedValue({ ...settings(), sleeping: false });
    show();
    expect(await screen.findByLabelText('Name')).toBeDisabled();
    expect(screen.getByLabelText('Auto-sleep')).toBeEnabled();
    expect(screen.getByLabelText('CLI ID')).toBeDisabled();
    expect(screen.getByText(/Instructions, skills, MCP definitions, rules, sandbox/)).toHaveTextContent('no remote edit command');
    expect(screen.getByRole('link', { name: 'Track the remaining settings in #3993' })).toHaveAttribute('href', 'https://github.com/Agent-Clubhouse/Clubhouse/issues/3993');
  });

  it('saves a helper policy patch and reads back the host values without changing other overrides', async () => {
    show();
    fireEvent.click(await screen.findByLabelText('Let this agent manage helpers'));
    read.mockResolvedValue({ ...settings(), orchestration: { ...settings().orchestration, orchestrate: true } });
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    await screen.findByText(/Saved on Studio/);
    expect(command).toHaveBeenCalledWith('sat', { type: 'agent.update', agentId: 'a1', orchestration: { orchestrate: true } });
    expect(screen.getByLabelText('Let this agent manage helpers')).toBeChecked();
  });

  it('shows a helper policy refusal and keeps the helper draft', async () => {
    command.mockResolvedValue({ status: 'rejected', error: { message: 'Helper limit exceeds host cap' } });
    show();
    fireEvent.change(await screen.findByLabelText('Helpers at once'), { target: { value: '9' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Helper limit exceeds host cap');
    expect(screen.getByLabelText('Helpers at once')).toHaveValue(9);
    expect(screen.queryByText(/Saved on Studio/)).not.toBeInTheDocument();
  });

  it('resets helpers through the existing host command and reports a failed reset honestly', async () => {
    show();
    await screen.findByLabelText('Helpers at once');
    fireEvent.click(screen.getByRole('button', { name: 'Use host helper defaults' }));
    await screen.findByText(/Helper defaults saved on Studio/);
    expect(command).toHaveBeenCalledWith('sat', { type: 'agent.update', agentId: 'a1', orchestration: null });
    command.mockResolvedValue({ status: 'failed', error: { message: 'Storage is read-only' } });
    fireEvent.click(screen.getByRole('button', { name: 'Use host helper defaults' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Storage is read-only');
    expect(screen.queryByText(/Helper defaults saved/)).not.toBeInTheDocument();
  });

  it('applies a provider selection only using the host preview token and confirms readback', async () => {
    show();
    fireEvent.change(await screen.findByLabelText('CLI ID'), { target: { value: 'codex-cli' } });
    command.mockResolvedValueOnce({ status: 'completed', result: { agentId: 'a1', provider: 'codex-cli', expectedState: 'host-token', canSave: true, blocked: null, settingsReset: ['model'], nextStart: 'new_session' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview CLI change' }));
    expect(await screen.findByText('The host allows this selection.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Apply CLI change' })).toBeEnabled();
    expect(command).toHaveBeenLastCalledWith('sat', { type: 'agent.providerPreview', contractVersion: 2, agentId: 'a1', provider: 'codex-cli' });
    read.mockResolvedValue(settings('Host name', 'codex-cli'));
    fireEvent.click(screen.getByRole('button', { name: 'Apply CLI change' }));
    expect(await screen.findByText('CLI saved on Studio. It has not been started.')).toBeInTheDocument();
    expect(command).toHaveBeenLastCalledWith('sat', { type: 'agent.providerChange', contractVersion: 2, agentId: 'a1', provider: 'codex-cli', expectedState: 'host-token' });
  });

  it('shows a refused provider change and keeps the selected provider without claiming it saved', async () => {
    show();
    fireEvent.change(await screen.findByLabelText('CLI ID'), { target: { value: 'codex-cli' } });
    command.mockResolvedValueOnce({ status: 'completed', result: { agentId: 'a1', provider: 'codex-cli', expectedState: 'token', canSave: true, settingsReset: [], nextStart: 'new_session' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview CLI change' }));
    await screen.findByText('The host allows this selection.');
    command.mockResolvedValueOnce({ status: 'rejected', error: { message: 'The agent changed state' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply CLI change' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The agent changed state');
    expect(screen.getByLabelText('CLI ID')).toHaveValue('codex-cli');
    expect(screen.queryByText(/CLI saved/)).not.toBeInTheDocument();
  });

  it('shows a preview refusal and never offers an apply action for it', async () => {
    command.mockResolvedValue({ status: 'rejected', error: { message: 'Provider unavailable on host' } });
    show();
    await screen.findByLabelText('CLI ID');
    fireEvent.click(screen.getByRole('button', { name: 'Preview CLI change' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Provider unavailable on host');
    expect(screen.queryByRole('button', { name: 'Apply CLI change' })).not.toBeInTheDocument();
  });

  it('retains drafts when competing host edits differ from the requested readback', async () => {
    show();
    fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'My draft' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('readback differs');
    expect(screen.getByLabelText('Name')).toHaveValue('My draft');
    expect(screen.queryByText(/Saved on Studio/)).not.toBeInTheDocument();
  });
});
