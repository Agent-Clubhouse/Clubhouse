import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { AnnexNetworkSettingsView } from './AnnexNetworkSettingsView';
import { useAnnexStore } from '../../stores/annexStore';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import type { AnnexDevice } from '../../../shared/types';
import { serveStatus, statusFixture } from './annexStatusFixtures.test-helper';

const saveSettings = vi.fn();
const regeneratePin = vi.fn();
const allowPairingAgain = vi.fn();
const purgeServerConfig = vi.fn();

const OFF = { enableServer: false, enableClient: false, deviceName: 'Studio Mac', alias: 'Studio', icon: 'computer', color: 'indigo', autoReconnect: true };
const ON = { ...OFF, enableServer: true, enableClient: true };
const STATUS = {
  advertising: true, port: 7432, pin: '123456', connectedCount: 1, fingerprint: 'aa', alias: 'Studio', icon: 'computer', color: 'indigo',
  pairingUrl: 'clubhousego://pair?v=1&host=192.168.1.9&port=7432', pairingHosts: ['192.168.1.9'], tlsCertificateFingerprint: Array(32).fill('AB').join(':'),
};

function setup(settings: object, extra: object = {}) {
  useAnnexStore.setState({
    settings, status: STATUS, devices: [], saveSettings, regeneratePin, allowPairingAgain, purgeServerConfig,
    loadSettings: vi.fn(), loadStatus: vi.fn(), loadDevices: vi.fn(), ...extra,
  } as never);
  useAnnexClientStore.setState({ loadSatellites: vi.fn(), scan: vi.fn(), discoveredServices: [], getDiscovered: vi.fn().mockResolvedValue([]), loadDiscovered: vi.fn() } as never);
}

