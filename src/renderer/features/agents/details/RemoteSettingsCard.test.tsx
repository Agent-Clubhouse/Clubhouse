import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Agent } from '../../../../shared/types';
import type { RemoteAgentSettings } from '../../../../shared/remote-agent-settings';
import { useAnnexClientStore } from '../../../stores/annexClientStore';
import { useAgentStore } from '../../../stores/agentStore';
import { useAgentDetailsStore } from './detailsStore';
import { RemoteSettingsCard, type RemoteSettingsResult } from './RemoteSettingsCard';

const agent: Agent = { id: 'remote||sat||a1', projectId: 'remote||sat||p1', name: 'Remote', kind: 'durable', status: 'sleeping', color: 'teal' };
const value = {
  version: 1, agentId: 'a1', readOnly: true,
  provider: 'Claude Code', model: 'host-model', runtime: 'chat', access: 'Full access',
  executionPolicy: 'on-request · workspace-write', autoSleep: 'Sleeps after 15 min', context: 'Host context',
  setup: { state: 'ok', managed: true, template: 'Remote template', instructions: '2 blocks', skills: ['Host skill'], mcps: ['Host MCP'], updatedBy: 'Host Dispatcher', updatedAt: '2026-11-18T12:00:00Z' },
} as RemoteAgentSettings;
const retry = vi.fn();
const card = (target: Agent, result: RemoteSettingsResult) => <RemoteSettingsCard agent={target} result={result} onRetry={retry} />;
const show = (target = agent, result: RemoteSettingsResult = { status: 'ok', value }) => render(card(target, result));
beforeEach(() => {
  useAgentDetailsStore.setState({ settingsOpen: true });
  useAnnexClientStore.setState({ satellites: [{ id: 'sat', alias: 'Studio Mac', state: 'connected', snapshot: {} }] as never });
  vi.spyOn(window.clubhouse.agent, 'getDurableConfig');
  vi.spyOn(window.clubhouse.managed, 'getSetup');
  vi.spyOn(window.clubhouse.agentSettings, 'readInstructions');
});

