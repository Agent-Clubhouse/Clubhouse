import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { RemoteNewAgentPage } from './RemoteNewAgentPage';
import { NewAgentPage } from './NewAgentPage';
import { useChromeStore } from '../chromeStore';
import { useUIStore } from '../../stores/uiStore';
import { useProjectStore } from '../../stores/projectStore';
import { useRemoteProjectStore } from '../../stores/remoteProjectStore';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { useAgentStore } from '../../stores/agentStore';

const projectId = 'remote||sat||p';
const options = { projectId: 'p', isGitRepo: true, orchestrators: [{ id: 'codex-cli', displayName: 'Codex', available: true }], managed: { templates: [{ id: 'host-template', name: 'Host template' }] } };

beforeEach(() => {
  useUIStore.setState({ activeHostId: 'sat', explorerTab: 'agents' });
  useProjectStore.setState({ projects: [{ id: 'local', name: 'Local', path: '/local' }], activeProjectId: projectId });
  useAgentStore.setState({ agents: {}, activeAgentId: null });
  useRemoteProjectStore.setState({ satelliteProjects: { sat: [{ id: projectId, name: 'Remote project', path: '/host', remote: true, satelliteId: 'sat' }] as never }, remoteAgents: {} });
  useAnnexClientStore.setState({ satellites: [{ id: 'sat', alias: 'Studio', state: 'connected' }] } as never);
  useChromeStore.setState({ newAgent: null, newAgentBusy: false, newAgentKnownIds: null });
  window.clubhouse.annexClient.mobileRead = vi.fn().mockResolvedValue(options);
  window.clubhouse.annexClient.chatCommand = vi.fn().mockResolvedValue({ status: 'completed', result: { agentId: 'created', name: 'Host agent', state: 'sleeping' } });
});

function setup(kind: 'durable' | 'quick' = 'durable') {
  useChromeStore.getState().openNewAgent(kind, projectId);
  const request = useChromeStore.getState().newAgent!;
  render(<RemoteNewAgentPage request={request} satelliteId="sat" />);
  return request;
}
async function ready() { await waitFor(() => expect(screen.getByLabelText('Kind')).toBeEnabled()); }

describe('remote creation', () => {
  it.each(['durable', 'managed', 'quick'] as const)('creates %s on the selected host only after a completion receipt', async kind => {
    const request = setup(kind === 'quick' ? 'quick' : 'durable');
    await ready();
    if (kind === 'managed') fireEvent.change(screen.getByLabelText('Kind'), { target: { value: kind } });
    if (kind === 'quick') fireEvent.change(screen.getByLabelText('Task'), { target: { value: 'Run on the host' } });
    else fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'my-agent' } });
    let complete: (value: unknown) => void = () => {};
    window.clubhouse.annexClient.chatCommand = vi.fn(() => new Promise(resolve => { complete = resolve; }));
    fireEvent.click(screen.getByRole('button', { name: kind === 'quick' ? 'Start quick agent' : 'Create agent' }));
    expect(useChromeStore.getState().newAgent).toBe(request);
    expect(useRemoteProjectStore.getState().remoteAgents).toEqual({});
    expect(window.clubhouse.annexClient.chatCommand).toHaveBeenCalledWith('sat', expect.objectContaining(kind === 'quick'
      ? { type: 'agent.spawn', projectId: 'p', prompt: 'Run on the host' }
      : { type: 'agent.create', projectId: 'p', name: 'my-agent', ...(kind === 'managed' && { managed: true, blank: true }) }));
    await act(async () => { complete({ status: 'completed', result: { agentId: 'created', name: 'Host agent', state: kind === 'quick' ? 'running' : 'sleeping' } }); });
    expect(useChromeStore.getState().newAgent).toBeNull();
    expect(useRemoteProjectStore.getState().remoteAgents['remote||sat||created']).toMatchObject({ projectId, name: 'Host agent' });
    expect(useAgentStore.getState().agents).toEqual({});
    expect(useUIStore.getState().activeHostId).toBe('sat');
  });

  it.each(['rejected', 'failed', 'disconnected', 'missing-result'])('keeps the task and form and shows %s', async failure => {
    const request = setup('quick'); await ready();
    fireEvent.change(screen.getByLabelText('Task'), { target: { value: 'Keep this draft' } });
    window.clubhouse.annexClient.chatCommand = failure === 'disconnected' ? vi.fn().mockRejectedValue(new Error('Disconnected'))
      : vi.fn().mockResolvedValue(failure === 'missing-result' ? { status: 'completed' } : { status: failure, error: { message: 'Host refused' } });
    fireEvent.click(screen.getByRole('button', { name: 'Start quick agent' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(failure === 'disconnected' ? 'Disconnected' : failure === 'missing-result' ? 'did not identify' : 'Host refused');
    expect(screen.getByLabelText('Task')).toHaveValue('Keep this draft');
    expect(useChromeStore.getState().newAgent).toBe(request);
    expect(useRemoteProjectStore.getState().remoteAgents).toEqual({});
    expect(useChromeStore.getState().newAgentBusy).toBe(false);
  });

  it.each(['durable', 'managed'] as const)('keeps %s identity after host refusal', async kind => {
    setup(); await ready();
    fireEvent.change(screen.getByLabelText('Kind'), { target: { value: kind } });
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Keep-name' } });
    window.clubhouse.annexClient.chatCommand = vi.fn().mockResolvedValue({ status: 'failed', error: { message: 'Creation denied' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create agent' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Creation denied');
    expect(screen.getByLabelText('Name')).toHaveValue('Keep-name');
    expect(useRemoteProjectStore.getState().remoteAgents).toEqual({});
  });

  it('uses only templates read from the selected host', async () => {
    setup(); await ready();
    fireEvent.change(screen.getByLabelText('Kind'), { target: { value: 'managed' } });
    fireEvent.change(screen.getByLabelText('Setup'), { target: { value: 'host-template' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create agent' }));
    await waitFor(() => expect(window.clubhouse.annexClient.chatCommand).toHaveBeenCalledWith('sat', expect.objectContaining({ managed: true, templateId: 'host-template' })));
    expect(window.clubhouse.annexClient.chatCommand).not.toHaveBeenCalledWith('sat', expect.objectContaining({ blank: true }));
    expect(window.clubhouse.annexClient.mobileRead).toHaveBeenCalledWith('sat', 'create-options', 'p');
  });

  it('shows host options read failure and retries without losing the name', async () => {
    window.clubhouse.annexClient.mobileRead = vi.fn().mockRejectedValueOnce(new Error('Host unavailable')).mockResolvedValue(options);
    setup();
    expect(await screen.findByRole('alert')).toHaveTextContent('Host unavailable');
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Keep-name' } });
    expect(screen.getByRole('button', { name: 'Create agent' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Create agent' })).toBeEnabled());
    expect(screen.getByLabelText('Name')).toHaveValue('Keep-name');
  });

  it('shows unavailable remote projects without using the local form', () => {
    useRemoteProjectStore.setState({ satelliteProjects: {} });
    useChromeStore.getState().openNewAgent('durable', projectId);
    render(<NewAgentPage request={useChromeStore.getState().newAgent!} />);
    expect(screen.getByTestId('remote-new-agent-page')).toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('No projects are available');
    expect(window.clubhouse.annexClient.chatCommand).not.toHaveBeenCalled();
  });
});