describe('AnnexNetworkSettingsView (#3067)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.clubhouse.annex.getSettings = vi.fn().mockResolvedValue(OFF);
  });
  afterEach(() => vi.restoreAllMocks());

  it('keeps status, devices and reset visible while off, with missing status explicitly unknown', () => {
    setup(OFF);
    render(<AnnexNetworkSettingsView />);
    expect(screen.getByText('Annex Network')).toBeInTheDocument();
    expect(screen.getByText('Devices')).toBeInTheDocument();
    expect(screen.getByText('Status')).toBeInTheDocument();
    expect(screen.getByTestId('annex-status-section')).toHaveTextContent('Server Unknown');
    expect(screen.getByTestId('annex-status-section')).not.toHaveTextContent('123456');
    expect(screen.queryByText('Add a device')).not.toBeInTheDocument();
    expect(screen.queryByText('This computer')).not.toBeInTheDocument();
  });

  it('reads local and peer status through the separate status channels; debug changes no settings or device action', async () => {
    const desktop: AnnexDevice = { fingerprint: 'peer-a', alias: 'Laptop', kind: 'desktop', icon: 'computer', color: 'indigo',
      role: 'member', state: 'connected', pairedAt: '', lastSeen: '', problem: null, address: '192.0.2.15:7443' };
    setup(OFF, { devices: [desktop, { ...desktop, fingerprint: 'phone', alias: 'My phone', kind: 'phone', address: undefined }] });
    const port = serveStatus({ local: vi.fn().mockImplementation(async (debug: boolean) => statusFixture('Local mini', debug)),
      peer: vi.fn().mockImplementation(async (_id: string, debug: boolean) => statusFixture('Remote laptop', debug)) });
    const view = render(<AnnexNetworkSettingsView />);
    await screen.findByText('This computer: Local mini (aa:bb:cc:dd)');
    expect(port.local).toHaveBeenCalledExactlyOnceWith(false);
    expect(screen.getAllByRole('button', { name: 'Read peer status' })).toHaveLength(1);
    expect(screen.getByText(/Phones do not serve peer status reports/)).toBeInTheDocument();
    expect(port.peer).not.toHaveBeenCalled();
    expect(view.container).not.toHaveTextContent('192.0.2.15');
    fireEvent.click(screen.getByRole('button', { name: 'Read peer status' }));
    await screen.findByText(/Reporting computer: Remote laptop/);
    expect(port.peer).toHaveBeenCalledExactlyOnceWith('peer-a', false);
    fireEvent.click(screen.getByRole('switch', { name: 'Show Annex link debug details' }));
    await waitFor(() => expect(port.local).toHaveBeenLastCalledWith(true));
    await waitFor(() => expect(port.peer).toHaveBeenLastCalledWith('peer-a', true));
    expect(screen.getByTestId('annex-device-address')).toHaveTextContent('192.0.2.15:7443');
    expect(saveSettings).not.toHaveBeenCalled();
    expect(window.clubhouse.annex.getSettings).not.toHaveBeenCalled();
    expect(regeneratePin).not.toHaveBeenCalled();
    expect(allowPairingAgain).not.toHaveBeenCalled();
    expect(purgeServerConfig).not.toHaveBeenCalled();
  });

  it('shows an unreadable pairing-store alert through the existing Annex settings notice', () => {
    setup(OFF, { status: { ...STATUS, peerStoreProblem: { code: 'unreadable', message: 'Saved pairings cannot be read. Changes are blocked.', action: 'Restore the pairing files or use Reset Annex below.' } } });
    render(<AnnexNetworkSettingsView />);
    expect(screen.getByTestId('annex-peer-store-notice')).toHaveAttribute('role', 'alert');
    expect(screen.getByTestId('annex-peer-store-notice')).toHaveTextContent('Changes are blocked.');
    expect(screen.getByTestId('annex-peer-store-notice')).toHaveTextContent('Reset Annex');
    expect(purgeServerConfig).not.toHaveBeenCalled();
  });

  it('uses the production preload readers at the normal settings entry point, independent of PIN status', async () => {
    setup(OFF, { devices: [{ fingerprint: 'peer-a', alias: 'Laptop', kind: 'desktop', role: 'member', state: 'connected', pairedAt: '' }] });
    Object.assign(window.clubhouse.annex, {
      readDiagnosticStatus: vi.fn().mockResolvedValue(statusFixture('Production local')),
      readPeerDiagnosticStatus: vi.fn().mockResolvedValue(statusFixture('Production peer')),
    });
    render(<AnnexNetworkSettingsView />);
    await screen.findByText('This computer: Production local (aa:bb:cc:dd)');
    expect(window.clubhouse.annex.readDiagnosticStatus).toHaveBeenCalledExactlyOnceWith(false);
    expect(screen.getByTestId('annex-status-section')).not.toHaveTextContent('123456');
    fireEvent.click(screen.getByRole('button', { name: 'Read peer status' }));
    await screen.findByText(/Reporting computer: Production peer/);
    expect(window.clubhouse.annex.readPeerDiagnosticStatus).toHaveBeenCalledExactlyOnceWith('peer-a', false);
    expect(saveSettings).not.toHaveBeenCalled();
  });

  it.each([false, true])('redacts hostname:port labels in mounted machine/peer reports while retaining ordinary names (debug requested: %s, denied)', async debug => {
    setup(OFF, { devices: [{ fingerprint: 'peer-a', alias: 'Laptop', kind: 'desktop', role: 'member', state: 'connected', pairedAt: '' }] });
    const report = (requested: boolean) => {
      const wire = statusFixture('internal-host:7443', requested);
      wire.debug.allowed = false;
      wire.peers[0].name = 'Observed at internal-host:7443';
      wire.peers.push({ ...wire.peers[0], id: 'ordinary-peer', name: 'Ordinary peer' });
      return wire;
    };
    const port = serveStatus({ local: vi.fn(async (requested: boolean) => report(requested)), peer: vi.fn(async (_id: string, requested: boolean) => report(requested)) });
    const view = render(<AnnexNetworkSettingsView />);
    await screen.findByText('This computer: [redacted] (aa:bb:cc:dd)');
    if (debug) {
      fireEvent.click(screen.getByRole('switch', { name: 'Show Annex link debug details' }));
      await waitFor(() => expect(port.local).toHaveBeenLastCalledWith(true));
      await screen.findByText('This computer: [redacted] (aa:bb:cc:dd)');
    }
    fireEvent.click(screen.getByRole('button', { name: 'Read peer status' }));
    await screen.findByText(/Reporting computer: \[redacted\]/);
    expect(screen.getByText('Ordinary peer')).toBeInTheDocument();
    expect(screen.getByText('Discovered studio')).toBeInTheDocument();
    expect(screen.getByText(/Reported by Laptop/)).toBeInTheDocument();
    expect(view.container).not.toHaveTextContent(/internal-host|7443|192.0.2.15/);
    expect(screen.queryByTestId('annex-status-endpoint')).not.toBeInTheDocument();
    expect(port.peer).toHaveBeenCalledExactlyOnceWith('peer-a', debug);
    expect(saveSettings).not.toHaveBeenCalled();
  });

  it('follows the server starting through status changes, and reads on a timer only without them (#5470)', async () => {
    vi.useFakeTimers();
    try {
      const starting = { ...STATUS, advertising: false };
      const loadStatus = vi.fn();
      const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
      setup(ON, { status: starting, loadStatus });
      const view = render(<AnnexNetworkSettingsView />);
      await wait(60_000);
      expect(loadStatus).not.toHaveBeenCalled();
      view.unmount();

      Reflect.deleteProperty(window.clubhouse.annex, 'onStatusChanged');
      render(<AnnexNetworkSettingsView />);
      await wait(4_000);
      expect(loadStatus).toHaveBeenCalledTimes(2);
      act(() => { useAnnexStore.setState({ status: STATUS } as never); });
      await wait(60_000);
      expect(loadStatus).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
  });

  it('turns everything on together, joining new pairings to the network, and off together', async () => {
    setup(OFF);
    const { unmount } = render(<AnnexNetworkSettingsView />);
    fireEvent.click(screen.getByTestId('annex-network-toggle').querySelector('button')!);
    await waitFor(() => expect(saveSettings).toHaveBeenCalledWith(expect.objectContaining({ enableServer: true, enableClient: true, networkEnabled: true })));
    unmount();
    setup(ON);
    render(<AnnexNetworkSettingsView />);
    fireEvent.click(screen.getByTestId('annex-network-toggle').querySelector('button')!);
    await waitFor(() => expect(saveSettings).toHaveBeenLastCalledWith(expect.objectContaining({ enableServer: false, enableClient: false })));
  });

  it.each([false, true])('shows and saves loopback mode (previously %s) without altering Annex or device settings', async (loopbackOnly) => {
    window.clubhouse.annex.getSettings = vi.fn().mockResolvedValue({ ...ON, loopbackOnly });
    setup({ ...ON, loopbackOnly });
    render(<AnnexNetworkSettingsView />);
    const toggle = screen.getByRole('switch', { name: 'Only accept connections from this computer' });
    expect(toggle).toHaveAttribute('aria-checked', String(loopbackOnly));
    expect(screen.getByText(/Other computers on your network and your phone can reach this computer only through a forward you set up/)).toBeInTheDocument();
    fireEvent.click(toggle);
    await waitFor(() => expect(saveSettings).toHaveBeenCalledWith({ ...ON, loopbackOnly: !loopbackOnly }));
  });

  it('updates forward help through the existing device subscription only while inbound reverse reach is available', async () => {
    const subscription = vi.spyOn(window.clubhouse.annex, 'onDevicesChanged');
    setup({ ...ON, loopbackOnly: true });
    render(<AnnexNetworkSettingsView />);
    const changed = subscription.mock.calls[subscription.mock.calls.length - 1]?.[0];
    if (!changed) throw new Error('Expected the desktop device subscription');
    const reverse: AnnexDevice = {
      fingerprint: 'm', alias: 'Laptop', icon: 'computer', color: 'indigo', role: 'member', kind: 'desktop',
      state: 'connected', pairedAt: '', lastSeen: '', problem: null,
      reach: { outbound: { state: 'up' }, inbound: { state: 'up', via: 'reverse' } },
    };
    await act(async () => changed([reverse]));
    expect(screen.getByText("Listen only on this computer and turn off local discovery. Computers shown as reachable through this computer's connection don't need a forward here. Other computers and your phone still need a forward you set up.")).toBeInTheDocument();
    expect(screen.getByTestId('annex-listener-port')).toHaveTextContent('If you use a forward to this computer, it must reach this port.');
    await act(async () => changed([{ ...reverse, reach: { outbound: { state: 'up' }, inbound: { state: 'down' } } }]));
    expect(screen.getByText('Listen only on this computer and turn off local discovery. Other computers on your network and your phone can reach this computer only through a forward you set up.')).toBeInTheDocument();
    expect(screen.getByTestId('annex-listener-port')).toHaveTextContent('A forward from another computer to this one must reach this port.');
    await act(async () => changed([{ ...reverse, reach: { outbound: { state: 'up', via: 'reverse' }, inbound: { state: 'up' } } }]));
    expect(screen.getByText('Listen only on this computer and turn off local discovery. Other computers on your network and your phone can reach this computer only through a forward you set up.')).toBeInTheDocument();
    expect(screen.getByTestId('annex-listener-port')).toHaveTextContent('A forward from another computer to this one must reach this port.');
  });

  it.each([
    { label: 'phone', device: { kind: 'phone' }, settings: {} },
    { label: 'legacy kind', device: { kind: undefined }, settings: {} },
    { label: 'one-to-one pairing', device: { role: 'satellite' }, settings: {} },
    { label: 'offline device', device: { state: 'offline' }, settings: {} },
    { label: 'server off', device: {}, settings: { enableServer: false } },
    { label: 'client off', device: {}, settings: { enableClient: false } },
  ] satisfies Array<{ label: string; device: Partial<AnnexDevice>; settings: Partial<typeof ON> }>)('preserves exact forward advice for $label', async ({ device, settings }) => {
    const observed: AnnexDevice = {
      fingerprint: 'm', alias: 'Laptop', icon: 'computer', color: 'indigo', role: 'member', kind: 'desktop',
      state: 'connected', pairedAt: '', lastSeen: '', problem: null,
      reach: { outbound: { state: 'up' }, inbound: { state: 'up', via: 'reverse' } },
      ...device,
    };
    setup({ ...ON, loopbackOnly: true, ...settings }, { devices: [observed] });
    await act(async () => { render(<AnnexNetworkSettingsView />); });
    expect(screen.getByText('Listen only on this computer and turn off local discovery. Other computers on your network and your phone can reach this computer only through a forward you set up.')).toBeInTheDocument();
    expect(screen.getByTestId('annex-listener-port')).toHaveTextContent('A forward from another computer to this one must reach this port.');
  });

  it('lets the person turn incoming handoffs off without changing connectivity', async () => {
    window.clubhouse.annex.getSettings = vi.fn().mockResolvedValue(ON);
    setup(ON);
    render(<AnnexNetworkSettingsView />);
    const toggle = screen.getByRole('switch', { name: 'Accept handoffs from other computers' });
    expect(toggle).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(toggle);
    await waitFor(() => expect(saveSettings).toHaveBeenCalledWith({ ...ON, acceptHandoffs: false }));
  });

  it('changes loopback mode without overwriting settings that have not loaded yet', async () => {
    window.clubhouse.annex.getSettings = vi.fn().mockResolvedValue({ ...ON, alias: 'Saved' });
    setup({ ...OFF, alias: '', deviceName: '' });
    render(<AnnexNetworkSettingsView />);
    fireEvent.click(screen.getByRole('switch', { name: 'Only accept connections from this computer' }));
    await waitFor(() => expect(saveSettings).toHaveBeenCalledWith({ ...ON, alias: 'Saved', loopbackOnly: true }));
  });

  it.each(['Only accept connections from this computer', 'Annex Network on this computer'])('does not save defaults when %s cannot load the saved settings', async (name) => {
    window.clubhouse.annex.getSettings = vi.fn().mockRejectedValue(new Error('Settings unavailable'));
    setup({ ...OFF, alias: '', deviceName: '' });
    render(<AnnexNetworkSettingsView />);
    fireEvent.click(screen.getByRole('switch', { name }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent("Couldn't load Annex settings"));
    expect(saveSettings).not.toHaveBeenCalled();
    window.clubhouse.annex.getSettings = vi.fn().mockResolvedValue({ ...ON, alias: 'Saved' });
    fireEvent.click(screen.getByRole('switch', { name }));
    await waitFor(() => expect(saveSettings).toHaveBeenCalledWith(expect.objectContaining({ alias: 'Saved' })));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('builds on the saved settings, so a click before they load keeps the names', async () => {
    window.clubhouse.annex.getSettings = vi.fn().mockResolvedValue({ ...OFF, deviceName: 'Saved Mac', alias: 'Saved' });
    setup({ ...OFF, deviceName: '', alias: '' });
    render(<AnnexNetworkSettingsView />);
    fireEvent.click(screen.getByTestId('annex-network-toggle').querySelector('button')!);
    await waitFor(() => expect(saveSettings).toHaveBeenCalledWith(expect.objectContaining({ deviceName: 'Saved Mac', alias: 'Saved', enableServer: true })));
  });

  it('has one Device name field, showing the alias and saving both names', () => {
    setup(ON);
    render(<AnnexNetworkSettingsView />);
    expect(screen.queryByLabelText('Alias')).not.toBeInTheDocument();
    const field = screen.getByLabelText('Device name');
    expect(field).toHaveValue('Studio');
    fireEvent.change(field, { target: { value: 'Desk' } });
    expect(field).toHaveValue('Desk');
    expect(saveSettings).toHaveBeenLastCalledWith({ ...ON, alias: 'Desk', deviceName: 'Desk' });
    fireEvent.change(field, { target: { value: '' } });
    expect(field).toHaveValue('');
    expect(saveSettings).toHaveBeenLastCalledWith({ ...ON, alias: '', deviceName: 'Studio Mac' });
  });

  it('shows the device name when no alias was saved', () => {
    setup({ ...ON, alias: '' });
    render(<AnnexNetworkSettingsView />);
    expect(screen.getByLabelText('Device name')).toHaveValue('Studio Mac');
  });

  it('shows as on, with its tools, while only one half runs (an older phone setup)', () => {
    setup({ ...OFF, enableServer: true });
    render(<AnnexNetworkSettingsView />);
    expect(screen.getByRole('switch', { name: 'Annex Network on this computer' })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByText('Add a device')).toBeInTheDocument();
    expect(screen.getByTestId('annex-pairing-code')).toBeInTheDocument();
  });

  it('opens Pair again by the device, and offers it only while this computer connects to others', () => {
    const needs: AnnexDevice = { fingerprint: 'm', alias: 'Laptop', icon: 'computer', color: 'indigo', role: 'member', kind: 'desktop', state: 'needs-pairing', pairedAt: '', lastSeen: '', problem: null };
    setup(ON, { devices: [needs] });
    const { unmount } = render(<AnnexNetworkSettingsView />);
    fireEvent.click(screen.getByRole('button', { name: 'Pair again' }));
    expect(screen.getByTestId('pairing-wizard')).toBeInTheDocument();
    unmount();
    setup(OFF, { devices: [needs] });
    render(<AnnexNetworkSettingsView />);
    expect(screen.queryByRole('button', { name: 'Pair again' })).not.toBeInTheDocument();
  });

  it('adds a device by code, link and QR, and pairs with another computer', () => {
    setup(ON);
    render(<AnnexNetworkSettingsView />);
    expect(screen.getByTestId('annex-pairing-code')).toHaveTextContent('123456');
    expect(screen.getByTestId('annex-pairing-link')).toHaveTextContent('clubhousego://pair');
    const fingerprint = screen.getByLabelText('Certificate fingerprint') as HTMLInputElement;
    expect(fingerprint).toHaveValue(STATUS.tlsCertificateFingerprint);
    fireEvent.focus(fingerprint);
    expect(fingerprint.selectionEnd! - fingerprint.selectionStart!).toBe(STATUS.tlsCertificateFingerprint.length);
    fireEvent.click(screen.getByRole('button', { name: 'New code' }));
    expect(regeneratePin).toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Pair with another computer' }));
    expect(screen.getByTestId('pairing-wizard')).toBeInTheDocument();
  });

  it('shows the Annex port, and says when either listener had to move, leaving the other program alone (#3608)', () => {
    setup(ON);
    const { unmount } = render(<AnnexNetworkSettingsView />);
    expect(screen.getByTestId('annex-listener-port')).toHaveTextContent('7432');
    expect(screen.getByTestId('annex-listener-port')).toHaveTextContent('A forward from another computer to this one must reach this port.');
    unmount();
    setup(ON, { status: { ...STATUS, listenerPortsMoved: { main: { preferred: 7400, bound: 7432 }, pairing: { preferred: 7401, bound: 7433 } } } });
    render(<AnnexNetworkSettingsView />);
    expect(screen.getByTestId('annex-listener-port')).toHaveTextContent('Port 7400 was in use by another program when Annex started, so Annex listens on 7432 instead.');
    expect(screen.getByTestId('annex-listener-port')).toHaveTextContent('The other program was left alone.');
    expect(screen.getByTestId('annex-pairing-port-moved')).toHaveTextContent('The identity-hint port 7401 was also in use, so it listens on 7433.');
  });

  it('says the identity-hint port moved on its own without "also" when the main port did not (#3608)', () => {
    setup(ON, { status: { ...STATUS, listenerPortsMoved: { pairing: { preferred: 7401, bound: 7433 } } } });
    render(<AnnexNetworkSettingsView />);
    expect(screen.getByTestId('annex-listener-port')).toHaveTextContent('A forward from another computer to this one must reach this port.');
    expect(screen.getByTestId('annex-pairing-port-moved')).toHaveTextContent('The identity-hint port 7401 was in use by another program when Annex started, so it listens on 7433.');
    expect(screen.getByTestId('annex-pairing-port-moved')).not.toHaveTextContent('also');
  });

  it('offers to allow pairing again only while it is paused', () => {
    setup(ON, { status: { ...STATUS, pairingPaused: true } });
    render(<AnnexNetworkSettingsView />);
    fireEvent.click(screen.getByRole('button', { name: 'Allow pairing again' }));
    expect(allowPairingAgain).toHaveBeenCalled();
  });

  it('shows this computer: name, where it is reachable, the name it is also reachable at, and its certificate code', () => {
    setup(ON);
    render(<AnnexNetworkSettingsView />);
    expect(screen.getByTestId('annex-reachable-hosts')).toHaveTextContent('192.168.1.9');
    fireEvent.change(screen.getByLabelText('Also reachable at'), { target: { value: 'studio.tail1234.ts.net' } });
    expect(saveSettings).toHaveBeenCalledWith(expect.objectContaining({ reachableAs: 'studio.tail1234.ts.net' }));
    expect(screen.getByTestId('annex-certificate-code')).toBeInTheDocument();
  });

  it('lists every device, whichever way it is paired', () => {
    setup(ON, { devices: [
      { fingerprint: 'm', alias: 'Laptop', icon: 'computer', color: 'indigo', role: 'member', kind: 'desktop', state: 'connected', pairedAt: '', lastSeen: '', problem: null },
      { fingerprint: 'p', alias: 'Phone', icon: 'iphone', color: 'indigo', role: 'controller', state: 'offline', pairedAt: '', lastSeen: '', problem: null },
    ] });
    render(<AnnexNetworkSettingsView />);
    expect(screen.getAllByTestId('annex-device-row')).toHaveLength(2);
  });

  it('resets after confirming, and holds the confirmation until the reset finishes', async () => {
    let finish!: () => void;
    purgeServerConfig.mockReturnValueOnce(new Promise<void>((resolve) => { finish = resolve; }));
    setup(ON);
    render(<AnnexNetworkSettingsView />);
    const removeElsewhere = /Remove this computer on your other devices too, then pair again\./;
    expect(screen.getByText(removeElsewhere)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
    expect(screen.getByText(removeElsewhere)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm reset' }));
    expect(screen.getByRole('button', { name: 'Confirm reset' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm reset' }));
    expect(purgeServerConfig).toHaveBeenCalledTimes(1);

    await act(async () => { finish(); });
    expect(screen.queryByRole('button', { name: 'Confirm reset' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Reset' })).toBeEnabled();
    expect(screen.queryByText(/Reset didn.t finish/)).not.toBeInTheDocument();
    expect(screen.getByText(removeElsewhere)).toBeInTheDocument();
  });

  it('keeps the confirmation and says so when the reset fails, without the raw error', async () => {
    purgeServerConfig.mockRejectedValueOnce(new Error('EACCES /somewhere/private'));
    setup(ON);
    const view = render(<AnnexNetworkSettingsView />);
    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm reset' }));
    expect(await screen.findByText(/Reset didn.t finish/)).toHaveAttribute('role', 'alert');
    expect(view.container).not.toHaveTextContent('EACCES');
    expect(view.container).not.toHaveTextContent('/somewhere/private');
    expect(screen.getByRole('button', { name: 'Confirm reset' })).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByText(/Reset didn.t finish/)).not.toBeInTheDocument();
  });
});
