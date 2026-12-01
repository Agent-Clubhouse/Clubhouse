import { beforeEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { ActionsSettingsView } from './ActionsSettingsView';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { useAgentStore } from '../../stores/agentStore';
import type { RemoteActionsCatalog, RemoteActionReceipt } from '../../../shared/remote-actions';

let hostA: string, hostB: string;
const catalog = (name = 'Host workflow'): RemoteActionsCatalog => ({ actions: [{ id: 'same-id', name, revision: 'a'.repeat(64),
  trigger: { kind: 'schedule', preset: 'daily', cron: '0 9 * * *', missed: 'skip' }, steps: [{ kind: 'notify', text: 'Host notice' }],
  owner: { kind: 'user' }, overlap: 'skip', enabled: true, createdAt: 1, updatedAt: 1, running: false }], usage: [],
  context: { projects: [{ id: 'host-project', name: 'Host project' }], agents: [{ id: 'host-agent', name: 'Host agent', projectId: 'host-project' }], devices: [], groupProjects: [], orchestrators: [] },
});
beforeEach(() => {
  hostA = `host-a-${crypto.randomUUID()}`; hostB = `host-b-${crypto.randomUUID()}`;
  useAnnexClientStore.setState({ satellites: [{ id: 'a', fingerprint: hostA, alias: 'Machine A', state: 'connected' }, { id: 'b', fingerprint: hostB, alias: 'Machine B', state: 'connected' }] } as never);
  useAgentStore.setState({ agents: { local: { id: 'local', name: 'Controller-only agent', kind: 'durable', projectId: 'local-project' } } } as never);
  window.clubhouse.actions.list = vi.fn(async () => []);
  window.clubhouse.actions.create = vi.fn(); window.clubhouse.actions.update = vi.fn(); window.clubhouse.actions.setEnabled = vi.fn(); window.clubhouse.actions.runNow = vi.fn(); window.clubhouse.actions.delete = vi.fn();
  window.clubhouse.annexClient.actionsCatalog = vi.fn(async () => catalog());
  window.clubhouse.annexClient.actionsHistory = vi.fn(async () => []);
  window.clubhouse.annexClient.actionsSubmit = vi.fn(async (_host, intent) => ({ operation: intent.operation, state: 'completed', runId: 'mock-run', action: catalog().actions[0] }));
  window.clubhouse.annexClient.actionsOutcome = vi.fn();
});
function openHost(host: string) { render(<ActionsSettingsView />); fireEvent.change(screen.getByLabelText('Actions computer'), { target: { value: host } }); }
it('sends run/history and enable to the selected host with the reviewed saved-definition revision', async () => {
  openHost(hostA); fireEvent.click(await screen.findByText('Host workflow'));
  const card = await screen.findByTestId('action-card');
  await waitFor(() => expect(window.clubhouse.annexClient.actionsHistory).toHaveBeenCalledWith(hostA, 'same-id'));
  fireEvent.click(within(card).getByRole('button', { name: 'Run now' }));
  await waitFor(() => expect(window.clubhouse.annexClient.actionsSubmit).toHaveBeenCalledWith(hostA, { operation: expect.any(String), change: { type: 'run', id: 'same-id', expected: 'a'.repeat(64) } }));
  await waitFor(() => expect(window.clubhouse.annexClient.actionsCatalog).toHaveBeenCalledTimes(2));
  fireEvent.click(within(card).getByRole('switch', { name: 'Action on' }));
  await waitFor(() => expect(window.clubhouse.annexClient.actionsSubmit).toHaveBeenCalledWith(hostA, { operation: expect.any(String), change: { type: 'enable', id: 'same-id', expected: 'a'.repeat(64), enabled: false } }));
  expect(window.clubhouse.actions.runNow).not.toHaveBeenCalled(); expect(window.clubhouse.actions.setEnabled).not.toHaveBeenCalled();
});
it('reuses the normal form with host-only target choices and preserves the draft computer while editing', async () => {
  openHost(hostA); await screen.findByText('Host workflow'); fireEvent.click(screen.getByRole('button', { name: 'New action' }));
  const form = screen.getByTestId('action-form');
  expect(screen.getByLabelText('Actions computer')).toBeDisabled();
  expect(within(form).queryByText('Controller-only agent')).toBeNull();
  expect(within(form).getByRole('option', { name: 'Host agent' })).toBeInTheDocument();
  fireEvent.change(within(form).getByLabelText('Name'), { target: { value: 'Custom host action' } });
  fireEvent.change(within(form).getByLabelText('Step 1 type'), { target: { value: 'notify' } });
  fireEvent.change(within(form).getByLabelText('Notice text'), { target: { value: 'Fixture notice' } });
  fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(window.clubhouse.annexClient.actionsSubmit).toHaveBeenCalledWith(hostA, { operation: expect.any(String), change: { type: 'create', input: expect.objectContaining({ name: 'Custom host action', steps: [{ kind: 'notify', text: 'Fixture notice' }] }) } }));
  expect(window.clubhouse.actions.create).not.toHaveBeenCalled();
});
it('ignores a late old-host catalog when switching selected computers', async () => {
  let release!: (catalog: RemoteActionsCatalog) => void;
  vi.mocked(window.clubhouse.annexClient.actionsCatalog).mockImplementation(host => host === hostA ? new Promise(resolve => { release = resolve; }) : Promise.resolve(catalog('Machine B workflow')));
  openHost(hostA); fireEvent.change(screen.getByLabelText('Actions computer'), { target: { value: hostB } });
  expect(await screen.findByText('Machine B workflow')).toBeInTheDocument();
  release(catalog('Late Machine A workflow'));
  await waitFor(() => expect(screen.queryByText('Late Machine A workflow')).toBeNull());
  fireEvent.click(screen.getByText('Machine B workflow')); fireEvent.click(within(screen.getByTestId('action-card')).getByRole('button', { name: 'Run now' }));
  await waitFor(() => expect(window.clubhouse.annexClient.actionsSubmit).toHaveBeenCalledWith(hostB, expect.anything()));
});
it('retains a lost reply, checks status only, and requires a new human click for a separate change', async () => {
  vi.mocked(window.clubhouse.annexClient.actionsSubmit).mockRejectedValueOnce(new Error('connection closed after submission'));
  openHost(hostA); fireEvent.click(await screen.findByText('Host workflow'));
  const card = screen.getByTestId('action-card'); fireEvent.click(within(card).getByRole('button', { name: 'Run now' }));
  const check = await screen.findByRole('button', { name: 'Check original outcome on Machine A' });
  const original = vi.mocked(window.clubhouse.annexClient.actionsSubmit).mock.calls[0][1];
  vi.mocked(window.clubhouse.annexClient.actionsOutcome).mockRejectedValueOnce(new Error('action_outcome_unknown'));
  fireEvent.click(check);
  await waitFor(() => expect(window.clubhouse.annexClient.actionsOutcome).toHaveBeenCalledWith(hostA, original.operation));
  expect(window.clubhouse.annexClient.actionsSubmit).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: 'Review current host state for a new change' }));
  await screen.findByRole('dialog', { name: 'Review host Actions after unknown outcome' });
  expect(window.clubhouse.annexClient.actionsSubmit).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: 'Use this host review for a new change' }));
  await screen.findByText(/previous outcome remains unknown; a new click/);
  expect(window.clubhouse.annexClient.actionsSubmit).toHaveBeenCalledTimes(1);
  fireEvent.click(within(card).getByRole('button', { name: 'Run now' }));
  await waitFor(() => expect(window.clubhouse.annexClient.actionsSubmit).toHaveBeenCalledTimes(2));
  expect(vi.mocked(window.clubhouse.annexClient.actionsSubmit).mock.calls[1][1].operation).not.toBe(original.operation);
});
it('coalesces competing clicks while a submission response is pending', async () => {
  let release!: (receipt: RemoteActionReceipt) => void;
  vi.mocked(window.clubhouse.annexClient.actionsSubmit).mockImplementation(() => new Promise(resolve => { release = resolve; }));
  openHost(hostA); fireEvent.click(await screen.findByText('Host workflow'));
  const run = within(screen.getByTestId('action-card')).getByRole('button', { name: 'Run now' }); fireEvent.click(run); fireEvent.click(run);
  expect(window.clubhouse.annexClient.actionsSubmit).toHaveBeenCalledTimes(1);
  const operation = vi.mocked(window.clubhouse.annexClient.actionsSubmit).mock.calls[0][1].operation;
  release({ operation, state: 'completed', runId: 'one-mocked-run' });
  await waitFor(() => expect(window.clubhouse.annexClient.actionsCatalog).toHaveBeenCalledTimes(2));
});
