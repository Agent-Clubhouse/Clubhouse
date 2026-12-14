import { beforeEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { useUIStore } from '../../stores/uiStore';
import { RemoteHelpersSettingsView } from './RemoteHelpersSettingsView';
import type { RemoteHelperSettings, HelperSettingsReceipt } from '../../../shared/remote-helper-settings';

let host: string, value: RemoteHelperSettings;
beforeEach(() => {
  host = `helper-host-${crypto.randomUUID()}`;
  useAnnexClientStore.setState({ satellites: [{ id: host, fingerprint: host, state: 'connected', connectionGeneration: 1 }] } as never);
  value = { defaultTemplate: 'host-default', templateChoice: false, globalHelperCap: 6, templates: [{ id: 'host-default', name: 'Host default' }, { id: 'host-second', name: 'Host second' }] };
  window.clubhouse.annexClient.helperSettings = vi.fn(async () => structuredClone(value));
  window.clubhouse.annexClient.helperSettingsAdmission = vi.fn(async () => ({ operation: crypto.randomUUID(), admission: 'inert-host-admission' }));
  window.clubhouse.annexClient.helperSettingsSubmit = vi.fn(async (_host, intent) => {
    if (intent.change.key === 'defaultTemplate') value.defaultTemplate = intent.change.value;
    if (intent.change.key === 'templateChoice') value.templateChoice = intent.change.value;
    if (intent.change.key === 'globalHelperCap') value.globalHelperCap = intent.change.value;
    return { operation: intent.operation, state: 'completed' };
  });
  window.clubhouse.annexClient.helperSettingsOutcome = vi.fn();
  window.clubhouse.managed.setDefaultHelperTemplate = vi.fn(); window.clubhouse.managed.setHelperTemplateChoice = vi.fn(); window.clubhouse.app.saveOrchestrationSettings = vi.fn();
});
function open() { render(<RemoteHelpersSettingsView host={host} label="Selected host" onDirty={vi.fn()} />); }
function retireConnection() { act(() => useAnnexClientStore.setState(state => ({ satellites: state.satellites.map(s => ({ ...s, connectionGeneration: (s.connectionGeneration ?? 0) + 1 })) }))); }
it('resolves templates and edits each scalar only on the selected host with its current expected value', async () => {
  open(); const picker = await screen.findByLabelText('Default helper template');
  await waitFor(() => expect(picker).toHaveValue('host-default'));
  fireEvent.change(picker, { target: { value: 'host-second' } });
  await waitFor(() => expect(window.clubhouse.annexClient.helperSettingsSubmit).toHaveBeenCalledWith(host, { operation: expect.any(String), admission: 'inert-host-admission', change: { key: 'defaultTemplate', value: 'host-second', expected: 'host-default' } }));
  await waitFor(() => expect(picker).toHaveValue('host-second'));
  fireEvent.click(screen.getByRole('switch', { name: 'Let orchestrators choose helper templates' }));
  await waitFor(() => expect(screen.getByRole('switch')).toBeChecked());
  expect(window.clubhouse.annexClient.helperSettingsSubmit).toHaveBeenCalledWith(host, { operation: expect.any(String), admission: 'inert-host-admission', change: { key: 'templateChoice', value: true, expected: false } });
  const cap = screen.getByLabelText('Running at once'); fireEvent.change(cap, { target: { value: '8' } }); fireEvent.blur(cap);
  await waitFor(() => expect(window.clubhouse.annexClient.helperSettingsSubmit).toHaveBeenCalledWith(host, { operation: expect.any(String), admission: 'inert-host-admission', change: { key: 'globalHelperCap', value: 8, expected: 6 } }));
  expect(window.clubhouse.managed.setDefaultHelperTemplate).not.toHaveBeenCalled(); expect(window.clubhouse.managed.setHelperTemplateChoice).not.toHaveBeenCalled(); expect(window.clubhouse.app.saveOrchestrationSettings).not.toHaveBeenCalled();
});
it('keeps an edited cap draft after host refusal or refresh instead of overwriting it', async () => {
  vi.mocked(window.clubhouse.annexClient.helperSettingsSubmit).mockImplementation(async (_host, intent) => ({ operation: intent.operation, state: 'rejected', error: 'helper_settings_stale' }));
  open(); const cap = screen.getByLabelText('Running at once'); await waitFor(() => expect(cap).toHaveValue(6));
  fireEvent.change(cap, { target: { value: '9' } }); fireEvent.keyDown(cap, { key: 'Enter' });
  await screen.findByText(/helper_settings_stale/); expect(cap).toHaveValue(9);
  value.globalHelperCap = 7; fireEvent.click(screen.getByRole('button', { name: 'Refresh host settings' }));
  await screen.findByText(/Saved on Selected host: 7/); expect(cap).toHaveValue(9);
});
it('retains unknown outcomes and performs only status/read reconciliation before a separate new human action', async () => {
  vi.mocked(window.clubhouse.annexClient.helperSettingsSubmit).mockRejectedValueOnce(new Error('lost reply'));
  open(); await waitFor(() => expect(screen.getByRole('switch')).not.toBeDisabled()); fireEvent.click(screen.getByRole('switch'));
  await screen.findByText(/original host outcome is unconfirmed/);
  vi.mocked(window.clubhouse.annexClient.helperSettingsOutcome).mockRejectedValueOnce(new Error('helper_settings_outcome_unknown'));
  fireEvent.click(screen.getByRole('button', { name: 'Check original helper outcome' }));
  await screen.findByText(/original outcome remains unknown/);
  expect(window.clubhouse.annexClient.helperSettingsSubmit).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: 'Review current helper settings' }));
  await screen.findByRole('dialog', { name: 'Review helper settings after unknown outcome' });
  fireEvent.click(screen.getByRole('button', { name: 'Use this host review for a new helper change' }));
  expect(window.clubhouse.annexClient.helperSettingsSubmit).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('switch'));
  await waitFor(() => expect(window.clubhouse.annexClient.helperSettingsSubmit).toHaveBeenCalledTimes(2));
  const calls = vi.mocked(window.clubhouse.annexClient.helperSettingsSubmit).mock.calls;
  expect(calls[0][1].operation).not.toBe(calls[1][1].operation);
});
it('withholds a mutation when admission resolves after the selected host is retired', async () => {
  let release!: (admission: { operation: string; admission: string }) => void;
  vi.mocked(window.clubhouse.annexClient.helperSettingsAdmission).mockImplementation(() => new Promise(resolve => { release = resolve; }));
  const view = render(<RemoteHelpersSettingsView host={host} label="Old host" onDirty={vi.fn()} />);
  await waitFor(() => expect(screen.getByRole('switch')).not.toBeDisabled()); fireEvent.click(screen.getByRole('switch'));
  await waitFor(() => expect(release).toBeTypeOf('function')); view.unmount();
  release({ operation: crypto.randomUUID(), admission: 'inert-host-admission' });
  await Promise.resolve(); expect(window.clubhouse.annexClient.helperSettingsSubmit).not.toHaveBeenCalled();
});
it('withholds a deferred admission after the same selected host connection generation retires', async () => {
  let release!: (admission: { operation: string; admission: string }) => void;
  vi.mocked(window.clubhouse.annexClient.helperSettingsAdmission).mockImplementation(() => new Promise(resolve => { release = resolve; }));
  open(); await waitFor(() => expect(screen.getByRole('switch')).not.toBeDisabled()); fireEvent.click(screen.getByRole('switch'));
  await waitFor(() => expect(release).toBeTypeOf('function')); retireConnection();
  await act(async () => { release({ operation: crypto.randomUUID(), admission: 'inert-host-admission' }); });
  expect(window.clubhouse.annexClient.helperSettingsSubmit).not.toHaveBeenCalled();
  expect(screen.getByRole('switch')).toBeDisabled();
});
it('keeps a retired cap draft separate from authority until fresh host review and a separate save', async () => {
  open(); const cap = screen.getByLabelText('Running at once'); await waitFor(() => expect(cap).toHaveValue(6));
  fireEvent.change(cap, { target: { value: '9' } }); retireConnection();
  fireEvent.keyDown(cap, { key: 'Enter' });
  expect(window.clubhouse.annexClient.helperSettingsAdmission).not.toHaveBeenCalled();
  value.globalHelperCap = 7; fireEvent.click(screen.getByRole('button', { name: 'Refresh host settings' }));
  await screen.findByText(/Saved on Selected host: 7/); expect(cap).toHaveValue(9);
  fireEvent.keyDown(cap, { key: 'Enter' }); expect(window.clubhouse.annexClient.helperSettingsAdmission).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Review current host settings for kept draft' }));
  await screen.findByRole('dialog', { name: 'Review host for kept helper draft' });
  fireEvent.click(screen.getByRole('button', { name: 'Use this host review for a new helper change' }));
  expect(cap).toHaveValue(9); expect(window.clubhouse.annexClient.helperSettingsSubmit).not.toHaveBeenCalled();
  fireEvent.keyDown(cap, { key: 'Enter' });
  await waitFor(() => expect(window.clubhouse.annexClient.helperSettingsSubmit).toHaveBeenCalledWith(host, expect.objectContaining({ change: { key: 'globalHelperCap', value: 9, expected: 7 } })));
  expect(window.clubhouse.annexClient.helperSettingsSubmit).toHaveBeenCalledTimes(1);
});
it('cannot use a review from a retired connection to forget an unknown intent, but can read its status', async () => {
  vi.mocked(window.clubhouse.annexClient.helperSettingsSubmit).mockRejectedValueOnce(new Error('lost reply'));
  open(); await waitFor(() => expect(screen.getByRole('switch')).not.toBeDisabled()); fireEvent.click(screen.getByRole('switch'));
  await screen.findByText(/original host outcome is unconfirmed/);
  const original = vi.mocked(window.clubhouse.annexClient.helperSettingsSubmit).mock.calls[0][1];
  fireEvent.click(screen.getByRole('button', { name: 'Review current helper settings' }));
  await screen.findByRole('dialog', { name: 'Review helper settings after unknown outcome' }); retireConnection();
  fireEvent.click(screen.getByRole('button', { name: 'Use this host review for a new helper change' }));
  expect(screen.getByText(/original host outcome is unconfirmed/)).toBeInTheDocument();
  vi.mocked(window.clubhouse.annexClient.helperSettingsOutcome).mockResolvedValueOnce({ operation: original.operation, state: 'completed' });
  fireEvent.click(screen.getByRole('button', { name: 'Check original helper outcome' }));
  await screen.findByText('The host completed the original change.');
  expect(window.clubhouse.annexClient.helperSettingsOutcome).toHaveBeenCalledWith(host, original.operation);
  expect(window.clubhouse.annexClient.helperSettingsSubmit).toHaveBeenCalledTimes(1);
  expect(window.clubhouse.annexClient.helperSettingsAdmission).toHaveBeenCalledTimes(1);
});
it('keeps a newer unknown operation through a retired late reply and remount, recovering only by status', async () => {
  let finishOriginal!: (receipt: HelperSettingsReceipt) => void, loseNewer!: (error: Error) => void, calls = 0;
  vi.mocked(window.clubhouse.annexClient.helperSettingsSubmit).mockImplementation(() => new Promise((resolve, reject) => {
    if (++calls === 1) finishOriginal = resolve; else loseNewer = reject;
  }));
  const originalView = render(<RemoteHelpersSettingsView host={host} label="Selected host" onDirty={vi.fn()} />);
  await waitFor(() => expect(screen.getByRole('switch')).not.toBeDisabled()); fireEvent.click(screen.getByRole('switch'));
  await waitFor(() => expect(finishOriginal).toBeTypeOf('function'));
  const original = vi.mocked(window.clubhouse.annexClient.helperSettingsSubmit).mock.calls[0][1]; originalView.unmount();
  const newerView = render(<RemoteHelpersSettingsView host={host} label="Selected host" onDirty={vi.fn()} />);
  vi.mocked(window.clubhouse.annexClient.helperSettingsOutcome).mockResolvedValueOnce({ operation: original.operation, state: 'completed' });
  fireEvent.click(await screen.findByRole('button', { name: 'Check original helper outcome' }));
  await waitFor(() => expect(screen.getByRole('switch')).not.toBeDisabled()); fireEvent.click(screen.getByRole('switch'));
  await waitFor(() => expect(loseNewer).toBeTypeOf('function'));
  const newer = vi.mocked(window.clubhouse.annexClient.helperSettingsSubmit).mock.calls[1][1]; expect(newer.operation).not.toBe(original.operation);
  await act(async () => { finishOriginal({ operation: original.operation, state: 'completed' }); });
  await act(async () => { loseNewer(new Error('newer reply lost')); });
  await screen.findByRole('button', { name: 'Check original helper outcome' }); newerView.unmount(); open();
  vi.mocked(window.clubhouse.annexClient.helperSettingsOutcome).mockResolvedValueOnce({ operation: newer.operation, state: 'completed' });
  fireEvent.click(await screen.findByRole('button', { name: 'Check original helper outcome' }));
  await screen.findByText('The host completed the original change.');
  expect(window.clubhouse.annexClient.helperSettingsOutcome).toHaveBeenLastCalledWith(host, newer.operation);
  expect(window.clubhouse.annexClient.helperSettingsSubmit).toHaveBeenCalledTimes(2);
  expect(window.clubhouse.annexClient.helperSettingsAdmission).toHaveBeenCalledTimes(2);
});
it('shows the Orchestration intro and links to Smart routing on a paired host (#3926)', async () => {
  useUIStore.setState({ settingsSubPage: 'helpers' });
  open();
  await waitFor(() => expect(screen.getByLabelText('Default helper template')).toHaveValue('host-default'));
  expect(screen.getByRole('heading', { name: 'Orchestration' })).toBeInTheDocument();
  expect(screen.getByText(/Any agent can start helpers\. Turn on orchestration in the agent's own settings, on its Helpers page, and set how many helpers it may run\./)).toBeInTheDocument();
  expect(screen.getByText('Templates can turn it on for the agents made from them.')).toBeInTheDocument();
  fireEvent.click(screen.getByTestId('helpers-open-smart-selection'));
  expect(useUIStore.getState().settingsSubPage).toBe('smart-selection');
});
