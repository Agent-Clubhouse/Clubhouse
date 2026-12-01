import { beforeEach, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { RemoteHelpersSettingsView } from './RemoteHelpersSettingsView';
import type { RemoteHelperSettings } from '../../../shared/remote-helper-settings';

let host: string, value: RemoteHelperSettings;
beforeEach(() => {
  host = `helper-host-${crypto.randomUUID()}`;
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
