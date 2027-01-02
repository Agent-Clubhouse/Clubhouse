import { beforeEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
  useAnnexClientStore.setState({ satellites: [{ id: 'a', fingerprint: hostA, alias: 'Machine A', state: 'connected', connectionGeneration: 1 }, { id: 'b', fingerprint: hostB, alias: 'Machine B', state: 'connected', connectionGeneration: 1 }] } as never);
  useAgentStore.setState({ agents: { local: { id: 'local', name: 'Controller-only agent', kind: 'durable', projectId: 'local-project' } } } as never);
  window.clubhouse.actions.list = vi.fn(async () => []);
  window.clubhouse.actions.create = vi.fn(); window.clubhouse.actions.update = vi.fn(); window.clubhouse.actions.setEnabled = vi.fn(); window.clubhouse.actions.runNow = vi.fn(); window.clubhouse.actions.delete = vi.fn();
  window.clubhouse.annexClient.actionsCatalog = vi.fn(async () => catalog());
  window.clubhouse.annexClient.actionsAdmission = vi.fn(async () => ({ operation: crypto.randomUUID(), admission: 'inert-host-admission' }));
  window.clubhouse.annexClient.actionsHistory = vi.fn(async () => []);
  window.clubhouse.annexClient.actionsSubmit = vi.fn(async (_host, intent) => ({ operation: intent.operation, state: 'completed', runId: 'mock-run', action: catalog().actions[0] }));
  window.clubhouse.annexClient.actionsOutcome = vi.fn();
});
function openHost(host: string) { const view = render(<ActionsSettingsView />); fireEvent.change(screen.getByLabelText('Actions computer'), { target: { value: host } }); return view; }
function retireConnection(host: string) { act(() => useAnnexClientStore.setState(state => ({ satellites: state.satellites.map(s => s.fingerprint === host ? { ...s, connectionGeneration: (s.connectionGeneration ?? 0) + 1 } : s) }))); }
it('sends run/history and enable to the selected host with the reviewed saved-definition revision', async () => {
  openHost(hostA); fireEvent.click(await screen.findByText('Host workflow'));
  const card = await screen.findByTestId('action-card');
  await waitFor(() => expect(window.clubhouse.annexClient.actionsHistory).toHaveBeenCalledWith(hostA, 'same-id'));
  fireEvent.click(within(card).getByRole('button', { name: 'Run now' }));
  await waitFor(() => expect(window.clubhouse.annexClient.actionsSubmit).toHaveBeenCalledWith(hostA, { operation: expect.any(String), admission: 'inert-host-admission', change: { type: 'run', id: 'same-id', expected: 'a'.repeat(64) } }));
  await waitFor(() => expect(window.clubhouse.annexClient.actionsCatalog).toHaveBeenCalledTimes(2));
  fireEvent.click(within(card).getByRole('switch', { name: 'Action on' }));
  await waitFor(() => expect(window.clubhouse.annexClient.actionsSubmit).toHaveBeenCalledWith(hostA, { operation: expect.any(String), admission: 'inert-host-admission', change: { type: 'enable', id: 'same-id', expected: 'a'.repeat(64), enabled: false } }));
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
  await waitFor(() => expect(window.clubhouse.annexClient.actionsSubmit).toHaveBeenCalledWith(hostA, { operation: expect.any(String), admission: 'inert-host-admission', change: { type: 'create', input: expect.objectContaining({ name: 'Custom host action', steps: [{ kind: 'notify', text: 'Fixture notice' }] }) } }));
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
  await waitFor(() => expect(window.clubhouse.annexClient.actionsSubmit).toHaveBeenCalledTimes(1));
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
  await waitFor(() => expect(window.clubhouse.annexClient.actionsSubmit).toHaveBeenCalledTimes(1));
  const operation = vi.mocked(window.clubhouse.annexClient.actionsSubmit).mock.calls[0][1].operation;
  release({ operation, state: 'completed', runId: 'one-mocked-run' });
  await waitFor(() => expect(window.clubhouse.annexClient.actionsCatalog).toHaveBeenCalledTimes(2));
});
it('fails closed before submitting if fresh host admission cannot be read', async () => {
  vi.mocked(window.clubhouse.annexClient.actionsAdmission).mockRejectedValueOnce(new Error('old host has no admission contract'));
  openHost(hostA); fireEvent.click(await screen.findByText('Host workflow'));
  fireEvent.click(within(screen.getByTestId('action-card')).getByRole('button', { name: 'Run now' }));
  await screen.findByText('old host has no admission contract');
  expect(window.clubhouse.annexClient.actionsSubmit).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: 'Check original outcome on Machine A' })).toBeNull();
});
it('does not submit on an old selected host when its admission arrives after switching computers', async () => {
  let release!: (admission: { operation: string; admission: string }) => void;
  vi.mocked(window.clubhouse.annexClient.actionsAdmission).mockImplementation(() => new Promise(resolve => { release = resolve; }));
  openHost(hostA); fireEvent.click(await screen.findByText('Host workflow'));
  fireEvent.click(within(screen.getByTestId('action-card')).getByRole('button', { name: 'Run now' }));
  await waitFor(() => expect(release).toBeTypeOf('function'));
  fireEvent.change(screen.getByLabelText('Actions computer'), { target: { value: hostB } });
  release({ operation: crypto.randomUUID(), admission: 'inert-host-admission' });
  await screen.findByText('Managing Actions on Machine B. Targets are resolved by that computer.');
  expect(window.clubhouse.annexClient.actionsSubmit).not.toHaveBeenCalled();
});
it('keeps a newer lost operation through a late retired submit reply and remount, then recovers by status only', async () => {
  let finishOriginal!: (receipt: RemoteActionReceipt) => void, loseNewer!: (error: Error) => void, calls = 0;
  vi.mocked(window.clubhouse.annexClient.actionsSubmit).mockImplementation(() => new Promise((resolve, reject) => {
    if (++calls === 1) finishOriginal = resolve; else loseNewer = reject;
  }));
  const originalView = openHost(hostA); fireEvent.click(await screen.findByText('Host workflow'));
  fireEvent.click(within(screen.getByTestId('action-card')).getByRole('button', { name: 'Run now' }));
  await waitFor(() => expect(finishOriginal).toBeTypeOf('function'));
  const original = vi.mocked(window.clubhouse.annexClient.actionsSubmit).mock.calls[0][1]; originalView.unmount();
  const newerView = openHost(hostA);
  vi.mocked(window.clubhouse.annexClient.actionsOutcome).mockResolvedValueOnce({ operation: original.operation, state: 'completed', runId: 'original-run' });
  fireEvent.click(await screen.findByRole('button', { name: 'Check original outcome on Machine A' }));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Check original outcome on Machine A' })).toBeNull());
  fireEvent.click(await screen.findByText('Host workflow'));
  fireEvent.click(within(screen.getByTestId('action-card')).getByRole('button', { name: 'Run now' }));
  await waitFor(() => expect(loseNewer).toBeTypeOf('function'));
  const newer = vi.mocked(window.clubhouse.annexClient.actionsSubmit).mock.calls[1][1]; expect(newer.operation).not.toBe(original.operation);
  await act(async () => { finishOriginal({ operation: original.operation, state: 'completed', runId: 'original-run' }); });
  loseNewer(new Error('newer reply lost'));
  await screen.findByRole('button', { name: 'Check original outcome on Machine A' }); newerView.unmount();
  openHost(hostA);
  vi.mocked(window.clubhouse.annexClient.actionsOutcome).mockResolvedValueOnce({ operation: newer.operation, state: 'completed', runId: 'newer-run' });
  fireEvent.click(await screen.findByRole('button', { name: 'Check original outcome on Machine A' }));
  await waitFor(() => expect(window.clubhouse.annexClient.actionsOutcome).toHaveBeenLastCalledWith(hostA, newer.operation));
  await screen.findByText('The host completed the original change.');
  expect(window.clubhouse.annexClient.actionsSubmit).toHaveBeenCalledTimes(2);
  expect(window.clubhouse.annexClient.actionsAdmission).toHaveBeenCalledTimes(2);
});
it('withholds deferred admission after the same selected fingerprint retires its connection generation', async () => {
  let release!: (admission: { operation: string; admission: string }) => void;
  vi.mocked(window.clubhouse.annexClient.actionsAdmission).mockImplementation(() => new Promise(resolve => { release = resolve; }));
  openHost(hostA); fireEvent.click(await screen.findByText('Host workflow'));
  fireEvent.click(within(screen.getByTestId('action-card')).getByRole('button', { name: 'Run now' }));
  await waitFor(() => expect(release).toBeTypeOf('function')); retireConnection(hostA);
  release({ operation: crypto.randomUUID(), admission: 'inert-host-admission' });
  await screen.findByText(/Host admission is unavailable or the selected computer changed/);
  expect(window.clubhouse.annexClient.actionsSubmit).not.toHaveBeenCalled();
});
it('keeps a retired draft but cannot apply it until a fresh human review on the current host generation', async () => {
  openHost(hostA); fireEvent.click(await screen.findByText('Host workflow'));
  fireEvent.click(within(screen.getByTestId('action-card')).getByRole('button', { name: 'Edit' }));
  const form = screen.getByTestId('action-form'); fireEvent.change(within(form).getByLabelText('Name'), { target: { value: 'Custom kept draft' } });
  retireConnection(hostA); expect(within(form).getByLabelText('Name')).toHaveValue('Custom kept draft');
  expect(within(form).getByText(/Retired draft kept/)).toBeInTheDocument();
  fireEvent.click(within(form).getByRole('button', { name: 'Save' })); expect(window.clubhouse.annexClient.actionsAdmission).not.toHaveBeenCalled(); expect(window.clubhouse.annexClient.actionsSubmit).not.toHaveBeenCalled();
  const current = catalog('Current saved host action'); current.actions[0].revision = 'b'.repeat(64);
  vi.mocked(window.clubhouse.annexClient.actionsCatalog).mockResolvedValue(current);
  fireEvent.click(within(form).getByRole('button', { name: 'Review current host state' }));
  await screen.findByRole('dialog', { name: 'Review current host for saved draft' });
  fireEvent.click(screen.getByRole('button', { name: 'Use this host review for the kept draft' }));
  expect(within(form).getByLabelText('Name')).toHaveValue('Custom kept draft');
  fireEvent.click(within(form).getByRole('button', { name: 'Save' }));
  await waitFor(() => expect(window.clubhouse.annexClient.actionsSubmit).toHaveBeenCalledWith(hostA, expect.objectContaining({ change: expect.objectContaining({ type: 'update', id: 'same-id', expected: 'b'.repeat(64), input: expect.objectContaining({ name: 'Custom kept draft' }) }) })));
  expect(window.clubhouse.annexClient.actionsSubmit).toHaveBeenCalledTimes(1);
});
it('does not promote an old unknown-outcome review after retirement and still permits GET-only original recovery', async () => {
  vi.mocked(window.clubhouse.annexClient.actionsSubmit).mockRejectedValueOnce(new Error('lost original reply'));
  openHost(hostA); fireEvent.click(await screen.findByText('Host workflow'));
  fireEvent.click(within(screen.getByTestId('action-card')).getByRole('button', { name: 'Run now' }));
  await screen.findByRole('button', { name: 'Check original outcome on Machine A' });
  const original = vi.mocked(window.clubhouse.annexClient.actionsSubmit).mock.calls[0][1];
  fireEvent.click(screen.getByRole('button', { name: 'Review current host state for a new change' }));
  await screen.findByRole('dialog', { name: 'Review host Actions after unknown outcome' }); retireConnection(hostA);
  fireEvent.click(screen.getByRole('button', { name: 'Use this host review for a new change' }));
  expect(screen.getByRole('button', { name: 'Check original outcome on Machine A' })).toBeInTheDocument();
  vi.mocked(window.clubhouse.annexClient.actionsOutcome).mockResolvedValueOnce({ operation: original.operation, state: 'completed', runId: 'original-run' });
  fireEvent.click(screen.getByRole('button', { name: 'Check original outcome on Machine A' }));
  await waitFor(() => expect(window.clubhouse.annexClient.actionsOutcome).toHaveBeenCalledWith(hostA, original.operation));
  await screen.findByText('The host completed the original change.'); expect(window.clubhouse.annexClient.actionsSubmit).toHaveBeenCalledTimes(1);
});

it('pauses background catalog polling while document.hidden is true and resumes on visibilitychange', async () => {
  vi.useFakeTimers();
  const hiddenDescriptor = Object.getOwnPropertyDescriptor(Document.prototype, 'hidden');
  try {
    openHost(hostA);
    await act(async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); });
    expect(window.clubhouse.annexClient.actionsCatalog).toHaveBeenCalledTimes(1);

    Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
    vi.mocked(window.clubhouse.annexClient.actionsCatalog).mockClear();
    await act(async () => { await vi.advanceTimersByTimeAsync(9_000); });
    expect(window.clubhouse.annexClient.actionsCatalog).not.toHaveBeenCalled();

    Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
    fireEvent(document, new Event('visibilitychange'));
    await act(async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); });
    expect(window.clubhouse.annexClient.actionsCatalog).toHaveBeenCalled();
  } finally {
    if (hiddenDescriptor) Object.defineProperty(document, 'hidden', hiddenDescriptor);
    else Reflect.deleteProperty(document, 'hidden');
    vi.useRealTimers();
  }
});
