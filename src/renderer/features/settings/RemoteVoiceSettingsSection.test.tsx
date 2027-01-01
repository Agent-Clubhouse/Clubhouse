import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import type { RemoteAppSetting, RemoteAppSettings } from '../../../shared/remote-app-settings';
import { RemoteVoiceSettingsSection } from './RemoteVoiceSettingsSection';
import { RemoteExperimentalSettingsView } from './RemoteSettingsPages';

const REVISION = 'a'.repeat(64);
const setting = (key: RemoteAppSetting['key'], over: Partial<RemoteAppSetting> = {}): RemoteAppSetting => ({
  key, revision: REVISION, stored: null, effective: false, source: 'default', writable: true, ...over,
});
const settings = (catalog: RemoteAppSetting[]): RemoteAppSettings => ({
  version: 1, revision: REVISION, richChatContent: { stored: null, effective: true, source: 'default' }, startup: { safeMode: false }, catalog,
});
const VOICE_ROWS = [
  setting('experimental.voiceDispatcher', { effective: true }),
  setting('experimental.voiceRemoteCalls', { writable: false, reason: 'It lets paired devices call this host, so it changes only on the host.' }),
];

const getAppSettings = vi.fn<(fingerprint: string) => Promise<RemoteAppSettings>>();
const patchAppSettings = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  const w = window as unknown as { clubhouse: { annexClient: Record<string, unknown> } };
  w.clubhouse.annexClient = { ...w.clubhouse.annexClient, getAppSettings, patchAppSettings };
});

describe('Voice for a paired computer (#5643)', () => {
  it('shows the same Voice switch as this computer, and Allow calls from paired devices read-only', async () => {
    getAppSettings.mockResolvedValue(settings(VOICE_ROWS));
    patchAppSettings.mockResolvedValue(settings([setting('experimental.voiceDispatcher', { stored: false, source: 'saved' }), VOICE_ROWS[1]]));
    render(<RemoteVoiceSettingsSection fingerprint="fp" hostName="Studio" connected generation={0} />);
    const voice = await screen.findByRole('switch', { name: 'Enable voice' });
    expect(voice).toHaveAttribute('aria-checked', 'true');
    const remote = screen.getByRole('switch', { name: 'Allow calls from paired devices' });
    expect(remote).toHaveAttribute('aria-checked', 'false');
    expect(remote).toBeDisabled();
    expect(screen.getByText(/changes only on the host/)).toBeInTheDocument();
    expect(screen.getByTestId('remote-voice-provider-note')).toHaveTextContent('The voice provider and voice are chosen on Studio.');
    fireEvent.click(voice);
    await waitFor(() => expect(patchAppSettings).toHaveBeenCalledWith('fp', { version: 1, key: 'experimental.voiceDispatcher', value: false, expectedRevision: REVISION }));
    // With voice off there, only its switch is left.
    await waitFor(() => expect(screen.queryByRole('switch', { name: 'Allow calls from paired devices' })).toBeNull());
  });

  it('is left out for a host from before voice left Experimental', async () => {
    getAppSettings.mockResolvedValue(settings([setting('experimental.goobers')]));
    const { container } = render(<RemoteVoiceSettingsSection fingerprint="fp" hostName="Studio" connected generation={0} />);
    await waitFor(() => expect(getAppSettings).toHaveBeenCalled());
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });

  it('the paired computer\'s Experimental page has the Dispatcher debug view and no longer lists Antigravity CLI or Group voice calls', async () => {
    getAppSettings.mockResolvedValue(settings([
      setting('experimental.goobers'),
      setting('experimental.voiceGroupCalls', { stored: true, effective: true, source: 'saved' }),
      setting('experimental.antigravityProvider', { effective: true }),
      setting('experimental.dispatcherDebug', { stored: true, effective: true, source: 'saved' }),
    ]));
    render(<RemoteExperimentalSettingsView satelliteId="sat" fingerprint="fp" hostName="Studio" connected generation={0} />);
    expect(await screen.findByRole('switch', { name: 'Dispatcher debug view' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.queryByRole('switch', { name: 'Antigravity CLI' })).toBeNull();
    expect(screen.queryByRole('switch', { name: 'Group voice calls' })).toBeNull();
  });
});
