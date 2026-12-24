import { HELPER_ROUTING_LABELS } from '../../../shared/helper-routing';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor, act, cleanup } from '@testing-library/react';
import { useUIStore } from '../../stores/uiStore';
import { HelpersSettingsView } from './HelpersSettingsView';
import { useAnnexClientStore } from '../../stores/annexClientStore';

let cap: number;

beforeEach(() => {
  useAnnexClientStore.setState({ satellites: [] });
  cap = 20;
  window.clubhouse.app.getHelperRouting = vi.fn(async () => ({ revision: 'r0.0', serverTime: '2026-11-01T00:00:00.000Z', labels: HELPER_ROUTING_LABELS, providers: {}, auto: { effective: false, source: 'default', scopes: { app: { value: false, editable: true } } } }));
  window.clubhouse.app.getOrchestrationSettings = vi.fn(async () => ({ globalHelperCap: cap }));
  window.clubhouse.app.saveOrchestrationSettings = vi.fn(async (s: { globalHelperCap: number }) => { cap = s.globalHelperCap; });
});

afterEach(() => {
  cleanup();
  useAnnexClientStore.setState({ satellites: [] });
});

it('selects another host from the real Helpers page and keeps its template IDs separate', async () => {
  const host = `helper-host-${crypto.randomUUID()}`;
  await act(async () => { useAnnexClientStore.setState({ satellites: [{ id: 'selected', fingerprint: host, alias: 'Other computer', state: 'connected' }] } as never); });
  window.clubhouse.annexClient.helperSettings = vi.fn(async () => ({ defaultTemplate: 'host-only-template', templateChoice: false, globalHelperCap: 7, templates: [{ id: 'host-only-template', name: 'Other host template' }] }));
  await renderSettled(<HelpersSettingsView />);
  await waitFor(() => expect(screen.getByLabelText('Helpers computer')).not.toBeDisabled());
  await act(async () => { fireEvent.change(screen.getByLabelText('Helpers computer'), { target: { value: host } }); });
  expect(await screen.findByTestId('remote-helpers-settings')).toHaveTextContent('Other computer');
  await waitFor(() => expect(screen.getByLabelText('Default helper template')).toHaveValue('host-only-template'));
  expect(window.clubhouse.annexClient.helperSettings).toHaveBeenCalledWith(host);
  const input = screen.getByLabelText('Running at once'); await act(async () => { fireEvent.change(input, { target: { value: '9' } }); });
  expect(screen.getByLabelText('Helpers computer')).toBeDisabled(); expect(input).toHaveValue(9);
  expect(window.clubhouse.app.saveOrchestrationSettings).not.toHaveBeenCalled();
});

describe('Helpers settings page (#2232)', () => {
  it('saves the app-wide cap within 1 to 100', async () => {
    await renderSettled(<HelpersSettingsView />);
    const input = await screen.findByTestId('helpers-global-cap') as HTMLInputElement;
    await waitFor(() => expect(input.value).toBe('20'));

    await act(async () => { fireEvent.change(input, { target: { value: '0' } }); });
    await act(async () => { fireEvent.blur(input); });
    expect(screen.getByTestId('helpers-global-cap-error')).toHaveTextContent('Enter a whole number from 1 to 100.');
    await act(async () => { fireEvent.change(input, { target: { value: '101' } }); });
    await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
    expect(window.clubhouse.app.saveOrchestrationSettings).not.toHaveBeenCalled();

    await act(async () => { fireEvent.change(input, { target: { value: '12' } }); });
    await act(async () => { fireEvent.keyDown(input, { key: 'Enter' }); });
    await waitFor(() => expect(window.clubhouse.app.saveOrchestrationSettings).toHaveBeenCalledWith({ globalHelperCap: 12 }));
    expect(screen.queryByTestId('helpers-global-cap-error')).not.toBeInTheDocument();
  });

  it('puts the saved value back when saving fails', async () => {
    window.clubhouse.app.saveOrchestrationSettings = vi.fn(async () => { throw new Error('disk full'); });
    await renderSettled(<HelpersSettingsView />);
    const input = await screen.findByTestId('helpers-global-cap') as HTMLInputElement;
    await waitFor(() => expect(input.value).toBe('20'));
    await act(async () => { fireEvent.change(input, { target: { value: '30' } }); });
    await act(async () => { fireEvent.blur(input); });
    expect(await screen.findByTestId('helpers-global-cap-error')).toHaveTextContent('Couldn’t save. disk full');
    expect(input.value).toBe('20');
  });

  it('no longer shows Auto or the difficulty presets (#3186)', async () => {
    await renderSettled(<HelpersSettingsView />);
    await screen.findByTestId('helpers-global-cap');
    expect(screen.queryByTestId('helper-presets-auto')).toBeNull();
    expect(window.clubhouse.app.getHelperRouting).not.toHaveBeenCalled();
  });

  it('explains where orchestration is turned on and links to Smart routing (#3926)', async () => {
    useUIStore.setState({ settingsSubPage: 'helpers' });
    await renderSettled(<HelpersSettingsView />);
    expect(screen.getByRole('heading', { name: 'Orchestration' })).toBeInTheDocument();
    expect(screen.getByText(/Any agent can start helpers\. Turn on orchestration in the agent's own settings, on its Helpers page, and set how many helpers it may run\./)).toBeInTheDocument();
    expect(screen.getByText('Templates can turn it on for the agents made from them.')).toBeInTheDocument();
    fireEvent.click(screen.getByTestId('helpers-open-smart-selection'));
    expect(useUIStore.getState().settingsSubPage).toBe('smart-selection');
  });
});

// Settle bridge reads triggered by mount before asserting on the resulting UI.
async function renderSettled(...args: Parameters<typeof render>) {
  let view!: ReturnType<typeof render>;
  await act(async () => { view = render(...args); });
  return view;
}