describe('remote Settings read parity (#3733)', () => {
  it.each(['running', 'sleeping', 'error'] as const)('shows host managed settings read-only while %s', (status) => {
    show({ ...agent, status });
    expect(screen.getByTestId('details-setting-template')).toHaveTextContent('Remote template');
    expect(screen.getByTestId('details-setting-cli')).toHaveTextContent('Claude Code');
    expect(screen.getByTestId('details-setting-runs-in')).toHaveTextContent('Chat');
    expect(screen.getByTestId('details-setting-instructions')).toHaveTextContent('2 blocks');
    expect(screen.getByTestId('details-setting-mcp')).toHaveTextContent('Host MCP');
    expect(screen.getByTestId('details-setting-access')).toHaveTextContent('Full access');
    expect(screen.getByTestId('details-setting-execution-policy')).toHaveTextContent('workspace-write');
    expect(screen.getByTestId('details-setting-auto-sleep')).toHaveTextContent('15 min');
    expect(screen.getByText(/desired setup/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit settings on Studio Mac' })).toBeInTheDocument();
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(screen.queryByText('All settings')).not.toBeInTheDocument();
    expect(window.clubhouse.agent.getDurableConfig).not.toHaveBeenCalled();
    expect(window.clubhouse.managed.getSetup).not.toHaveBeenCalled();
    expect(window.clubhouse.agentSettings.readInstructions).not.toHaveBeenCalled();
  });
  it.each(['chat', 'terminal'] as const)('shows the host next wake %s while asleep instead of a cached runtime', (runtime) => {
    show({ ...agent, status: 'sleeping', executionMode: runtime === 'chat' ? 'pty' : 'chat' }, { status: 'ok', value: { ...value, runtime } });
    const row = screen.getByTestId('details-setting-runs-in');
    expect(row).toHaveTextContent('Next wake');
    expect(row).toHaveTextContent(runtime === 'chat' ? 'Chat' : 'Terminal');
    expect(window.clubhouse.agent.getDurableConfig).not.toHaveBeenCalled();
  });

  it('does not invent the next wake view when the host cannot share settings', () => {
    show({ ...agent, executionMode: 'chat' }, { status: 'unavailable' });
    expect(screen.getByRole('status')).toHaveTextContent('This host doesn’t share these settings');
    expect(screen.queryByTestId('details-setting-runs-in')).not.toBeInTheDocument();
    expect(window.clubhouse.agent.getDurableConfig).not.toHaveBeenCalled();
  });

  it('opens the selected remote agent editor after a successful host read', () => {
    const open = vi.fn();
    useAgentStore.setState({ openAgentSettings: open });
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Edit settings on Studio Mac' }));
    expect(open).toHaveBeenCalledWith(agent.id);
    expect(window.clubhouse.agent.getDurableConfig).not.toHaveBeenCalled();
  });

  it('opens the remote editor even when the read failed, without claiming a save', () => {
    const open = vi.fn();
    useAgentStore.setState({ openAgentSettings: open });
    show(agent, { status: 'error' });
    expect(screen.getByText(/Couldn’t read settings/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Edit settings on Studio Mac' }));
    expect(open).toHaveBeenCalledWith(agent.id);
    expect(window.clubhouse.agent.getDurableConfig).not.toHaveBeenCalled();
  });

  it('shows a failed host read once while expanded and keeps it in the collapsed summary', () => {
    const error = 'Couldn’t read settings from the other machine. Try again.';
    show(agent, { status: 'error' });
    expect(screen.getByText(error)).toBeInTheDocument();
    expect(screen.getAllByText(error)).toHaveLength(1);
    expect(screen.getByRole('status')).toHaveTextContent(error);
    expect(screen.queryByTestId('details-card-settings-summary')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('details-card-settings-toggle'));
    expect(screen.getAllByText(error)).toHaveLength(1);
    expect(screen.getByTestId('details-card-settings-summary')).toHaveTextContent(error);
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('details-card-settings-toggle'));
    expect(screen.getAllByText(error)).toHaveLength(1);
    expect(screen.getByRole('status')).toHaveTextContent(error);
  });

  it('keeps the Settings card visible while reading, then says what the host answered', () => {
    const view = show(agent, { status: 'loading' });
    expect(screen.getByRole('region', { name: 'Settings' })).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Loading settings');
    view.rerender(card(agent, { status: 'unavailable' }));
    expect(screen.getByRole('status')).toHaveTextContent('doesn’t share these settings');
    view.rerender(card(agent, { status: 'offline' }));
    expect(screen.getByRole('status')).toHaveTextContent('Reconnect');
    expect(screen.queryByTestId('details-setting-template')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
  });
  it.each(['forbidden', 'error', 'rate_limited'] as const)('explains a %s read without inventing defaults', (status) => {
    show(agent, status === 'rate_limited' ? { status, retryAfterMs: 1000 } : { status });
    expect(screen.getByRole('status')).not.toHaveTextContent('Loading');
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    if (status === 'forbidden') {
      expect(screen.queryByRole('button', { name: 'Try again' })).not.toBeInTheDocument();
    } else {
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
      expect(retry).toHaveBeenCalledTimes(1);
    }
  });
  it('shows partial and unmanaged evidence explicitly for a remote Dispatcher', () => {
    const dispatcher = { ...agent, projectId: 'remote||sat||__dispatcher__' };
    const view = show(dispatcher, { status: 'ok', value: { ...value, setup: { ...value.setup, state: 'error' } } as RemoteAgentSettings });
    expect(screen.getByText(/Couldn’t read the host’s configured/)).toBeInTheDocument();
    expect(screen.getByTestId('details-setting-model')).toHaveTextContent('host-model');
    view.rerender(card({ ...dispatcher, status: 'running' }, { status: 'ok', value: { ...value, setup: { ...value.setup, managed: false, template: null, instructions: 'Custom, 3 lines', skills: null, mcps: null } } as RemoteAgentSettings }));
    expect(screen.getByTestId('details-setting-instructions')).toHaveTextContent('Custom, 3 lines');
    expect(screen.getByTestId('details-setting-mcp')).toHaveTextContent('Not shared by host');
    expect(screen.queryByText('All settings')).not.toBeInTheDocument();
  });
});
