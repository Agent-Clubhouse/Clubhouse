import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteAppSettings, RemoteAppSetting } from '../../../shared/remote-app-settings';
const fake = vi.hoisted(() => ({ satellites: [
  { fingerprint: 'host-a', alias: 'Computer A', connectionGeneration: 1 },
  { fingerprint: 'host-b', alias: 'Computer B', connectionGeneration: 1 },
] }));
vi.mock('../../stores/annexClientStore', () => ({ useAnnexClientStore: (select: (value: typeof fake) => unknown) => select(fake) }));
import { RemoteAppSettingsPanel } from './RemoteAppSettingsPanel';
const settings = (character = 'a', enabled = true): RemoteAppSettings => ({ version: 1, revision: character.repeat(64), richChatContent: { stored: enabled, effective: enabled, source: 'saved' }, startup: { safeMode: false } });
beforeEach(() => {
  fake.satellites[0].connectionGeneration = 1;
  window.clubhouse.annexClient.getAppSettings = vi.fn(async () => settings());
  window.clubhouse.annexClient.patchAppSettings = vi.fn(async () => settings('a', false));
  window.clubhouse.app.saveExperimentalSettings = vi.fn();
});
const choose = (value: string) => fireEvent.change(screen.getByRole('combobox', { name: 'Computer for app settings' }), { target: { value } });
describe('selected computer app settings', () => {
  it.each([['update.autoUpdate', 'Automatic updates'], ['update.previewChannel', 'Preview channel']] as const)('reviews %s on the selected computer and writes only after the human toggle', async (key, label) => {
    const row: RemoteAppSetting = { key, revision: 'c'.repeat(64), stored: false, effective: false, source: 'saved', writable: true };
    vi.mocked(window.clubhouse.annexClient.getAppSettings).mockResolvedValue({ ...settings(), catalog: [row] });
    vi.mocked(window.clubhouse.annexClient.patchAppSettings).mockResolvedValue({ ...settings(), catalog: [{ ...row, stored: true, effective: true }], result: { status: 'completed' } });
    render(<RemoteAppSettingsPanel />); choose('host-b');
    const toggle = await screen.findByRole('switch', { name: `${label} on Computer B` });
    expect(window.clubhouse.annexClient.patchAppSettings).not.toHaveBeenCalled();
    fireEvent.click(toggle);
    await waitFor(() => expect(window.clubhouse.annexClient.patchAppSettings).toHaveBeenCalledWith('host-b', { version: 1, expectedRevision: 'c'.repeat(64), key, value: true }));
    expect(await screen.findByRole('switch', { name: `${label} on Computer B` })).toHaveAttribute('aria-checked', 'true');
  });

  it('changes a CLI\'s Chat or Terminal default on the selected computer only after the person picks it (#4668)', async () => {
    const row: RemoteAppSetting = { key: 'chatRuntime.codex-cli', revision: 'd'.repeat(64), stored: null, effective: 'chat', source: 'default', writable: true };
    const off: RemoteAppSetting = { key: 'chatRuntime.antigravity-cli', revision: 'e'.repeat(64), stored: null, effective: 'chat', source: 'default', writable: false, reason: 'This CLI is not available on this computer.' };
    vi.mocked(window.clubhouse.annexClient.getAppSettings).mockResolvedValue({ ...settings(), catalog: [row, off] });
    vi.mocked(window.clubhouse.annexClient.patchAppSettings).mockResolvedValue({ ...settings(), catalog: [{ ...row, stored: 'terminal', effective: 'terminal', source: 'saved' }, off], result: { status: 'completed' } });
    render(<RemoteAppSettingsPanel />); choose('host-b');
    const select = await screen.findByRole('combobox', { name: 'Codex CLI view on Computer B' });
    expect(select).toHaveValue('chat');
    expect(screen.getByRole('combobox', { name: 'Antigravity CLI view on Computer B' })).toBeDisabled();
    expect(screen.getByText('This CLI is not available on this computer.')).toBeInTheDocument();
    expect(window.clubhouse.annexClient.patchAppSettings).not.toHaveBeenCalled();
    fireEvent.change(select, { target: { value: 'terminal' } });
    await waitFor(() => expect(window.clubhouse.annexClient.patchAppSettings).toHaveBeenCalledWith('host-b', { version: 1, expectedRevision: 'd'.repeat(64), key: 'chatRuntime.codex-cli', value: 'terminal' }));
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Codex CLI view on Computer B' })).toHaveValue('terminal'));
  });

  it('reads Other app preferences only for the selected host without writing', async () => {
    window.clubhouse.annexClient.getOtherAppPreferences = vi.fn(async () => ({ version: 1, update: { version: 1, state: 'unavailable', reason: 'unreadable' }, clipboard: { version: 1, state: 'unavailable', reason: 'unreadable' }, editor: { version: 1, state: 'unavailable', reason: 'unreadable' } }));
    render(<RemoteAppSettingsPanel />); expect(window.clubhouse.annexClient.getOtherAppPreferences).not.toHaveBeenCalled();
    choose('host-b'); await waitFor(() => expect(window.clubhouse.annexClient.getOtherAppPreferences).toHaveBeenCalledExactlyOnceWith('host-b'));
    expect(window.clubhouse.annexClient.patchAppSettings).not.toHaveBeenCalled();
  });

  it('reads notification preferences only for the selected computer, with no write', async () => {
    window.clubhouse.annexClient.getNotificationSettings = vi.fn(async () => ({ version: 1, state: 'unavailable', reason: 'invalid' }));
    render(<RemoteAppSettingsPanel />);
    expect(window.clubhouse.annexClient.getNotificationSettings).not.toHaveBeenCalled();
    choose('host-b');
    await waitFor(() => expect(window.clubhouse.annexClient.getNotificationSettings).toHaveBeenCalledExactlyOnceWith('host-b'));
    expect(await screen.findByText(/No On or Off values could be verified/)).toBeInTheDocument();
    expect(window.clubhouse.annexClient.patchAppSettings).not.toHaveBeenCalled();
  });

  it('reads managed metadata only after selecting its host and never writes', async () => {
    window.clubhouse.annexClient.getManagedLibrary = vi.fn(async () => ({ version: 1, state: 'unavailable', reason: 'missing' }));
    render(<RemoteAppSettingsPanel />); expect(window.clubhouse.annexClient.getManagedLibrary).not.toHaveBeenCalled();
    choose('host-b'); await waitFor(() => expect(window.clubhouse.annexClient.getManagedLibrary).toHaveBeenCalledExactlyOnceWith('host-b', { kind: 'block' }));
    expect(window.clubhouse.annexClient.patchAppSettings).not.toHaveBeenCalled();
  });

  it('reads app-default evidence only after selecting its host and never writes', async () => {
    window.clubhouse.annexClient.getAgentAppDefaults = vi.fn(async () => ({ version: 1, state: 'unavailable', reason: 'unreadable' }));
    render(<RemoteAppSettingsPanel />); expect(window.clubhouse.annexClient.getAgentAppDefaults).not.toHaveBeenCalled();
    choose('host-b'); await waitFor(() => expect(window.clubhouse.annexClient.getAgentAppDefaults).toHaveBeenCalledExactlyOnceWith('host-b'));
    expect(window.clubhouse.annexClient.patchAppSettings).not.toHaveBeenCalled();
  });

  it('reports an acknowledged commit separately, reads back, and never repeats the write', async () => {
    vi.mocked(window.clubhouse.annexClient.patchAppSettings).mockRejectedValue(new Error('app_settings_committed_connection_changed'));
    render(<RemoteAppSettingsPanel />); choose('host-a');
    fireEvent.click(await screen.findByRole('switch'));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('Current settings were read back'));
    expect(screen.getByRole('alert')).toHaveTextContent('The change was saved on Computer A, then its connection changed.');
    expect(window.clubhouse.annexClient.getAppSettings).toHaveBeenCalledTimes(2);
    expect(window.clubhouse.annexClient.patchAppSettings).toHaveBeenCalledOnce();
  });
  it.each([
    ['committed', 'app_settings_committed_connection_changed', 'The change was saved on Computer A, then its connection changed. Current settings could not be read; reload to inspect them.'],
    ['unconfirmed', 'synthetic missing reply', 'The change on Computer A was not confirmed and its current settings could not be read. Reload before trying again.'],
  ] as const)('withholds previous controls after a %s save and rejected read-back until Reload succeeds, without repeating the write', async (_status, failure, notice) => {
    const update: RemoteAppSetting = { key: 'update.autoUpdate', revision: 'c'.repeat(64), stored: true, effective: true, source: 'saved', writable: true };
    const runtime: RemoteAppSetting = { key: 'chatRuntime.codex-cli', revision: 'd'.repeat(64), stored: 'chat', effective: 'chat', source: 'saved', writable: true };
    const previous: RemoteAppSettings = { ...settings(), catalog: [update, runtime] };
    const reloaded: RemoteAppSettings = { ...settings('b', false), catalog: [
      { ...update, revision: 'e'.repeat(64), stored: false, effective: false },
      { ...runtime, revision: 'f'.repeat(64), stored: 'terminal', effective: 'terminal' },
    ] };
    vi.mocked(window.clubhouse.annexClient.getAppSettings)
      .mockResolvedValueOnce(previous)
      .mockRejectedValueOnce(new Error('synthetic host read-back unavailable'))
      .mockResolvedValueOnce(reloaded);
    vi.mocked(window.clubhouse.annexClient.patchAppSettings).mockRejectedValueOnce(new Error(failure));

    render(<RemoteAppSettingsPanel />); choose('host-a');
    const toggle = await screen.findByRole('switch', { name: 'Automatic updates on Computer A' });
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByRole('combobox', { name: 'Codex CLI view on Computer A' })).toHaveValue('chat');
    expect(window.clubhouse.annexClient.patchAppSettings).not.toHaveBeenCalled();
    fireEvent.click(toggle);

    expect(await screen.findByText(notice)).toHaveAttribute('role', 'alert');
    expect(screen.queryByRole('switch', { name: 'Automatic updates on Computer A' })).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Codex CLI view on Computer A' })).not.toBeInTheDocument();
    expect(vi.mocked(window.clubhouse.annexClient.getAppSettings).mock.calls).toEqual([['host-a'], ['host-a']]);
    expect(vi.mocked(window.clubhouse.annexClient.patchAppSettings).mock.calls).toEqual([[
      'host-a', { version: 1, expectedRevision: 'c'.repeat(64), key: 'update.autoUpdate', value: false },
    ]]);

    const reload = screen.getByRole('button', { name: 'Reload Computer A settings' });
    expect(reload).toBeEnabled();
    fireEvent.click(reload);
    const restoredToggle = await screen.findByRole('switch', { name: 'Automatic updates on Computer A' });
    expect(restoredToggle).toBeEnabled();
    expect(restoredToggle).toHaveAttribute('aria-checked', 'false');
    const restoredRuntime = screen.getByRole('combobox', { name: 'Codex CLI view on Computer A' });
    expect(restoredRuntime).toBeEnabled();
    expect(restoredRuntime).toHaveValue('terminal');
    expect(screen.queryByText(notice)).not.toBeInTheDocument();
    expect(vi.mocked(window.clubhouse.annexClient.getAppSettings).mock.calls).toEqual([['host-a'], ['host-a'], ['host-a']]);
    expect(window.clubhouse.annexClient.patchAppSettings).toHaveBeenCalledOnce();
    expect(window.clubhouse.app.saveExperimentalSettings).not.toHaveBeenCalled();
  });
  it('explains the effect of a saved remote flag on the host’s open views per row', async () => {
    vi.mocked(window.clubhouse.annexClient.getAppSettings).mockResolvedValue({ ...settings(), catalog: [{ key: 'experimental.dispatcherDebug', revision: 'a'.repeat(64), stored: true, effective: true, source: 'saved', writable: true }] });
    render(<RemoteAppSettingsPanel />); choose('host-a');
    await screen.findByRole('switch');
    expect(screen.getByText(/open Dispatcher view may need reopening or a restart/)).toBeInTheDocument();
  });
  it('writes one catalog key to the selected host with that row’s revision', async () => {
    const catalog: RemoteAppSetting[] = [{ key: 'annex.acceptHandoffs', stored: true, effective: true, source: 'saved', writable: true, revision: 'b'.repeat(64) }];
    vi.mocked(window.clubhouse.annexClient.getAppSettings).mockResolvedValue({ ...settings(), catalog });
    render(<RemoteAppSettingsPanel />); choose('host-b');
    fireEvent.click(await screen.findByRole('switch', { name: 'Accept handoffs from other computers on Computer B' }));
    await waitFor(() => expect(window.clubhouse.annexClient.patchAppSettings).toHaveBeenCalledWith('host-b', { version: 1, key: 'annex.acceptHandoffs', value: false, expectedRevision: 'b'.repeat(64) }));
    expect(window.clubhouse.app.saveExperimentalSettings).not.toHaveBeenCalled();
  });
  it('uses the local reset confirmation and sends no reset before its human confirmation', async () => {
    const catalog: RemoteAppSetting[] = [{ key: 'annex.reset', stored: null, effective: false, source: 'default', writable: true, revision: 'b'.repeat(64) }];
    vi.mocked(window.clubhouse.annexClient.getAppSettings).mockResolvedValue({ ...settings(), catalog });
    render(<RemoteAppSettingsPanel />); choose('host-a');
    fireEvent.click(await screen.findByRole('button', { name: 'Reset Annex on Computer A' }));
    expect(window.clubhouse.annexClient.patchAppSettings).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm reset on Computer A' }));
    await waitFor(() => expect(window.clubhouse.annexClient.patchAppSettings).toHaveBeenCalledWith('host-a', { version: 1, key: 'annex.reset', value: true, expectedRevision: 'b'.repeat(64) }));
  });
  it('shows the host’s telemetry recipients and local consent copy, and only sends consent from its human click', async () => {
    const catalog: RemoteAppSetting[] = [{ key: 'telemetry.otlp.enabled', stored: false, effective: false, source: 'saved', writable: true, revision: 'b'.repeat(64) }];
    const current = { ...settings(), catalog };
    vi.mocked(window.clubhouse.annexClient.getAppSettings).mockResolvedValue(current);
    vi.mocked(window.clubhouse.annexClient.patchAppSettings).mockResolvedValueOnce({ ...current, result: { status: 'needs_confirmation', needs: ['consent', 'destination'], host: 'collector.example', hosts: ['collector.example'] } });
    render(<RemoteAppSettingsPanel />); choose('host-a');
    fireEvent.click(await screen.findByRole('switch', { name: 'OTLP export on Computer A' }));
    const consent = await screen.findByRole('dialog', { name: 'Before telemetry starts on Computer A' });
    expect(consent).toHaveTextContent('collector.example');
    expect(consent).toHaveTextContent("Clubhouse can't see or control what these services do with it.");
    expect(consent).toHaveTextContent('Prompts, tasks, instructions and agent messages');
    expect(window.clubhouse.annexClient.patchAppSettings).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(window.clubhouse.annexClient.patchAppSettings).toHaveBeenCalledWith('host-a', { version: 1, key: 'telemetry.otlp.enabled', value: true, expectedRevision: 'b'.repeat(64), acknowledgements: { consent: true, host: 'collector.example' } }));
  });
  it('reads only after explicit computer selection and captures destination and reviewed revision on human click', async () => {
    render(<RemoteAppSettingsPanel />);
    expect(window.clubhouse.annexClient.getAppSettings).not.toHaveBeenCalled();
    choose('host-a');
    const toggle = await screen.findByRole('switch', { name: 'Rich chat content on Computer A' });
    fireEvent.click(toggle);
    await waitFor(() => expect(window.clubhouse.annexClient.patchAppSettings).toHaveBeenCalledWith('host-a', { version: 1, expectedRevision: 'a'.repeat(64), richChatContent: false }));
    expect(window.clubhouse.app.saveExperimentalSettings).not.toHaveBeenCalled();
  });
  it('never publishes a late previous-host read into the selected host', async () => {
    let finishA!: (value: RemoteAppSettings) => void;
    vi.mocked(window.clubhouse.annexClient.getAppSettings).mockImplementation((host) => host === 'host-a' ? new Promise((resolve) => { finishA = resolve; }) : Promise.resolve(settings('b', false)));
    render(<RemoteAppSettingsPanel />);
    choose('host-a'); choose('host-b');
    await screen.findByRole('switch', { name: 'Rich chat content on Computer B' });
    await act(async () => finishA(settings('a', true)));
    expect(screen.queryByRole('switch', { name: 'Rich chat content on Computer A' })).toBeNull();
    expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(screen.getByRole('switch'));
    expect(window.clubhouse.annexClient.patchAppSettings).toHaveBeenCalledWith('host-b', { version: 1, expectedRevision: 'b'.repeat(64), richChatContent: true });
  });
  it('requires reload after an unconfirmed save and never resubmits or writes local settings', async () => {
    vi.mocked(window.clubhouse.annexClient.patchAppSettings).mockRejectedValue(new Error('missing reply'));
    render(<RemoteAppSettingsPanel />); choose('host-a');
    fireEvent.click(await screen.findByRole('switch'));
    expect(await screen.findByRole('alert')).toHaveTextContent('not confirmed');
    await screen.findByRole('switch');
    expect(window.clubhouse.annexClient.getAppSettings).toHaveBeenCalledTimes(2);
    expect(window.clubhouse.annexClient.patchAppSettings).toHaveBeenCalledOnce();
    expect(window.clubhouse.app.saveExperimentalSettings).not.toHaveBeenCalled();
  });
  it('does not reuse settings across connection generations', async () => {
    let finish!: (value: RemoteAppSettings) => void;
    vi.mocked(window.clubhouse.annexClient.patchAppSettings).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const view = render(<RemoteAppSettingsPanel />); choose('host-a');
    fireEvent.click(await screen.findByRole('switch'));
    expect(screen.getByRole('combobox', { name: 'Computer for app settings' })).toBeDisabled();
    fake.satellites[0].connectionGeneration = 2;
    vi.mocked(window.clubhouse.annexClient.getAppSettings).mockResolvedValue(settings('b', true));
    view.rerender(<RemoteAppSettingsPanel />);
    await screen.findByRole('switch');
    await act(async () => finish(settings('a', false)));
    expect(screen.getByRole('switch')).toHaveAttribute('aria-checked', 'true');
  });
  it('keeps unreadable host settings visible without allowing writes', async () => {
    vi.mocked(window.clubhouse.annexClient.getAppSettings).mockResolvedValue({ ...settings(), richChatContent: { stored: null, effective: false, source: 'unreadable' } });
    render(<RemoteAppSettingsPanel />); choose('host-a');
    expect(await screen.findByRole('switch')).toBeDisabled();
    expect(screen.getByRole('alert')).toHaveTextContent('Recover the unreadable settings');
    expect(window.clubhouse.annexClient.patchAppSettings).not.toHaveBeenCalled();
  });
});
