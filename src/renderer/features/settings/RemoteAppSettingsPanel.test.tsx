import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteAppSettings } from '../../../shared/remote-app-settings';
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
    expect(screen.queryByRole('switch')).toBeNull();
    expect(window.clubhouse.annexClient.patchAppSettings).toHaveBeenCalledOnce();
    expect(window.clubhouse.app.saveExperimentalSettings).not.toHaveBeenCalled();
  });
  it('does not reuse settings across connection generations', async () => {
    let finish!: (value: RemoteAppSettings) => void;
    vi.mocked(window.clubhouse.annexClient.patchAppSettings).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const view = render(<RemoteAppSettingsPanel />); choose('host-a');
    fireEvent.click(await screen.findByRole('switch'));
    expect(screen.getByRole('combobox')).toBeDisabled();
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
