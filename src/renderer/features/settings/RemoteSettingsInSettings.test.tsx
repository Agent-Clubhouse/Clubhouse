import { beforeAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { emptyUsageTotals } from '../../../shared/dispatcher-usage';
import type { AppUpdateRequest, AppUpdateStatus } from '../../../shared/app-update';
import { grantRequestAllowEffect } from '../../../shared/grant-requests';
import type { MobileGrantRequest } from '../../../shared/mobile-control';
import type { RemoteAppSetting, RemoteAppSettings } from '../../../shared/remote-app-settings';
import { RemoteUsageSettingsView } from './RemoteSettingsPages';
import type { UsageSummary } from '../../../shared/usage-summary';
import { RemoteDispatcherSettingsView } from './RemoteDispatcherSettingsView';
import { MainContentView, SettingsPage } from '../../panels/MainContentView';
import { SettingsNav } from '../../chrome/sidebar/SettingsNav';
import { useUIStore } from '../../stores/uiStore';
import { useProjectStore } from '../../stores/projectStore';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { useAnnexStore } from '../../stores/annexStore';
import { namespacedProjectId, useRemoteProjectStore } from '../../stores/remoteProjectStore';
import { useChromeStore } from '../../chrome/chromeStore';
import { useDispatcherStore } from '../dispatcher/dispatcherStore';
import { useRemoteDispatcherSelection } from '../dispatcher/remoteDispatcherSelection';
import { DISPATCHER_OFF } from '../../../shared/dispatcher-types';
import { remoteCommand, remoteCommandOrPending, remoteRead } from '../../services/remote-commands';
import { REMOTE_UPDATE_CHECK_PENDING_MS } from './RemoteUpdatesSettingsView';
import { useSettingsHostStore } from './settingsHostStore';

vi.mock('../../services/remote-commands', () => ({ remoteCommand: vi.fn(), remoteCommandOrPending: vi.fn(), remoteRead: vi.fn() }));

const rev = (c = 'a') => c.repeat(64);
const appSettings = (catalog: RemoteAppSetting[] = []): RemoteAppSettings => ({
  version: 1,
  revision: rev('a'),
  richChatContent: { stored: true, effective: true, source: 'saved' },
  startup: { safeMode: false },
  catalog,
});

const dispatcherData = () => ({
  agentId: 'host-dispatcher',
  behavior: { value: 'standard', choices: [{ id: 'standard', label: 'Standard' }] },
  identity: { name: { value: 'Host Dispatcher', maxLength: 80 }, color: { value: 'blue' }, emoji: { value: null } },
  personality: { value: { preset: 'custom', text: 'Keep custom host text.' }, maxLength: 4000 },
  models: {
    byHand: false,
    note: 'Model note',
    roles: [{ id: 'chat', label: 'Talking with you', pick: { provider: 'codex-cli', model: 'host-model', effort: null, contextWindow: null } }],
  },
  usage: { day: '2026-12-02', conversations: { ...emptyUsageTotals(), turns: 3, input: 1200 }, background: emptyUsageTotals() },
  clearChat: { expectedState: 'clear-token' },
  forgetEverything: { expectedState: 'forget-token' },
});

const routingData = () => ({
  revision: 'revision-1',
  auto: { scopes: { app: { value: false, editable: true } } },
  copilotAuto: true,
  providers: {
    'codex-cli': {
      autoEligible: true,
      cells: { medium: { editable: true, effective: { model: 'host-model', effort: null } } },
      choices: { models: [{ id: 'host-model', label: 'Host model', efforts: ['high'] }, { id: 'other-model', label: 'Other model', efforts: [] }] },
    },
  },
});

const withRules = (id = 'host-rule') => ({
  ...routingData(),
  serverTime: '2026-12-03T12:00:00.000Z',
  autoRules: {
    editable: true,
    rules: [{
      id,
      provider: 'codex-cli',
      startMs: Date.parse('2026-12-03T11:00:00Z'),
      endMs: Date.parse('2026-12-03T13:00:00Z'),
      createdAtMs: 0,
      zone: 'America/Los_Angeles',
    }],
  },
});

const withBudget = () => ({
  ...routingData(),
  serverTime: '2026-12-03T12:00:00.000Z',
  autoBudget: {
    invalid: false,
    policy: { version: 1, enabled: true, reserves: { 'claude-code': 30, 'codex-cli': 0 } },
  },
  providers: {
    'codex-cli': {
      ...routingData().providers['codex-cli'],
      enabled: true,
      available: false,
      autoCandidate: false,
    },
  },
});

const miniProjectId = namespacedProjectId('mini', 'proj-mini');
const studioProjectId = namespacedProjectId('studio', 'proj-studio');

// These views load on first open; have them ready so tests see the page at once.
beforeAll(async () => { await SettingsPage.preload(); });

function seedSatellites() {
  useAnnexClientStore.setState({
    satellites: [
      {
        id: 'mini',
        alias: 'Mac Mini',
        fingerprint: 'fp-mini',
        state: 'connected',
        connectionGeneration: 1,
        snapshot: { dispatcher: { enabled: true } } as never,
        host: '127.0.0.1',
        mainPort: 1,
        pairingPort: 2,
        icon: '',
        color: 'blue',
        lastError: null,
      },
      {
        id: 'studio',
        alias: 'Mac Studio',
        fingerprint: 'fp-studio',
        state: 'connected',
        connectionGeneration: 1,
        snapshot: { dispatcher: { enabled: true } } as never,
        host: '127.0.0.2',
        mainPort: 1,
        pairingPort: 2,
        icon: '',
        color: 'emerald',
        lastError: null,
      },
    ],
  });
  useRemoteProjectStore.setState({
    satelliteProjects: {
      mini: [{ id: miniProjectId, name: 'Mini Repo', path: '/srv/mini', remote: true, satelliteId: 'mini', satelliteName: 'Mac Mini' }],
      studio: [{ id: studioProjectId, name: 'Studio Repo', path: '/srv/studio', remote: true, satelliteId: 'studio', satelliteName: 'Mac Studio' }],
    },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  useChromeStore.setState({ pinnedProjectIds: [], newAgent: null });
  useDispatcherStore.getState().setState(DISPATCHER_OFF);
  useRemoteDispatcherSelection.getState().select(null);
  useProjectStore.setState({
    projects: [{ id: 'local-proj', name: 'Local App', path: '/local' }],
    activeProjectId: 'local-proj',
    projectsLoaded: true,
  });
  useUIStore.setState({
    explorerTab: 'agents',
    previousExplorerTab: null,
    activeHostId: null,
    dispatcherOpen: false,
    settingsContext: 'app',
    settingsSubPage: 'dispatcher',
  });
  useSettingsHostStore.setState({ hostId: null });
  useAnnexClientStore.setState({ satellites: [] });
  useRemoteProjectStore.setState({ satelliteProjects: {} });

  vi.mocked(remoteRead).mockImplementation(async (_id, resource) => (resource === 'dispatcher-settings' ? dispatcherData() : routingData()) as never);
  vi.mocked(remoteCommand).mockReset();
  vi.mocked(remoteCommandOrPending).mockReset();

  window.clubhouse.annexClient.getAppSettings = vi.fn(async () => appSettings());
  window.clubhouse.annexClient.patchAppSettings = vi.fn(async () => appSettings());
  window.clubhouse.annexClient.onSatelliteEvent = vi.fn(() => () => {});
  window.clubhouse.annexClient.getAgentAppDefaults = vi.fn(async () => ({ version: 1, state: 'unavailable', reason: 'unreadable' } as never));
  window.clubhouse.annexClient.getNotificationSettings = vi.fn(async () => ({ version: 1, state: 'unavailable', reason: 'invalid' } as never));
  window.clubhouse.annexClient.getManagedLibrary = vi.fn(async (_h, q) => ({
    version: 1,
    state: 'recorded',
    kind: q.kind,
    offset: 0,
    total: 1,
    next: null,
    selection: 'sel-1',
    rows: [{ id: 'part-1', name: 'Shared Prompt', revision: 2, builtin: false, source: 'user', description: 'Host note' }],
  } as never));
  window.clubhouse.annexClient.getOtherAppPreferences = vi.fn(async () => ({
    version: 1,
    update: { version: 1, state: 'unavailable', reason: 'unreadable' },
    clipboard: { version: 1, state: 'recorded', clipboardCompat: { stored: { state: 'stored', value: true }, default: { value: false, platform: 'darwin' }, resolved: { state: 'resolved', value: true, source: 'saved' } } },
    editor: {
      version: 1,
      editorCommand: { stored: { state: 'stored', value: 'code' }, default: 'code', resolved: { state: 'resolved', value: 'code', source: 'saved' } },
      editorName: { stored: { state: 'stored', value: 'VS Code' }, default: 'VS Code', resolved: { state: 'resolved', value: 'VS Code', source: 'saved' } },
    },
  } as never));
  window.clubhouse.annexClient.projectManagement = vi.fn(async () => ({ status: 'completed', computer: 'Mac Mini', imports: [] } as never));
  window.clubhouse.annexClient.helperSettings = vi.fn(async () => ({
    defaultTemplate: 'default',
    templateChoice: false,
    globalHelperCap: 10,
    templates: [{ id: 'default', name: 'Default' }],
  }));
  window.clubhouse.annexClient.actionsCatalog = vi.fn(async () => ({
    actions: [],
    usage: [],
    context: { projects: [], agents: [], devices: [], groupProjects: [], orchestrators: [] },
  }));
  window.clubhouse.annexClient.folderSettingsRead = vi.fn(async () => ({ settings: [], truncated: false } as never));
  window.clubhouse.annexClient.hostAvailability = vi.fn(async () => ({
    revision: rev('b'),
    keepAwake: { supported: true, requested: false, active: false },
    startAtLogin: { supported: true, openAtLogin: false, status: 'disabled' },
  } as never));
  window.clubhouse.annexClient.startupStatus = vi.fn(async () => ({ phase: 'ready', safeMode: false } as never));
  window.clubhouse.project.listImports = vi.fn(async () => ({ ok: true as const, value: [] }));
});

afterEach(() => {
  cleanup();
  useSettingsHostStore.setState({ hostId: null });
});

describe('Settings computer selector and Editing label (#4700)', () => {
  it('hides the computer selector when no paired computers exist', () => {
    useUIStore.setState({ explorerTab: 'settings', settingsSubPage: 'updates' });
    render(<MainContentView />);
    expect(screen.queryByTestId('settings-host-bar')).not.toBeInTheDocument();
  });

  it('defaults to the currently displayed paired computer when entering Settings and shows persistent Editing label', async () => {
    seedSatellites();
    useProjectStore.setState({ activeProjectId: miniProjectId });
    useUIStore.setState({ explorerTab: 'agents', activeHostId: 'mini', settingsSubPage: 'dispatcher' });

    act(() => { useUIStore.getState().toggleSettings(); });

    render(<MainContentView />);
    expect(screen.getByTestId('settings-host-bar')).toBeVisible();
    expect(screen.getByTestId('settings-computer-select')).toHaveValue('mini');
    expect(screen.getByTestId('settings-editing-label')).toHaveTextContent('Editing Mac Mini');
    expect(await screen.findByRole('textbox', { name: 'Dispatcher name' })).toHaveValue('Host Dispatcher');
    expect(remoteRead).toHaveBeenCalledWith('mini', 'dispatcher-settings');
  });

  it('defaults to this computer when entering Settings from a local project', () => {
    seedSatellites();
    useProjectStore.setState({ activeProjectId: 'local-proj' });
    useUIStore.setState({ explorerTab: 'agents', activeHostId: null, settingsSubPage: 'updates' });

    act(() => { useUIStore.getState().toggleSettings(); });

    render(<MainContentView />);
    expect(screen.getByTestId('settings-computer-select')).toHaveValue('');
    expect(screen.getByTestId('settings-editing-label')).toHaveTextContent('Editing this computer');
    expect(remoteRead).not.toHaveBeenCalled();
  });

  it('defaults to the selected remote Dispatcher computer when entering Settings from Dispatcher', () => {
    seedSatellites();
    useDispatcherStore.getState().setState({ ...DISPATCHER_OFF, enabled: true, flagOn: true, agentId: 'work', path: '/w', chatAgentId: 'disp', chatPath: '/c', config: null });
    useRemoteDispatcherSelection.getState().select('FP-STUDIO');
    useUIStore.setState({ explorerTab: 'agents', activeHostId: 'mini', dispatcherOpen: true, settingsSubPage: 'updates' });

    act(() => { useUIStore.getState().toggleSettings(); });

    render(<MainContentView />);
    expect(screen.getByTestId('settings-computer-select')).toHaveValue('studio');
    expect(screen.getByTestId('settings-editing-label')).toHaveTextContent('Editing Mac Studio');
  });

  it('switches computers inside Settings, updates the Editing label, swaps SettingsNav projects, and falls back on unpairing', async () => {
    seedSatellites();
    useUIStore.setState({ explorerTab: 'settings', settingsContext: 'app', settingsSubPage: 'dispatcher' });
    useSettingsHostStore.getState().setHostId('mini');

    render(<><SettingsNav /><MainContentView /></>);
    expect(screen.getByTestId('settings-editing-label')).toHaveTextContent('Editing Mac Mini');
    expect(screen.getByTestId(`settings-nav-project-${miniProjectId}`)).toBeInTheDocument();
    expect(screen.queryByTestId('settings-nav-project-local-proj')).not.toBeInTheDocument();

    // Open a remote project, then switch to another computer: project context resets cleanly to app.
    fireEvent.click(screen.getByTestId(`settings-nav-project-${miniProjectId}`));
    expect(useUIStore.getState().settingsContext).toBe(miniProjectId);

    fireEvent.change(screen.getByTestId('settings-computer-select'), { target: { value: 'studio' } });
    expect(screen.getByTestId('settings-editing-label')).toHaveTextContent('Editing Mac Studio');
    expect(useUIStore.getState().settingsContext).toBe('app');
    expect(screen.getByTestId(`settings-nav-project-${studioProjectId}`)).toBeInTheDocument();

    // Switch back to this computer.
    fireEvent.change(screen.getByTestId('settings-computer-select'), { target: { value: '' } });
    expect(screen.getByTestId('settings-editing-label')).toHaveTextContent('Editing this computer');
    expect(screen.getByTestId('settings-nav-project-local-proj')).toBeInTheDocument();

    // Select Mac Mini again and then unpair it: falls back to this computer.
    fireEvent.change(screen.getByTestId('settings-computer-select'), { target: { value: 'mini' } });
    expect(screen.getByTestId('settings-editing-label')).toHaveTextContent('Editing Mac Mini');
    act(() => {
      useAnnexClientStore.setState((s) => ({ satellites: s.satellites.filter((sat) => sat.id !== 'mini') }));
    });
    expect(useSettingsHostStore.getState().hostId).toBeNull();
    expect(screen.getByTestId('settings-editing-label')).toHaveTextContent('Editing this computer');
  });

  it('marks an offline or needs-pairing computer clearly in the header without firing remote reads', () => {
    seedSatellites();
    useAnnexClientStore.setState((s) => ({
      satellites: s.satellites.map((sat) => (sat.id === 'mini' ? { ...sat, state: 'disconnected' as const } : sat)),
    }));
    useUIStore.setState({ explorerTab: 'settings', settingsContext: 'app', settingsSubPage: 'dispatcher' });
    useSettingsHostStore.getState().setHostId('mini');

    render(<MainContentView />);
    expect(screen.getByTestId('settings-editing-label')).toHaveTextContent('Editing Mac Mini');
    expect(screen.getByTestId('settings-host-status')).toHaveTextContent('Offline');
    expect(remoteRead).not.toHaveBeenCalled();

    act(() => {
      useAnnexClientStore.setState((s) => ({
        satellites: s.satellites.map((sat) => (sat.id === 'mini' ? { ...sat, state: 'connected' as const, needsPairing: true } : sat)),
      }));
    });
    expect(screen.getByTestId('settings-host-status')).toHaveTextContent('Needs pairing');
    expect(remoteRead).not.toHaveBeenCalled();
  });

  it('keeps the active Settings page and Annex pairing confirmation mounted when satellites transition 0 -> 1 -> 0', async () => {
    const tlsFp = Array(32).fill('AB').join(':');
    useAnnexStore.setState({
      settings: { enableServer: true, enableClient: true, deviceName: 'Controller Mac', alias: 'Controller', icon: 'computer', color: 'indigo', autoReconnect: true },
      status: {
        advertising: true, port: 7432, pin: '123456', connectedCount: 0, fingerprint: 'ctrl-fp', alias: 'Controller', icon: 'computer', color: 'indigo',
        pairingUrl: 'clubhousego://pair?v=1&host=127.0.0.1&port=7432', pairingHosts: ['127.0.0.1'], tlsCertificateFingerprint: tlsFp,
      },
      devices: [],
      loadSettings: vi.fn(),
      loadStatus: vi.fn(),
      loadDevices: vi.fn(),
    } as never);
    useAnnexClientStore.setState({
      satellites: [],
      discoveredServices: [],
      loadSatellites: vi.fn(),
      scan: vi.fn(),
      loadDiscovered: vi.fn(),
      pairWithEndpoint: vi.fn(async () => {
        // Pairing succeeds and broadcasts the first paired satellite (0 -> 1).
        useAnnexClientStore.setState({
          satellites: [{
            id: 'sat-a',
            alias: 'Studio A',
            fingerprint: 'fp-sat-a',
            state: 'connected',
            snapshot: null,
            host: '127.0.0.1',
            mainPort: 7432,
            pairingPort: 7433,
            icon: 'computer',
            color: 'indigo',
            lastError: null,
          }],
        });
        return { success: true, alias: 'Studio A' };
      }),
    } as never);

    useUIStore.setState({ explorerTab: 'settings', settingsContext: 'app', settingsSubPage: 'annex' });
    render(<MainContentView />);

    expect(screen.queryByTestId('settings-host-bar')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Pair with another computer' }));
    fireEvent.click(screen.getByRole('button', { name: 'Pair without a link' }));
    const wizard = screen.getByTestId('pairing-wizard');
    fireEvent.change(within(wizard).getByLabelText('Address and port', { exact: true }), { target: { value: '127.0.0.1:7432' } });
    fireEvent.change(within(wizard).getByLabelText('Certificate fingerprint', { exact: true }), { target: { value: tlsFp } });
    fireEvent.change(within(wizard).getByLabelText('One-time code', { exact: true }), { target: { value: '654321' } });
    fireEvent.click(within(wizard).getByRole('button', { name: 'Pair manually' }));

    // The PairingWizard confirmation and Done button must survive the 0 -> 1 satellite transition.
    expect(await screen.findByText(/^Paired with Studio A/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Done' })).toBeInTheDocument();
    expect(screen.getByTestId('settings-host-bar')).toBeVisible();
    expect(screen.getByTestId('settings-editing-label')).toHaveTextContent('Editing this computer');

    // Removing the last paired device (1 -> 0) must also keep the wizard mounted until dismissed.
    act(() => {
      useAnnexClientStore.setState({ satellites: [] });
    });
    expect(screen.queryByTestId('settings-host-bar')).not.toBeInTheDocument();
    expect(screen.getByText(/^Paired with Studio A/)).toBeInTheDocument();
  });
});

describe('Remote Dispatcher page inside regular Settings (#4700)', () => {
  beforeEach(() => {
    seedSatellites();
    useUIStore.setState({ explorerTab: 'settings', settingsContext: 'app', settingsSubPage: 'dispatcher' });
    useSettingsHostStore.getState().setHostId('mini');
  });

  it('edits Dispatcher identity, preserves refused drafts, confirms Clear chat and Forget everything, and never touches local IPC', async () => {
    const localUsage = vi.spyOn(window.clubhouse.dispatcher, 'getUsage');
    render(<MainContentView />);

    const name = await screen.findByRole('textbox', { name: 'Dispatcher name' });
    expect(name).toHaveValue('Host Dispatcher');
    expect(screen.getByRole('table', { name: 'Dispatcher usage on Mac Mini' })).toBeInTheDocument();
    expect(localUsage).not.toHaveBeenCalled();

    vi.mocked(remoteCommand)
      .mockRejectedValueOnce(new Error('Host refuses stale settings'))
      .mockResolvedValueOnce({ ...dispatcherData(), identity: { ...dispatcherData().identity, name: { value: 'Changed', maxLength: 80 } } });
    fireEvent.change(name, { target: { value: 'Changed' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save Dispatcher settings' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Host refuses stale settings');
    expect(name).toHaveValue('Changed');

    fireEvent.click(screen.getByRole('button', { name: 'Save Dispatcher settings' }));
    expect(await screen.findByText('Host confirmed the Dispatcher settings.')).toBeInTheDocument();
    expect(remoteCommand).toHaveBeenLastCalledWith('mini', { type: 'dispatcher.update', name: 'Changed' });

    // Confirm Forget everything with expectedState.
    vi.mocked(remoteCommand).mockResolvedValueOnce({ removed: 1 });
    fireEvent.click(screen.getByRole('button', { name: 'Forget everything' }));
    expect(remoteCommand).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByTestId('confirm-destructive-confirm'));
    await waitFor(() => expect(remoteCommand).toHaveBeenLastCalledWith('mini', { type: 'dispatcher.forgetEverything', expectedState: 'forget-token' }));
  });

  it.each([
    { label: 'Forget everything', action: 'forgetEverything' as const, token: 'forget-token' },
    { label: 'Clear chat', action: 'clearChat' as const, token: 'clear-token' },
  ])('keeps the reviewed token for $label across a settings refresh', async ({ label, action, token }) => {
    render(<MainContentView />);
    fireEvent.click(await screen.findByRole('button', { name: label }));
    fireEvent.click(screen.getByTestId('confirm-destructive-cancel'));
    expect(remoteCommand).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: label }));
    if (action === 'forgetEverything') {
      expect(screen.getByText(/This removes the Dispatcher’s memory and any news waiting for the next check-in from that computer\. If that computer supports it, Clubhouse removes old damaged copies when it’s safe and tells you if any remain\. This cannot be undone/)).toBeInTheDocument();
    }
    const refreshed = dispatcherData();
    refreshed.identity.name.value = 'Refreshed host name';
    refreshed[action].expectedState = 'refreshed-token';
    vi.mocked(remoteRead).mockResolvedValue(refreshed as never);
    fireEvent.click(screen.getByText('Refresh host settings'));
    await waitFor(() => expect(screen.getByDisplayValue('Refreshed host name')).toBeInTheDocument());

    vi.mocked(remoteCommand).mockRejectedValueOnce(Object.assign(new Error('This changed since you were asked. Check again and confirm.'), { code: 'stale_state' }));
    fireEvent.click(screen.getByTestId('confirm-destructive-confirm'));
    expect(await screen.findByRole('alert')).toHaveTextContent('This changed since you were asked.');
    expect(remoteCommand).toHaveBeenCalledTimes(1);
    expect(remoteCommand).toHaveBeenCalledWith('mini', { type: `dispatcher.${action}`, expectedState: token });
  });

  it('refuses the open confirmation when another host takes its place', async () => {
    const { rerender } = render(<RemoteDispatcherSettingsView satelliteId="mini" hostName="Mac Mini" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Forget everything' }));
    const next = dispatcherData();
    next.identity.name.value = 'Second host';
    vi.mocked(remoteRead).mockResolvedValue(next as never);
    rerender(<RemoteDispatcherSettingsView satelliteId="studio" hostName="Mac Studio" />);
    await screen.findByDisplayValue('Second host');
    fireEvent.click(screen.getByTestId('confirm-destructive-confirm'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Reload the host settings before confirming this action.');
    expect(remoteCommand).not.toHaveBeenCalled();
  });

  it.each([false, true])('explains a null Forget everything token with Dispatcher enabled: %s', async (enabled) => {
    vi.mocked(remoteRead).mockResolvedValueOnce((enabled
      ? { ...dispatcherData(), forgetEverything: { expectedState: null } }
      : { error: 'dispatcher_off', forgetEverything: { expectedState: null } }) as never);
    render(<MainContentView />);

    expect(await screen.findByRole('button', { name: 'Forget everything' })).toBeDisabled();
    expect(screen.getByText('Forget everything is currently unavailable. Refresh host settings to check again.')).toBeInTheDocument();
    if (enabled) expect(screen.getByRole('button', { name: 'Clear chat' })).toBeEnabled();
  });

  it('shows a host warning about retained copies only for a confirmed memory reset', async () => {
    render(<MainContentView />);
    const button = await screen.findByRole('button', { name: 'Forget everything' });
    expect(screen.getByText(/Clears the Dispatcher’s memory on that computer and any news waiting for its next check-in\. If that computer supports it, Clubhouse removes old damaged copies when it’s safe and tells you if any remain\./)).toBeVisible();
    vi.mocked(remoteCommand).mockResolvedValueOnce({ removed: 1, heldNews: 0, damagedCopiesKept: true });
    fireEvent.click(button);
    expect(screen.queryByText(/left some old copies/)).toBeNull();
    fireEvent.click(screen.getByTestId('confirm-destructive-confirm'));
    expect(await screen.findByText(/memory was reset on that computer/)).toHaveTextContent('Clubhouse left some old copies in place because it couldn’t remove them safely.');
    expect(remoteCommand).toHaveBeenCalledWith('mini', { type: 'dispatcher.forgetEverything', expectedState: 'forget-token' });
  });

  it('reads a new confirmation after a reset that failed, so the next try works (#6754)', async () => {
    render(<MainContentView />);
    const forget = await screen.findByRole('button', { name: 'Forget everything' });
    vi.mocked(remoteCommand).mockRejectedValueOnce(new Error('The host could not finish.')).mockResolvedValueOnce({ removed: 1 });
    vi.mocked(remoteRead).mockResolvedValue({ ...dispatcherData(), forgetEverything: { expectedState: 'second-token' } } as never);

    fireEvent.click(forget);
    fireEvent.click(screen.getByTestId('confirm-destructive-confirm'));
    expect(await screen.findByRole('alert')).toHaveTextContent('The host could not finish.');
    expect(remoteCommand).toHaveBeenLastCalledWith('mini', { type: 'dispatcher.forgetEverything', expectedState: 'forget-token' });

    await waitFor(() => expect(forget).toBeEnabled());
    fireEvent.click(forget);
    fireEvent.click(screen.getByTestId('confirm-destructive-confirm'));
    expect(await screen.findByText('Host confirmed its memory was forgotten.')).toBeInTheDocument();
    expect(remoteCommand).toHaveBeenLastCalledWith('mini', { type: 'dispatcher.forgetEverything', expectedState: 'second-token' });
  });

  it('fences Dispatcher usage across connection generation renewal and pairing ABA', async () => {
    render(<MainContentView />);
    await screen.findByRole('table', { name: 'Dispatcher usage on Mac Mini' });

    const original = useAnnexClientStore.getState().satellites;
    act(() => useAnnexClientStore.setState({ satellites: original.map((s) => ({ ...s, connectionGeneration: 2 })) }));
    expect(screen.queryByRole('table', { name: 'Dispatcher usage on Mac Mini' })).not.toBeInTheDocument();

    // Returning to the original generation does not resurrect stale usage.
    act(() => useAnnexClientStore.setState({ satellites: original }));
    expect(screen.queryByRole('table', { name: 'Dispatcher usage on Mac Mini' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Refresh host settings' }));
    await screen.findByRole('table', { name: 'Dispatcher usage on Mac Mini' });
  });

  it('offers Forget everything while Dispatcher is off with confirmation (#4663)', async () => {
    useAnnexClientStore.setState((s) => ({
      satellites: s.satellites.map((sat) => (sat.id === 'mini' ? { ...sat, snapshot: { dispatcher: { enabled: false } } as never } : sat)),
    }));
    vi.mocked(remoteRead).mockResolvedValueOnce({ error: 'dispatcher_off', forgetEverything: { expectedState: 'off-token' } } as never);
    render(<MainContentView />);
    const forgetBtn = await screen.findByRole('button', { name: 'Forget everything' });
    expect(screen.queryByRole('button', { name: 'Clear chat' })).not.toBeInTheDocument();
    vi.mocked(remoteCommand).mockResolvedValueOnce({ removed: 1 });
    fireEvent.click(forgetBtn);
    fireEvent.click(screen.getByTestId('confirm-destructive-confirm'));
    await waitFor(() => expect(remoteCommand).toHaveBeenCalledWith('mini', { type: 'dispatcher.forgetEverything', expectedState: 'off-token' }));
  });
});

describe('Remote Smart routing page inside regular Settings (#4700)', () => {
  beforeEach(() => {
    seedSatellites();
    useUIStore.setState({ explorerTab: 'settings', settingsContext: 'app', settingsSubPage: 'smart-selection' });
    useSettingsHostStore.getState().setHostId('mini');
  });

  it('saves helper options and presets with revision, keeps unsaved presets across option saves, and clears CLI safely', async () => {
    render(<MainContentView />);
    const autoSwitch = await screen.findByRole('switch', { name: 'Allow automatic CLI selection' });

    fireEvent.change(screen.getByRole('combobox', { name: 'Helper CLI' }), { target: { value: 'codex-cli' } });
    fireEvent.change(screen.getByRole('combobox', { name: 'Helper model' }), { target: { value: 'other-model' } });

    fireEvent.click(autoSwitch);
    vi.mocked(remoteCommand).mockResolvedValueOnce({ ...routingData(), revision: 'revision-2', auto: { scopes: { app: { value: true, editable: true } } } });
    fireEvent.click(screen.getByRole('button', { name: 'Save helper options' }));
    await screen.findByText('Host confirmed the helper presets.');
    expect(remoteCommand).toHaveBeenLastCalledWith('mini', { type: 'helperRouting.update', scope: 'app', revision: 'revision-1', auto: true });
    expect(screen.getByRole('combobox', { name: 'Helper model' })).toHaveValue('other-model');

    vi.mocked(remoteCommand).mockResolvedValueOnce(routingData());
    fireEvent.click(screen.getByRole('button', { name: 'Save helper preset' }));
    await waitFor(() => expect(remoteCommand).toHaveBeenLastCalledWith('mini', {
      type: 'helperRouting.update',
      scope: 'app',
      revision: 'revision-2',
      cells: [{ provider: 'codex-cli', difficulty: 'medium', model: 'other-model', effort: null }],
    }));

    fireEvent.change(screen.getByRole('combobox', { name: 'Helper CLI' }), { target: { value: '' } });
    expect(screen.queryByRole('combobox', { name: 'Helper model' })).not.toBeInTheDocument();
  });

  it('fences quota, scheduled rules, and Auto budget across connection generation changes', async () => {
    const combined = {
      ...withRules(),
      autoBudget: withBudget().autoBudget,
      providers: {
        'codex-cli': {
          ...withRules().providers['codex-cli'],
          ...withBudget().providers['codex-cli'],
          quota: { state: 'known', source: 'cli_query', asOf: withRules().serverTime, weekly: { usedPercent: 42, resetsAt: null } },
        },
      },
    };
    vi.mocked(remoteRead).mockResolvedValue(combined as never);

    render(<MainContentView />);
    expect(await screen.findByRole('table', { name: 'Routing rules on Mac Mini' })).toBeInTheDocument();
    expect(screen.getByRole('table', { name: 'Helper provider quota on Mac Mini' })).toHaveTextContent('42% used');
    expect(screen.getByRole('table', { name: 'Auto budget and providers on Mac Mini' })).toHaveTextContent('30% (saved)');

    act(() => useAnnexClientStore.setState((s) => ({ satellites: s.satellites.map((sat) => ({ ...sat, connectionGeneration: 2 })) })));
    expect(screen.queryByRole('table')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Refresh host settings' }));
    await screen.findByRole('table', { name: 'Routing rules on Mac Mini' });
    expect(screen.getAllByRole('table')).toHaveLength(3);
  });
});

describe('Remote Updates, App catalog pages, Repository imports, and read-only inventory reasons (#4700)', () => {
  beforeEach(() => {
    seedSatellites();
    useUIStore.setState({ explorerTab: 'settings', settingsContext: 'app', settingsSubPage: 'updates' });
    useSettingsHostStore.getState().setHostId('mini');
  });

  describe('inline remote update approval (#5790)', () => {
    const version = '0.43.0-beta.19';
    const update = { version, workingAgents: [{ agentId: 'build', name: 'Builder' }] };
    const grant: MobileGrantRequest = {
      requestId: 'gr_update', kind: 'call', projectId: '__app__', agent: { agentId: '__app__', name: 'Clubhouse' },
      update, actions: ['app.update'], actionLabels: ['Update Clubhouse'], where: 'the app', toolName: 'request_app_update',
      target: null, summary: 'Requests an update.', detail: null, arguments: JSON.stringify({ version }), reason: null,
      allowEffect: grantRequestAllowEffect({ kind: 'call', update }), answers: ['allow_once', 'decline'],
      requestedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    };
    let receipt = 0;
    function publish(id: string, grantRequests: MobileGrantRequest[], state: AppUpdateRequest['state'] | null = 'pending_approval', reason: string | null = null) {
      const appUpdate: AppUpdateStatus = {
        state: 'ready', currentVersion: '0.43.0-beta.18', availableVersion: version, reason, downloadProgress: 100,
        request: state && { requestId: grant.requestId, version, state, error: null, expiresAt: grant.expiresAt },
      };
      useAnnexClientStore.setState((s) => ({
        satellites: s.satellites.map((sat) => sat.id === id
          ? { ...sat, snapshotReceipt: `receipt-${++receipt}`, snapshot: { ...sat.snapshot!, appUpdate, grantRequests } } : sat),
      }));
      return appUpdate;
    }

    function dropMiniReceipt() {
      // session:paused retains the snapshot and connection generation until a fresh receipt arrives.
      act(() => useAnnexClientStore.setState((s) => ({
        satellites: s.satellites.map((sat) => sat.id === 'mini' ? { ...sat, snapshotReceipt: undefined } : sat),
      })));
      expect(screen.queryByTestId('dispatcher-remote-approval')).toBeNull();
      expect(screen.queryByText('Waiting for approval')).toBeNull();
    }

    let listener: (event: { satelliteId: string; type: string; payload: unknown }) => void;
    beforeEach(() => {
      window.clubhouse.dispatcher.answerRemoteApproval = vi.fn(async () => {});
      vi.mocked(window.clubhouse.annexClient.onSatelliteEvent).mockImplementation((callback) => {
        listener = callback;
        return () => {};
      });
    });

    it.each(['pending_approval', 'waiting_for_idle'] as const)('withholds a retained review until a fresh %s snapshot on reconnect', async (state) => {
      publish('mini', [grant]);
      render(<MainContentView />);
      await screen.findByRole('button', { name: 'Restart now' });
      const reconnect = (connection: 'disconnected' | 'connected') => useAnnexClientStore.setState((s) => ({
        satellites: s.satellites.map((sat) => sat.id === 'mini'
          ? { ...sat, state: connection, snapshotReceipt: undefined, connectionGeneration: 2 } : sat),
      }));
      act(() => reconnect('disconnected'));
      act(() => reconnect('connected'));
      expect(screen.queryByTestId('dispatcher-remote-approval')).toBeNull();
      act(() => { publish('mini', state === 'pending_approval' ? [grant] : [], state); });
      if (state === 'pending_approval') {
        expect(screen.getByRole('button', { name: 'Restart now' })).toBeEnabled();
      } else {
        expect(screen.getByText('Waiting for idle agents')).toBeInTheDocument();
        expect(screen.queryByTestId('dispatcher-remote-approval')).toBeNull();
      }
      expect(window.clubhouse.dispatcher.answerRemoteApproval).not.toHaveBeenCalled();
    });

    it.each([
      ['Restart when idle', 'when_idle', 'waiting_for_idle'],
      ['Restart now', 'now', 'restarting'],
    ] as const)('reviews only the selected computer and sends %s through the human approval IPC', async (label, mode, state) => {
      publish('studio', [{ ...grant, update: { version, workingAgents: [{ agentId: 'other', name: 'Studio agent' }] } }]);
      publish('mini', [grant]);
      render(<MainContentView />);
      const card = await screen.findByTestId('dispatcher-remote-approval');
      expect(card).toHaveTextContent(`Update Clubhouse to ${version} on Mac Mini.`);
      expect(card).toHaveTextContent('Working agents: Builder');
      expect(card).toHaveTextContent('Restart now interrupts the listed working agents');
      expect(card).not.toHaveTextContent('Studio agent');
      expect(screen.queryByRole('button', { name: 'Request update' })).toBeNull();
      fireEvent.click(within(card).getByRole('button', { name: label }));
      await waitFor(() => expect(card).not.toBeInTheDocument());
      expect(window.clubhouse.dispatcher.answerRemoteApproval).toHaveBeenCalledWith('fp-mini', grant.requestId, 'allow_once', undefined, mode);
      expect(remoteCommand).not.toHaveBeenCalled();
      // The receipt can arrive before the host's status. Keep the old card gone in the meantime.
      expect(screen.queryByText('Waiting for approval')).toBeNull();
      act(() => { publish('mini', [], state); });
      expect(screen.queryByTestId('dispatcher-remote-approval')).toBeNull();
      expect(screen.getByText(mode === 'when_idle' ? 'Waiting for idle agents' : 'Restarting')).toBeInTheDocument();
      if (mode === 'when_idle') {
        vi.mocked(remoteCommand).mockResolvedValueOnce({ requestId: grant.requestId, state: 'cancelled', version });
        fireEvent.click(screen.getByRole('button', { name: 'Cancel update request' }));
        await screen.findByText('Cancelled');
        expect(remoteCommand).toHaveBeenCalledWith('mini', { type: 'app.update.cancel', requestId: grant.requestId });
      }
    });

    it('ignores another machine, version, request, owner and unoffered answers until the matching row arrives', async () => {
      publish('studio', [grant]);
      publish('mini', [
        { ...grant, update: { ...update, version: '0.43.0-beta.20' } },
        { ...grant, requestId: 'gr_other' },
        { ...grant, agent: { agentId: 'agent', name: 'Agent' } },
        { ...grant, projectId: 'project' },
        { ...grant, answers: ['decline'] },
      ]);
      render(<MainContentView />);
      expect(await screen.findByTestId('remote-update-error')).toHaveTextContent('No matching approval');
      expect(screen.queryByText('Waiting for approval')).toBeNull();
      expect(screen.queryByTestId('dispatcher-remote-approval')).toBeNull();
      act(() => { publish('mini', [grant]); });
      expect(screen.queryByTestId('remote-update-error')).toBeNull();
      expect(screen.getByText('Waiting for approval')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Restart now' })).toBeEnabled();
      expect(window.clubhouse.dispatcher.answerRemoteApproval).not.toHaveBeenCalled();
    });

    // Exercise the real receipt decoder, with only the Annex IPC stubbed.
    async function requestWithReply(reply: unknown) {
      publish('mini', [], null);
      const commands = await vi.importActual<typeof import('../../services/remote-commands')>('../../services/remote-commands');
      vi.mocked(remoteCommand).mockImplementationOnce(commands.remoteCommand);
      window.clubhouse.annexClient.chatCommand = vi.fn(async () => {
        if (reply instanceof Error) throw reply;
        return reply;
      });
      render(<MainContentView />);
      fireEvent.click(await screen.findByRole('button', { name: 'Request update' }));
      const alert = await screen.findByTestId('remote-update-error');
      expect(window.clubhouse.annexClient.chatCommand).toHaveBeenCalledWith('mini', { type: 'app.update.request' });
      expect(alert).toHaveAttribute('role', 'alert');
      expect(screen.queryByText('Waiting for approval')).toBeNull();
      expect(screen.queryByTestId('dispatcher-remote-approval')).toBeNull();
      expect(window.clubhouse.dispatcher.answerRemoteApproval).not.toHaveBeenCalled();
      return alert;
    }

    it.each([
      ['update_unsupported', 'This is a development build. Update it from the desktop.'],
      ['update_unsupported', 'Updates are disabled for this build.'],
      ['update_unsupported', 'This build cannot update itself. Install a release build from the desktop.'],
      ['update_unsupported', 'This installation is not an updatable Mac app.'],
      ['update_unsupported', 'This installation has no updater. Reinstall Clubhouse from the desktop.'],
      ['update_unsupported', 'This installation needs a manual update from the desktop.'],
      ['update_request_active', 'An update request is already in progress.'],
      ['update_not_ready', 'Wait until the update is ready to install.'],
      ['update_not_ready', 'The update is not ready to install.'],
      ['update_not_ready', 'The available update changed. Request it again to review the new version.'],
      ['update_not_ready', 'The available installer changed. Request the update again to review it.'],
      ['update_not_ready', 'The installer is missing or out of date. Download the update again from the desktop.'],
      ['update_approval_capacity', 'There are too many working agents to review in one approval. Update Clubhouse from the desktop.'],
      ['update_approval_capacity', 'Too many update approvals are waiting. Answer one first.'],
    ])('explains %s inline with the host reason “%s”', async (code, message) => {
      const alert = await requestWithReply({ status: 'rejected', error: { code, message } });
      expect(alert).toHaveTextContent(`Mac Mini refused the update request. ${message}`);
    });

    it.each([
      [new Error("Error invoking remote method 'annex': Error: Disconnected"), 'Couldn’t send the update request to Mac Mini. Disconnected'],
      [{ status: 'rejected', error: { code: 'command_capacity' } }, 'Mac Mini is busy'],
      [{ status: 'rejected', error: { code: 'epoch_mismatch' } }, 'Mac Mini restarted'],
      [{ status: 'failed', error: { code: 'command_failed' } }, 'Mac Mini couldn’t prepare the update approval'],
      [{ status: 'failed', error: { message: 'Host offline' } }, 'The update request failed on Mac Mini. Host offline'],
      [{ status: 'completed', result: { state: 'failed', error: 'The update approval expired.' } }, 'The update approval expired.'],
      [{ status: 'completed', result: { requestId: 'other', state: 'pending_approval', version: '1' } }, 'The update on Mac Mini changed'],
    ] as const)('reports a failed request (%j) as %s', async (reply, reason) => {
      expect(await requestWithReply(reply)).toHaveTextContent(reason);
    });

    it.each([
      null, { error: 'command_outcome_unknown' }, { status: 'rejected', error: { code: 'command_conflict' } },
      { status: 'pending' }, { status: 'completed' },
      { status: 'completed', result: null }, { status: 'completed', result: { state: 'cancelled' } },
      { status: 'completed', result: { requestId: '', version, state: 'pending_approval' } },
      { status: 'completed', result: { requestId: grant.requestId, state: 'pending_approval' } },
    ])('treats a missing or incomplete reply as unconfirmed (%j)', async (reply) => {
      expect(await requestWithReply(reply)).toHaveTextContent('Mac Mini didn’t confirm an update approval');
    });

    it.each(['authorization_changed', 'authorization_revoked', 'client_certificate_required', 'command_scope_changed', 'forbidden', 'unauthorized'])('explains loss of access (%s)', async (code) => {
      const reply = code === 'authorization_changed' ? { error: code } : { status: 'rejected', error: { code } };
      expect(await requestWithReply(reply)).toHaveTextContent('Access to Mac Mini changed');
    });

    it.each([
      [{ status: 'rejected', error: { code: 'invalid_command', message: 'invalid_command' } }, 'Mac Mini couldn’t read the update request'],
      [{ status: 'rejected', error: { code: 'invalid_command', message: 'Unsupported' } }, 'Mac Mini refused the update request. Unsupported'],
      [new Error('unsupported_version'), 'Couldn’t send the update request to Mac Mini. unsupported_version'],
      [{ status: 'rejected', error: { message: 'unknown_command' } }, 'Mac Mini refused the update request. unknown_command'],
    ] as const)('keeps beta.18 retryable for an ambiguous error (%j)', async (reply, description) => {
      expect(await requestWithReply(reply)).toHaveTextContent(description);
      expect(screen.getByRole('button', { name: 'Request update' })).toBeEnabled();
    });

    it.each(['unknown_command', 'unsupported_command', 'unsupported_version'])('disables requests after %s from an older host', async (code) => {
      const alert = await requestWithReply({ status: 'rejected', error: { code, message: 'Unsupported' } });
      expect(alert).toHaveTextContent('Update Mac Mini from that computer. It’s on an older version');
      expect(screen.getByRole('button', { name: 'Request update' })).toBeDisabled();
      act(() => {
        useAnnexClientStore.setState((s) => ({ satellites: s.satellites.map((sat) => ({ ...sat, connectionGeneration: 2 })) }));
        publish('mini', [], null);
      });
      expect(screen.queryByTestId('remote-update-error')).toBeNull();
      expect(screen.getByRole('button', { name: 'Request update' })).toBeEnabled();
    });

    it('disables requests for an older computer only once a live snapshot lacks appUpdate', async () => {
      render(<MainContentView />);
      expect(await screen.findByRole('button', { name: 'Check for update' })).toBeEnabled();
      expect(screen.queryByTestId('remote-update-error')).toBeNull();
      act(() => useAnnexClientStore.setState((s) => ({
        satellites: s.satellites.map((sat) => ({ ...sat, snapshotReceipt: 'live-old' })),
      })));
      expect(screen.getByTestId('remote-update-error')).toHaveTextContent('Update Mac Mini from that computer. It’s on an older version');
      expect(screen.getByRole('button', { name: 'Request update' })).toBeDisabled();
      expect(remoteCommand).not.toHaveBeenCalled();
    });

    it('replaces an unconfirmed result with a matching live approval', async () => {
      await requestWithReply({ status: 'completed', result: { requestId: grant.requestId, state: 'pending_approval', version } });
      expect(screen.getByTestId('remote-update-error')).toHaveTextContent(`No matching approval for v${version}`);
      act(() => { publish('mini', [grant]); });
      expect(screen.queryByTestId('remote-update-error')).toBeNull();
      expect(screen.getByText('Waiting for approval')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Restart now' })).toBeEnabled();
    });

    it.each(['completed', 'refused'] as const)('explains a late %s reply when a newer status has no request on the same connection', async (outcome) => {
      const ready = publish('mini', [], null);
      let finish!: () => void;
      const deferred = new Promise<void>((resolve) => { finish = resolve; });
      vi.mocked(remoteCommand).mockReturnValueOnce(deferred.then(() => {
        if (outcome === 'refused') throw new Error('Wait until the update is ready to install.');
        return { requestId: grant.requestId, state: 'pending_approval', version };
      }));
      render(<MainContentView />);
      fireEvent.click(await screen.findByRole('button', { name: 'Request update' }));
      act(() => listener({ satelliteId: 'mini', type: 'app_update:changed', payload: { ...ready, state: 'downloading' } }));
      await act(async () => { finish(); });
      expect(screen.getByTestId('remote-update-error')).toHaveTextContent(outcome === 'refused'
        ? 'Wait until the update is ready to install.' : 'Mac Mini didn’t confirm an update approval');
      expect(screen.queryByRole('button', { name: 'Request update' })).toBeNull();
    });

    it.each([
      ['cancelled', 'before', 'event'], ['cancelled', 'after', 'event'],
      ['failed', 'before', 'event'], ['failed', 'after', 'event'],
      ['cancelled', 'before', 'resume'], ['cancelled', 'after', 'resume'],
      ['failed', 'before', 'resume'], ['failed', 'after', 'resume'],
    ] as const)('keeps a new refusal when the old %s request is republished %s the reply on %s', async (state, order, source) => {
      const previous = publish('mini', [], state);
      let refuse!: (error: Error) => void;
      vi.mocked(remoteCommand).mockReturnValueOnce(new Promise((_, reject) => { refuse = reject; }));
      render(<MainContentView />);
      fireEvent.click(await screen.findByRole('button', { name: 'Request update' }));
      if (source === 'resume') dropMiniReceipt();
      const repeat = () => {
        if (source === 'resume') publish('mini', [], state);
        else listener({
          satelliteId: 'mini', type: 'app_update:changed',
          payload: { ...structuredClone(previous), state: 'downloading' },
        });
      };
      if (order === 'before') act(repeat);
      const reason = 'Wait until the update is ready to install.';
      await act(async () => { refuse(Object.assign(new Error(reason), { status: 'rejected', code: 'update_not_ready' })); });
      if (order === 'after') act(repeat);
      expect(screen.getByTestId('remote-update-error')).toHaveTextContent(`Mac Mini refused the update request. ${reason}`);
    });

    it.each(['completed', 'refused'] as const)('ignores a late %s reply from a previous connection to the same Mini', async (outcome) => {
      publish('mini', [], null);
      let finish!: () => void;
      const deferred = new Promise<void>((resolve) => { finish = resolve; });
      vi.mocked(remoteCommand).mockReturnValueOnce(deferred.then(() => {
        if (outcome === 'refused') throw new Error('Stale refusal');
        return { requestId: 'old', version, state: 'pending_approval', expiresAt: grant.expiresAt, error: null };
      }));
      render(<MainContentView />);
      fireEvent.click(await screen.findByRole('button', { name: 'Request update' }));
      act(() => {
        useAnnexClientStore.setState((s) => ({ satellites: s.satellites.map((sat) => ({ ...sat, connectionGeneration: 2, snapshotReceipt: undefined })) }));
        publish('mini', [], null);
      });
      expect(screen.getByRole('button', { name: 'Request update' })).toBeEnabled();
      await act(async () => { finish(); });
      expect(screen.queryByTestId('remote-update-error')).toBeNull();
      expect(screen.queryByText('Waiting for approval')).toBeNull();
      expect(screen.getByRole('button', { name: 'Request update' })).toBeEnabled();
    });

    it.each([
      ['direct', null], ['direct', 'The installer changed.'],
      ['resume', null], ['resume', 'The installer changed.'],
    ] as const)('reports a cleared request on %s and retains the host reason (%s)', async (source, reason) => {
      const pending = publish('mini', [grant]);
      vi.mocked(remoteCommandOrPending).mockResolvedValueOnce({ pending: false, value: pending });
      render(<MainContentView />);
      fireEvent.click(await screen.findByRole('button', { name: 'Check for update' }));
      await waitFor(() => expect(screen.getByRole('button', { name: 'Check for update' })).toBeEnabled());
      expect(screen.getByRole('button', { name: 'Restart now' })).toBeEnabled();
      if (source === 'resume') {
        dropMiniReceipt();
        expect(screen.queryByTestId('remote-update-error')).toBeNull();
      }
      act(() => { publish('mini', [], null, reason); });
      const alert = screen.getByTestId('remote-update-error');
      expect(alert).toHaveTextContent('The update request was cleared.');
      if (reason) expect(alert).toHaveTextContent(reason);
      expect(screen.queryByTestId('remote-update-result')).toBeNull();
      expect(screen.queryByTestId('dispatcher-remote-approval')).toBeNull();
      expect(screen.getByRole('button', { name: 'Request update' })).toBeEnabled();
    });

    it.each(['request', 'grant'])('expires a live approval at the earlier %s deadline without a host push', async (first) => {
      vi.useFakeTimers();
      try {
        const requestDeadline = Date.parse(grant.expiresAt);
        const grantDeadline = requestDeadline + (first === 'grant' ? -5_000 : 5_000);
        vi.setSystemTime(Math.min(requestDeadline, grantDeadline) - 1_000);
        publish('mini', [{ ...grant, expiresAt: new Date(grantDeadline).toISOString() }]);
        await act(async () => { render(<MainContentView />); });
        act(() => { vi.advanceTimersByTime(999); });
        expect(screen.getByText('Waiting for approval')).toBeInTheDocument();
        expect(screen.getByRole('button', { name: 'Restart now' })).toBeEnabled();
        act(() => { vi.advanceTimersByTime(1); });
        expect(screen.getByTestId('remote-update-error')).toHaveTextContent('The update approval expired.');
        expect(screen.queryByText('Waiting for approval')).toBeNull();
        expect(screen.queryByTestId('dispatcher-remote-approval')).toBeNull();
        expect(screen.queryByRole('button', { name: 'Restart when idle' })).toBeNull();
        expect(screen.queryByRole('button', { name: 'Restart now' })).toBeNull();
      } finally { vi.useRealTimers(); }
    });

    it('replaces a pending review with the host’s expiry reason', async () => {
      const status = publish('mini', [grant]);
      render(<MainContentView />);
      await screen.findByRole('button', { name: 'Restart now' });
      const error = 'The update approval expired. Request the update again.';
      act(() => listener({
        satelliteId: 'mini', type: 'app_update:changed',
        payload: { ...status, request: { ...status.request, state: 'failed', error } },
      }));
      expect(screen.getByText(/The update approval expired/)).toHaveAttribute('role', 'alert');
      expect(screen.queryByText('Waiting for approval')).toBeNull();
      expect(screen.queryByTestId('dispatcher-remote-approval')).toBeNull();
      expect(screen.getByRole('button', { name: 'Request update' })).toBeEnabled();
    });

    it('keeps an answer from another device when a cached snapshot is republished with the same receipt', async () => {
      const status = publish('mini', [grant]);
      render(<MainContentView />);
      await screen.findByRole('button', { name: 'Restart when idle' });
      act(() => listener({
        satelliteId: 'mini', type: 'app_update:changed',
        payload: { ...status, request: { ...status.request, state: 'waiting_for_idle' } },
      }));
      act(() => useAnnexClientStore.setState((s) => ({ satellites: structuredClone(s.satellites) })));
      expect(screen.queryByTestId('dispatcher-remote-approval')).toBeNull();
      expect(screen.getByText('Waiting for idle agents')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Cancel update request' })).toBeEnabled();
      expect(window.clubhouse.dispatcher.answerRemoteApproval).not.toHaveBeenCalled();
    });

    it.each(['event', 'snapshot'] as const)('keeps waiting for idle when an earlier check returns pending approval after a newer %s', async (source) => {
      const pending = publish('mini', [grant]);
      let finish!: (value: { pending: false; value: AppUpdateStatus }) => void;
      vi.mocked(remoteCommandOrPending).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
      render(<MainContentView />);
      fireEvent.click(await screen.findByRole('button', { name: 'Check for update' }));
      act(() => {
        if (source === 'snapshot') publish('mini', [], 'waiting_for_idle');
        else listener({
          satelliteId: 'mini', type: 'app_update:changed',
          payload: { ...pending, request: { ...pending.request, state: 'waiting_for_idle' } },
        });
      });
      await act(async () => { finish({ pending: false, value: pending }); });
      expect(screen.getByText('Waiting for idle agents')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Cancel update request' })).toBeEnabled();
      expect(screen.queryByTestId('dispatcher-remote-approval')).toBeNull();
    });

    it.each(['check', 'create'] as const)('does not replace a newer pending request with a late %s reply', async (command) => {
      const ready = publish('mini', [], null);
      let finish!: () => void;
      const deferred = new Promise<void>((resolve) => { finish = resolve; });
      if (command === 'check') {
        vi.mocked(remoteCommandOrPending).mockReturnValueOnce(deferred.then(() => ({ pending: false as const, value: ready })));
      } else {
        vi.mocked(remoteCommand).mockReturnValueOnce(deferred.then(() => ({
          requestId: 'older', version, state: 'pending_approval', error: null, expiresAt: grant.expiresAt,
        })));
      }
      render(<MainContentView />);
      fireEvent.click(await screen.findByRole('button', { name: command === 'check' ? 'Check for update' : 'Request update' }));
      act(() => { publish('mini', [grant]); });
      await act(async () => { finish(); });
      expect(screen.getByRole('button', { name: 'Restart when idle' })).toBeEnabled();
      expect(screen.queryByRole('button', { name: 'Request update' })).toBeNull();
    });

    it('keeps a check in flight across a fresh snapshot with unchanged update status', async () => {
      const ready = publish('mini', [], null);
      let finish!: () => void;
      const deferred = new Promise<void>((resolve) => { finish = resolve; });
      vi.mocked(remoteCommandOrPending).mockReturnValueOnce(deferred.then(() => ({
        pending: false as const, value: { ...ready, request: { requestId: grant.requestId, version, state: 'waiting_for_idle' } },
      })));
      render(<MainContentView />);
      fireEvent.click(await screen.findByRole('button', { name: 'Check for update' }));
      act(() => { publish('mini', [], null); });
      expect(screen.getByRole('button', { name: 'Checking…' })).toBeDisabled();
      await act(async () => { finish(); });
      expect(screen.getByText('Waiting for idle agents')).toBeInTheDocument();
    });
  });

  it('renders Updates with catalog toggles plus check/request/cancel commands without grant.answer', async () => {
    const autoRow: RemoteAppSetting = { key: 'update.autoUpdate', revision: rev('c'), stored: false, effective: false, source: 'saved', writable: true };
    vi.mocked(window.clubhouse.annexClient.getAppSettings).mockResolvedValue(appSettings([autoRow]));
    vi.mocked(window.clubhouse.annexClient.patchAppSettings).mockResolvedValue({
      ...appSettings([{ ...autoRow, stored: true, effective: true }]),
      result: { status: 'completed' },
    });
    useUIStore.setState({ explorerTab: 'settings', settingsContext: 'app', settingsSubPage: 'updates' });

    render(<MainContentView />);
    const toggle = await screen.findByRole('switch', { name: 'Automatic updates' });
    fireEvent.click(toggle);
    await waitFor(() => expect(window.clubhouse.annexClient.patchAppSettings).toHaveBeenCalledWith('fp-mini', {
      version: 1,
      expectedRevision: rev('c'),
      key: 'update.autoUpdate',
      value: true,
    }));

    vi.mocked(remoteCommandOrPending).mockResolvedValueOnce({ pending: false, value: { state: 'ready', currentVersion: '1', availableVersion: '2', reason: null, downloadProgress: 100, request: null } });
    fireEvent.click(screen.getByRole('button', { name: 'Check for update' }));
    const requestBtn = await screen.findByRole('button', { name: 'Request update' });
    expect(remoteCommandOrPending).toHaveBeenCalledWith('mini', { type: 'app.update.check' });
    expect(screen.getByTestId('remote-update-result')).toHaveTextContent('v2 is ready to install on Mac Mini.');

    vi.mocked(remoteCommand).mockResolvedValueOnce({ requestId: 'u-1', state: 'pending_approval', version: '2' });
    fireEvent.click(requestBtn);
    expect(await screen.findByTestId('remote-update-error')).toHaveTextContent('No matching approval for v2');
    expect(screen.queryByText('Waiting for approval')).toBeNull();

    vi.mocked(remoteCommand).mockResolvedValueOnce({ requestId: 'u-1', state: 'cancelled', version: '2' });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel update request' }));
    await screen.findByText('Cancelled');
    expect(vi.mocked(remoteCommand).mock.calls.some(([, cmd]) => cmd.type === 'grant.answer')).toBe(false);
  });

  it('#5642: Check for update says Checking, then the result next to the button, up to date included', async () => {
    let answer!: (value: { pending: false; value: unknown }) => void;
    vi.mocked(remoteCommandOrPending).mockReturnValueOnce(new Promise((resolve) => { answer = resolve as typeof answer; }) as never);
    render(<MainContentView />);
    fireEvent.click(await screen.findByRole('button', { name: 'Check for update' }));
    expect(await screen.findByRole('button', { name: 'Checking…' })).toBeDisabled();
    expect(screen.getByTestId('remote-update-result')).toHaveTextContent('Checking Mac Mini for updates…');
    await act(async () => { answer({ pending: false, value: { state: 'none', currentVersion: '0.43.0', availableVersion: null, reason: null, downloadProgress: 0, request: null } }); });
    expect(screen.getByTestId('remote-update-result')).toHaveTextContent('Mac Mini is up to date (v0.43.0).');
    expect(screen.getByRole('button', { name: 'Check for update' })).toBeEnabled();
  });

  it('#5642: a check still running on the host (pending) keeps Checking until the host says its download started', async () => {
    let listener: ((event: { satelliteId: string; type: string; payload: unknown }) => void) | undefined;
    vi.mocked(window.clubhouse.annexClient.onSatelliteEvent).mockImplementation(((l: typeof listener) => { listener = l; return () => {}; }) as never);
    vi.mocked(remoteCommandOrPending).mockResolvedValueOnce({ pending: true });
    render(<MainContentView />);
    fireEvent.click(await screen.findByRole('button', { name: 'Check for update' }));
    await waitFor(() => expect(remoteCommandOrPending).toHaveBeenCalled());
    expect(screen.getByTestId('remote-update-result')).toHaveTextContent('Checking Mac Mini for updates…');
    expect(screen.queryByTestId('remote-update-error')).toBeNull();
    act(() => listener?.({ satelliteId: 'mini', type: 'app_update:changed', payload: { state: 'downloading', currentVersion: '1', availableVersion: '2', reason: null, downloadProgress: 40.6, request: null } }));
    expect(screen.getByTestId('remote-update-result')).toHaveTextContent('Downloading v2 on Mac Mini, 40%.');
    expect(screen.getByRole('button', { name: 'Check for update' })).toBeEnabled();
  });

  it.each([
    ['available', { state: 'available', availableVersion: '2' }, 'v2 is available for Mac Mini.'],
    ['none', { state: 'none', availableVersion: null }, 'Mac Mini is up to date (v1).'],
  ] as const)('#5642: a pending check settles on any host status, %s included', async (_name, status, said) => {
    let listener: ((event: { satelliteId: string; type: string; payload: unknown }) => void) | undefined;
    vi.mocked(window.clubhouse.annexClient.onSatelliteEvent).mockImplementation(((l: typeof listener) => { listener = l; return () => {}; }) as never);
    vi.mocked(remoteCommandOrPending).mockResolvedValueOnce({ pending: true });
    render(<MainContentView />);
    fireEvent.click(await screen.findByRole('button', { name: 'Check for update' }));
    await waitFor(() => expect(screen.getByTestId('remote-update-result')).toHaveTextContent('Checking Mac Mini for updates…'));
    act(() => listener?.({ satelliteId: 'mini', type: 'app_update:changed', payload: { currentVersion: '1', reason: null, downloadProgress: 0, request: null, ...status } }));
    expect(screen.getByTestId('remote-update-result')).toHaveTextContent(said);
    expect(screen.getByRole('button', { name: 'Check for update' })).toBeEnabled();
  });

  it('#5642: a pending check with no host status for REMOTE_UPDATE_CHECK_PENDING_MS stops saying Checking', async () => {
    // Faked from the start (time still moves, so findBy/waitFor work): the fallback's timer is a fake one whenever it is armed.
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      vi.mocked(remoteCommandOrPending).mockResolvedValueOnce({ pending: true });
      render(<MainContentView />);
      fireEvent.click(await screen.findByRole('button', { name: 'Check for update' }));
      await waitFor(() => expect(remoteCommandOrPending).toHaveBeenCalled());
      await act(async () => { await Promise.resolve(); });
      act(() => { vi.advanceTimersByTime(REMOTE_UPDATE_CHECK_PENDING_MS - 1_000); });
      expect(screen.getByTestId('remote-update-result')).toHaveTextContent('Checking Mac Mini for updates…');
      act(() => { vi.advanceTimersByTime(1_000); });
      expect(screen.queryByTestId('remote-update-result')).toBeNull();
      expect(screen.getByText('Mac Mini is still checking. Its update status above changes when the check ends.')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Check for update' })).toBeEnabled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('#5642: a failed check says why next to the button', async () => {
    vi.mocked(remoteCommandOrPending).mockRejectedValueOnce(new Error('An update check is already running.'));
    render(<MainContentView />);
    fireEvent.click(await screen.findByRole('button', { name: 'Check for update' }));
    expect(await screen.findByTestId('remote-update-error')).toHaveTextContent('An update check is already running.');
    expect(screen.queryByTestId('remote-update-result')).toBeNull();
  });

  it('renders Helpers and Actions remotely without nested computer dropdowns', async () => {
    useUIStore.setState({ explorerTab: 'settings', settingsContext: 'app', settingsSubPage: 'helpers' });
    const view = render(<MainContentView />);
    await screen.findByTestId('remote-helpers-page');
    expect(screen.queryByLabelText('Helpers computer')).not.toBeInTheDocument();

    act(() => useUIStore.getState().setSettingsSubPage('actions'));
    await screen.findByTestId('settings-host-bar');
    expect(screen.queryByLabelText('Actions computer')).not.toBeInTheDocument();
    await waitFor(() => expect(window.clubhouse.annexClient.actionsCatalog).toHaveBeenCalledWith('fp-mini'));
    view.unmount();
  });

  it('renders Display, Move to managed, Managed library, Editor, Keyboard shortcuts, Usage, Feedback, and What\'s new with read-only inventory reasons', async () => {
    const pages: Array<[import('../../../shared/types').SettingsSubPage, string]> = [
      ['display', 'remote-display-settings'],
      ['repository-imports', 'repository-imports-settings'],
      ['managed-switch', 'remote-managed-switch-settings'],
      ['managed-blocks', 'remote-managed-block-settings'],
      ['editor', 'remote-editor-settings'],
      ['artifact-storage', 'remote-artifact-storage-settings'],
      ['keyboard-shortcuts', 'remote-keyboard-shortcuts-settings'],
      ['usage', 'remote-usage-settings'],
      ['feedback', 'remote-feedback-settings'],
      ['whats-new', 'remote-whats-new-settings'],
    ];

    for (const [subPage, testId] of pages) {
      useUIStore.setState({ explorerTab: 'settings', settingsContext: 'app', settingsSubPage: subPage });
      const view = render(<MainContentView />);
      expect(await screen.findByTestId(testId)).toBeInTheDocument();
      expect(screen.getByTestId('settings-editing-label')).toHaveTextContent('Editing Mac Mini');
      view.unmount();
    }
  });

  it('renders Group Projects as an inventory-backed read-only page remotely with no local create or surviving draft across host switches', async () => {
    const createSpy = vi.fn(async () => ({ id: 'gp-local', name: 'Draft group' }));
    window.clubhouse.groupProject = {
      ...window.clubhouse.groupProject,
      list: vi.fn(async () => []),
      create: createSpy,
      scopeOptions: vi.fn(async () => ({ network: { available: true } })),
      previewAutoJoin: vi.fn(async () => ({ wouldJoin: [], unreadableProjects: [] })),
      createHosts: vi.fn(async () => []),
      onChanged: vi.fn(() => () => {}),
    } as unknown as typeof window.clubhouse.groupProject;

    useSettingsHostStore.setState({ hostId: null });
    useUIStore.setState({ explorerTab: 'settings', settingsContext: 'app', settingsSubPage: 'group-projects' });
    render(<MainContentView />);

    const newBtn = await screen.findByRole('button', { name: 'New group project' });
    await waitFor(() => expect(newBtn).toBeEnabled());
    fireEvent.click(newBtn);
    const nameInput = await screen.findByLabelText('New group project name');
    fireEvent.change(nameInput, { target: { value: 'Draft group' } });
    expect((nameInput as HTMLInputElement).value).toBe('Draft group');

    // Switch to remote Mac Mini: must show read-only inventory page, never mount local create form.
    fireEvent.change(screen.getByTestId('settings-computer-select'), { target: { value: 'mini' } });
    expect(await screen.findByTestId('remote-group-projects-settings')).toBeInTheDocument();
    expect(screen.getByTestId('settings-editing-label')).toHaveTextContent('Editing Mac Mini');
    expect(screen.getByText(/Change group projects settings directly on Mac Mini/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'New group project' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('New group project name')).not.toBeInTheDocument();
    expect(createSpy).not.toHaveBeenCalled();

    // Switch back to this computer: the earlier draft must not survive the host switch.
    fireEvent.change(screen.getByTestId('settings-computer-select'), { target: { value: '' } });
    await screen.findByRole('button', { name: 'New group project' });
    expect(screen.queryByLabelText('New group project name')).not.toBeInTheDocument();
    expect(createSpy).not.toHaveBeenCalled();
  });

  it('updates the remote project baseline after saves so A->B->A sends displayName and a second edit sends no stale fields', async () => {
    const projectId = namespacedProjectId('mini', 'proj-1');
    let currentProject = { id: 'proj-1', name: 'Alpha', displayName: 'Alpha', path: '/mini/alpha', color: 'indigo', orchestrator: '' };
    const projectManagement = vi.fn(async (_machine: string, op: string, input: Record<string, unknown>) => {
      if (op === 'settings') {
        return { status: 'completed' as const, computer: 'Mac Mini', project: { ...currentProject }, orchestrators: [{ id: 'claude-code', name: 'Claude Code' }] };
      }
      if (op === 'defaults') {
        return { status: 'completed' as const, computer: 'Mac Mini', defaults: { agentDefaults: {}, wrapper: null, catalog: [], defaultMcps: [], catalogSnapshot: null } };
      }
      if (op === 'update') {
        currentProject = {
          ...currentProject,
          ...(typeof input.displayName === 'string' && { displayName: input.displayName }),
          ...(typeof input.color === 'string' && { color: input.color }),
          ...(input.orchestrator !== undefined && { orchestrator: input.orchestrator === null ? '' : String(input.orchestrator) }),
        };
        return { status: 'completed' as const, computer: 'Mac Mini', project: { ...currentProject }, message: 'Project settings saved.' };
      }
      return { status: 'completed' as const, computer: 'Mac Mini' };
    });
    window.clubhouse.annexClient.projectManagement = projectManagement as typeof window.clubhouse.annexClient.projectManagement;

    useUIStore.setState({ explorerTab: 'settings', settingsContext: projectId, settingsSubPage: 'project' });
    render(<MainContentView />);

    const nameInput = await screen.findByLabelText('Project name');
    expect((nameInput as HTMLInputElement).value).toBe('Alpha');

    // Save 1: A -> B
    fireEvent.change(nameInput, { target: { value: 'Beta' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    await screen.findByText('Saved on Mac Mini.');

    // Save 2: B -> A must include displayName: 'Alpha' with a fresh operationId.
    fireEvent.change(nameInput, { target: { value: 'Alpha' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(projectManagement.mock.calls.filter(([, op]) => op === 'update')).toHaveLength(2));

    // Save 3: change only color -> must NOT resend displayName, and uses a fresh operationId.
    fireEvent.click(screen.getByRole('button', { name: 'Rose' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(projectManagement.mock.calls.filter(([, op]) => op === 'update')).toHaveLength(3));

    const updates = projectManagement.mock.calls.filter(([, op]) => op === 'update').map(([, , input]) => input as Record<string, unknown>);
    expect(updates[0]).toMatchObject({ projectId: 'proj-1', displayName: 'Beta' });
    expect(updates[1]).toMatchObject({ projectId: 'proj-1', displayName: 'Alpha' });
    expect(updates[1].operationId).not.toBe(updates[0].operationId);
    expect(updates[2]).toMatchObject({ projectId: 'proj-1', color: 'rose' });
    expect('displayName' in updates[2]).toBe(false);
    expect(updates[2].operationId).not.toBe(updates[1].operationId);
  });

  it('keeps remote project fields locked after needs_approval while allowing explicit retry of the exact captured command', async () => {
    const projectId = namespacedProjectId('mini', 'proj-1');
    const baseProject = { id: 'proj-1', name: 'Alpha', displayName: 'Alpha', path: '/mini/alpha', color: 'indigo', orchestrator: '' };
    let updateAttempt = 0;
    const projectManagement = vi.fn(async (_machine: string, op: string, input: Record<string, unknown>) => {
      if (op === 'settings') {
        return { status: 'completed' as const, computer: 'Mac Mini', project: baseProject, orchestrators: [{ id: 'claude-code', name: 'Claude Code' }] };
      }
      if (op === 'defaults') {
        return { status: 'completed' as const, computer: 'Mac Mini', defaults: { agentDefaults: {}, wrapper: null, catalog: [], defaultMcps: [], catalogSnapshot: null } };
      }
      if (op === 'update') {
        updateAttempt += 1;
        if (updateAttempt === 1) {
          return { status: 'needs_approval' as const, computer: 'Mac Mini', requestId: 'req-1', message: 'Review in Needs you on Mac Mini.' };
        }
        return { status: 'completed' as const, computer: 'Mac Mini', project: { ...baseProject, displayName: String(input.displayName ?? 'Beta') }, message: 'Project settings saved.' };
      }
      return { status: 'completed' as const, computer: 'Mac Mini' };
    });
    window.clubhouse.annexClient.projectManagement = projectManagement as typeof window.clubhouse.annexClient.projectManagement;

    useUIStore.setState({ explorerTab: 'settings', settingsContext: projectId, settingsSubPage: 'project' });
    render(<MainContentView />);

    const nameInput = await screen.findByLabelText('Project name');
    fireEvent.change(nameInput, { target: { value: 'Beta' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save settings' }));

    const retryBtn = await screen.findByRole('button', { name: 'Retry after approval' });
    expect(retryBtn).toBeEnabled();
    expect(nameInput).toBeDisabled();
    expect(screen.getByLabelText('Project CLI')).toBeDisabled();
    expect(vi.mocked(remoteCommand).mock.calls.some(([, cmd]) => cmd.type === 'grant.answer')).toBe(false);

    fireEvent.click(retryBtn);
    await screen.findByText('Saved on Mac Mini.');

    const updates = projectManagement.mock.calls.filter(([, op]) => op === 'update').map(([, , input]) => input as Record<string, unknown>);
    expect(updates).toHaveLength(2);
    expect(updates[1]).toEqual(updates[0]);
    expect(updates[1]).toMatchObject({ projectId: 'proj-1', displayName: 'Beta', operationId: expect.any(String) });
    expect(nameInput).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Save settings' })).toBeEnabled();
    expect(vi.mocked(remoteCommand).mock.calls.some(([, cmd]) => cmd.type === 'grant.answer')).toBe(false);
  });

  it('leaves Settings and opens the selected project on its host when clicking Open existing project in Settings > Repository imports', async () => {
    window.clubhouse.agent.createDurable = vi.fn();
    window.clubhouse.agent.spawnAgent = vi.fn();
    const remoteReceipt: import('../../../shared/project-import').ImportStatus = {
      id: 'imp-remote',
      plan: {
        id: 'plan-remote',
        agentId: 'dispatcher',
        url: 'https://github.com/user/remote-repo.git',
        destination: '/mini/remote-repo',
        parent: '/mini',
        parentIdentity: '1:1',
        branch: 'main',
        defaultBranch: 'main',
        commit: 'a'.repeat(40),
        headCommit: 'a'.repeat(40),
        createdAt: 0,
        expiresAt: 600_000,
        effects: [],
      },
      phase: 'completed',
      projectId: 'proj-1',
      updatedAt: 1,
      cloneCompleted: true,
      agentCreated: false,
      agentStarted: false,
      recovery: 'Reuse proj-1.',
    };
    const localReceipt = {
      ...remoteReceipt,
      id: 'imp-local',
      plan: { ...remoteReceipt.plan, id: 'plan-local', url: 'https://github.com/user/local-repo.git', destination: '/local/repo' },
      projectId: 'local-proj',
    };

    window.clubhouse.annexClient.projectManagement = vi.fn(async (_machine, op) => (
      op === 'imports'
        ? { status: 'completed' as const, computer: 'Mac Mini', imports: [remoteReceipt] }
        : { status: 'completed' as const, computer: 'Mac Mini' }
    )) as typeof window.clubhouse.annexClient.projectManagement;
    window.clubhouse.project.listImports = vi.fn(async () => ({ ok: true as const, value: [localReceipt] }));

    // Remote import inside Settings > Repository imports: leaves Settings and opens remote project on Mac Mini.
    useUIStore.setState({ explorerTab: 'settings', activeHostId: null, settingsContext: 'app', settingsSubPage: 'repository-imports' });
    useSettingsHostStore.setState({ hostId: 'mini' });
    const remoteView = render(<MainContentView />);
    expect(await screen.findByTestId('repository-imports-settings')).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: 'Open project' }));

    const expectedRemoteProjectId = namespacedProjectId('mini', 'proj-1');
    expect(useUIStore.getState().explorerTab).toBe('agents');
    expect(useUIStore.getState().activeHostId).toBe('mini');
    expect(useProjectStore.getState().activeProjectId).toBe(expectedRemoteProjectId);
    expect(useChromeStore.getState().projectScopeId).toBe(expectedRemoteProjectId);
    expect(screen.queryByTestId('repository-imports-settings')).not.toBeInTheDocument();
    expect(screen.queryByTestId('settings-shell')).not.toBeInTheDocument();
    expect(screen.getByTestId('no-active-agent')).toBeInTheDocument();
    expect(window.clubhouse.agent.createDurable).not.toHaveBeenCalled();
    expect(window.clubhouse.agent.spawnAgent).not.toHaveBeenCalled();
    remoteView.unmount();

    // Local import inside Settings > Repository imports: leaves Settings and switches host back to local.
    useUIStore.setState({ explorerTab: 'settings', activeHostId: 'mini', settingsContext: 'app', settingsSubPage: 'repository-imports' });
    useSettingsHostStore.setState({ hostId: null });
    const localView = render(<MainContentView />);
    expect(await screen.findByTestId('repository-imports-settings')).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: 'Open project' }));

    expect(useUIStore.getState().explorerTab).toBe('agents');
    expect(useUIStore.getState().activeHostId).toBeNull();
    expect(useProjectStore.getState().activeProjectId).toBe('local-proj');
    expect(useChromeStore.getState().projectScopeId).toBe('local-proj');
    expect(screen.queryByTestId('repository-imports-settings')).not.toBeInTheDocument();
    expect(screen.queryByTestId('settings-shell')).not.toBeInTheDocument();
    expect(screen.getByTestId('no-active-agent')).toBeInTheDocument();
    expect(window.clubhouse.agent.createDurable).not.toHaveBeenCalled();
    expect(window.clubhouse.agent.spawnAgent).not.toHaveBeenCalled();
    localView.unmount();
  });

  it('reads and updates remote logging settings and namespaces on the selected host', async () => {
    const rev1 = '1'.repeat(64);
    const rev2 = '2'.repeat(64);
    window.clubhouse.annexClient.appGetLoggingSettings = vi.fn(async () => ({
      settings: { enabled: true, namespaces: { 'core:ipc': true }, retention: 'medium' as const, minLogLevel: 'info' as const },
      revision: rev1,
    }));
    window.clubhouse.annexClient.appGetLoggingNamespaces = vi.fn(async () => ({
      namespaces: ['core:ipc', 'core:annex'],
    }));
    window.clubhouse.annexClient.appSaveLoggingSettings = vi.fn(async () => ({
      settings: { enabled: true, namespaces: { 'core:ipc': false }, retention: 'medium' as const, minLogLevel: 'info' as const },
      revision: rev2,
    }));

    useUIStore.setState({ explorerTab: 'settings', settingsContext: 'app', settingsSubPage: 'logging' });
    useSettingsHostStore.setState({ hostId: 'mini' });
    const view = render(<MainContentView />);

    await screen.findByTestId('remote-logging-settings');
    const nsToggle = await screen.findByRole('switch', { name: 'core:ipc' });
    fireEvent.click(nsToggle);

    await waitFor(() => expect(window.clubhouse.annexClient.appSaveLoggingSettings).toHaveBeenCalledWith('fp-mini', {
      expectedRevision: rev1,
      namespaces: { 'core:ipc': false },
    }));
    view.unmount();
  });

  it('loads remote usage summary for 1-day and 7-day windows on the selected host', async () => {
    window.clubhouse.annexClient.appGetUsageSummary = vi.fn(async (_host, days) => ({
      days,
      since: '2026-12-05',
      providers: [{ id: 'claude-code', name: 'Claude Code', quotaKind: 'reader' as const }],
      roles: [],
      otherProviders: [],
      noLines: false,
      linesRecorded: true,
    }));

    useUIStore.setState({ explorerTab: 'settings', settingsContext: 'app', settingsSubPage: 'usage' });
    useSettingsHostStore.setState({ hostId: 'mini' });
    const view = render(<MainContentView />);

    await screen.findByTestId('remote-usage-settings');
    await waitFor(() => expect(window.clubhouse.annexClient.appGetUsageSummary).toHaveBeenCalledWith('fp-mini', 1, undefined));
    expect(await screen.findByTestId('usage-quota-claude-code')).toHaveTextContent('Claude Code');

    fireEvent.click(screen.getByRole('button', { name: 'Last 7 days' }));
    await waitFor(() => expect(window.clubhouse.annexClient.appGetUsageSummary).toHaveBeenCalledWith('fp-mini', 7, undefined));
    view.unmount();
  });

  it('ignores stale out-of-order responses in RemoteUsageSettingsView and RemoteLoggingSettingsView', async () => {
    // Stale usage response from 1-day window must not overwrite newer 7-day response
    let resolveDay1!: (value: unknown) => void;
    let resolveDay7!: (value: unknown) => void;
    window.clubhouse.annexClient.appGetUsageSummary = vi.fn((_host, days) => new Promise((resolve) => {
      if (days === 1) resolveDay1 = resolve;
      else resolveDay7 = resolve;
    })) as typeof window.clubhouse.annexClient.appGetUsageSummary;

    useUIStore.setState({ explorerTab: 'settings', settingsContext: 'app', settingsSubPage: 'usage' });
    useSettingsHostStore.setState({ hostId: 'mini' });
    const usageView = render(<MainContentView />);
    await screen.findByTestId('remote-usage-settings');
    await waitFor(() => expect(resolveDay1).toBeTypeOf('function'));

    fireEvent.click(screen.getByRole('button', { name: 'Last 7 days' }));
    await waitFor(() => expect(resolveDay7).toBeTypeOf('function'));

    // Newer 7-day resolves first, then stale 1-day resolves later
    await act(async () => {
      resolveDay7({
        days: 7,
        since: '2026-11-29',
        providers: [{ id: 'claude-code', name: 'Newer 7d Provider', quotaKind: 'reader' as const }],
        roles: [],
        otherProviders: [],
        noLines: false,
        linesRecorded: true,
      });
    });
    expect(await screen.findByText('Newer 7d Provider')).toBeInTheDocument();

    await act(async () => {
      resolveDay1({
        days: 1,
        since: '2026-12-05',
        providers: [{ id: 'codex-cli', name: 'Stale 1d Provider', quotaKind: 'reader' as const }],
        roles: [],
        otherProviders: [],
        noLines: false,
        linesRecorded: true,
      });
    });
    expect(screen.getByText('Newer 7d Provider')).toBeInTheDocument();
    expect(screen.queryByText('Stale 1d Provider')).not.toBeInTheDocument();
    usageView.unmount();

    // Stale logging load must not overwrite newer refresh load
    let resolveLog1!: (value: unknown) => void;
    let resolveLog2!: (value: unknown) => void;
    let logCalls = 0;
    window.clubhouse.annexClient.appGetLoggingSettings = vi.fn(() => {
      const idx = ++logCalls;
      return new Promise((resolve) => {
        if (idx === 1) resolveLog1 = resolve;
        else resolveLog2 = resolve;
      });
    }) as typeof window.clubhouse.annexClient.appGetLoggingSettings;
    window.clubhouse.annexClient.appGetLoggingNamespaces = vi.fn(async () => ({ namespaces: ['core:ipc'] }));

    useUIStore.setState({ explorerTab: 'settings', settingsContext: 'app', settingsSubPage: 'logging' });
    const logView = render(<MainContentView />);
    await screen.findByTestId('remote-logging-settings');
    await waitFor(() => expect(resolveLog1).toBeTypeOf('function'));

    // Force a second load via connectionGeneration bump (same host reconnect)
    act(() => {
      useAnnexClientStore.setState({
        satellites: [{
          id: 'mini',
          alias: 'Mac Mini',
          icon: 'computer',
          color: 'indigo',
          fingerprint: 'fp-mini',
          state: 'connected',
          host: '127.0.0.1',
          mainPort: 4100,
          pairingPort: 4101,
          snapshot: null,
          lastError: null,
          connectionGeneration: 2,
        }],
      });
    });
    await waitFor(() => expect(resolveLog2).toBeTypeOf('function'));

    await act(async () => {
      resolveLog2({
        settings: { enabled: true, namespaces: { 'core:ipc': true }, retention: 'high', minLogLevel: 'debug' },
        revision: '2'.repeat(64),
      });
    });
    expect(await screen.findByLabelText('Minimum level')).toHaveValue('debug');

    await act(async () => {
      resolveLog1({
        settings: { enabled: true, namespaces: { 'core:ipc': true }, retention: 'low', minLogLevel: 'error' },
        revision: '1'.repeat(64),
      });
    });
    expect(screen.getByLabelText('Minimum level')).toHaveValue('debug');
    logView.unmount();
  });

  it('edits remote theme and default access on the selected host, and offers no sound packs', async () => {
    const rev1 = '1'.repeat(64);
    const rev2 = '2'.repeat(64);

    // Theme on Display & UI
    window.clubhouse.annexClient.appGetTheme = vi.fn(async () => ({
      settings: { themeId: 'catppuccin-mocha' },
      availableThemes: [
        { id: 'catppuccin-mocha', name: 'Catppuccin Mocha', type: 'dark' as const, source: 'builtin' as const },
        { id: 'dracula', name: 'Dracula', type: 'dark' as const, source: 'builtin' as const },
      ],
      revision: rev1,
    }));
    window.clubhouse.annexClient.appSaveTheme = vi.fn(async () => ({
      settings: { themeId: 'dracula' },
      availableThemes: [
        { id: 'catppuccin-mocha', name: 'Catppuccin Mocha', type: 'dark' as const, source: 'builtin' as const },
        { id: 'dracula', name: 'Dracula', type: 'dark' as const, source: 'builtin' as const },
      ],
      revision: rev2,
    }));

    useUIStore.setState({ explorerTab: 'settings', settingsContext: 'app', settingsSubPage: 'display' });
    useSettingsHostStore.setState({ hostId: 'mini' });
    const displayView = render(<MainContentView />);
    const themeSelect = await screen.findByLabelText('Theme');
    fireEvent.change(themeSelect, { target: { value: 'dracula' } });
    await waitFor(() => expect(window.clubhouse.annexClient.appSaveTheme).toHaveBeenCalledWith('fp-mini', {
      expectedRevision: rev1,
      themeId: 'dracula',
    }));
    displayView.unmount();

    // Default access & registered-only providers on Agents & CLIs
    window.clubhouse.annexClient.appGetDefaultAccess = vi.fn(async () => ({ level: 'ask' as const, revision: rev1 }));
    window.clubhouse.annexClient.appSetDefaultAccess = vi.fn(async () => ({ level: 'auto' as const, revision: rev2 }));
    window.clubhouse.annexClient.appGetOrchestratorSettings = vi.fn(async () => ({
      settings: { enabled: ['claude-code'] },
      registeredProviders: [
        { id: 'claude-code', displayName: 'Claude Code' },
        { id: 'codex-cli', displayName: 'Codex CLI' },
      ],
      revision: rev1,
    }));

    useUIStore.setState({ explorerTab: 'settings', settingsContext: 'app', settingsSubPage: 'orchestrators' });
    const orchView = render(<MainContentView />);
    const accessSelect = await screen.findByLabelText('Default access');
    expect(screen.getByLabelText('Enable Claude Code')).toBeInTheDocument();
    expect(screen.getByLabelText('Enable Codex CLI')).toBeInTheDocument();
    expect(screen.queryByLabelText('Enable Antigravity')).not.toBeInTheDocument();
    expect(screen.queryByText('Source control provider')).not.toBeInTheDocument();
    expect(screen.queryByText('Prompt for session name')).not.toBeInTheDocument();
    fireEvent.change(accessSelect, { target: { value: 'auto' } });
    await waitFor(() => expect(window.clubhouse.annexClient.appSetDefaultAccess).toHaveBeenCalledWith('fp-mini', {
      expectedRevision: rev1,
      level: 'auto',
    }));
    orchView.unmount();

    // Notifications & alerts: read-only preferences, no sound pack controls for any host
    useUIStore.setState({ explorerTab: 'settings', settingsContext: 'app', settingsSubPage: 'notifications' });
    const notifView = render(<MainContentView />);
    expect(await screen.findByTestId('remote-notifications-settings')).toBeInTheDocument();
    expect(screen.getByText('Editing notifications and badges')).toBeInTheDocument();
    expect(screen.queryByText(/sound pack/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument();
    notifView.unmount();

    // Remote Feedback view: status, host-only connect/disconnect guidance, and held-report release
    const connectedStatus = {
      started: true,
      state: 'connected' as const,
      connected: true,
      enrolled: true,
      canCapture: true,
      notice: null,
      expiresAt: null,
      storage: { available: true as const },
      outbox: {
        state: 'idle',
        pending: 1,
        blocked: 0,
        heldForEnrollment: 1,
        heldBytes: 2048,
        heldUnreadable: 0,
        heldUnreadableBytes: 0,
        releaseToken: 'r'.repeat(64),
        clearToken: 'c'.repeat(64),
        bytes: 2048,
        maxItems: 10,
        maxBytes: 32 * 1024 * 1024,
      },
      received: [],
    };
    const disconnectedStatus = {
      ...connectedStatus,
      state: 'disconnected' as const,
      connected: false,
      enrolled: false,
      canCapture: false,
      expiresAt: null,
    };
    window.clubhouse.annexClient.appGetFeedbackStatus = vi.fn(async () => connectedStatus);
    window.clubhouse.annexClient.appDisconnectFeedback = vi.fn(async () => ({
      forgotten: true,
      revoked: true,
      status: disconnectedStatus,
    }));
    window.clubhouse.annexClient.appConnectFeedback = vi.fn(async () => ({
      connected: true,
      status: connectedStatus,
    }));
    window.clubhouse.annexClient.appReleaseHeldFeedback = vi.fn(async () => ({
      released: 1,
      remaining: 0,
      failed: 0,
      status: { ...connectedStatus, outbox: { ...connectedStatus.outbox, pending: 1, heldForEnrollment: 0, heldBytes: 0, releaseToken: null, clearToken: null } },
    }));

    useUIStore.setState({ explorerTab: 'settings', settingsContext: 'app', settingsSubPage: 'feedback' });
    const fbView = render(<MainContentView />);
    expect(await screen.findByTestId('remote-feedback-connected')).toBeInTheDocument();
    expect(screen.queryByText(/Connect or disconnect on the host computer/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Disconnect' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    const confirmDialog = await screen.findByTestId('feedback-held-confirm');
    expect(confirmDialog).toBeInTheDocument();
    const sendButtons = screen.getAllByRole('button', { name: 'Send' });
    fireEvent.click(sendButtons[sendButtons.length - 1]);
    await waitFor(() => expect(window.clubhouse.annexClient.appReleaseHeldFeedback).toHaveBeenCalledWith('fp-mini', 'r'.repeat(64)));

    // Disconnect transitions to password-style invitation input
    fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
    await waitFor(() => expect(window.clubhouse.annexClient.appDisconnectFeedback).toHaveBeenCalledWith('fp-mini'));
    const inviteInput = await screen.findByLabelText('Invitation') as HTMLInputElement;
    expect(inviteInput.type).toBe('password');
    expect(screen.queryByText(/Connect or disconnect on the host computer/)).not.toBeInTheDocument();

    // Submitting clears the input immediately and connects on the host without echoing the invitation
    const placeholderInvite = 'A'.repeat(43);
    fireEvent.change(inviteInput, { target: { value: placeholderInvite } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    expect(inviteInput.value).toBe('');
    await waitFor(() => expect(window.clubhouse.annexClient.appConnectFeedback).toHaveBeenCalledWith('fp-mini', placeholderInvite));
    expect(await screen.findByTestId('remote-feedback-connected')).toBeInTheDocument();
    expect(screen.queryByText(placeholderInvite)).not.toBeInTheDocument();
    fbView.unmount();
  });

  it('manages remote telemetry credentials with password-style inputs, presence-only display, and confirmation retry (#4665)', async () => {
    const placeholderCs = 'InstrumentationKey=00000000-0000-4000-8000-000000000000;IngestionEndpoint=https://example.applicationinsights.azure.com/';
    const placeholderOtlp = 'https://collector.example.test:4318';
    const baseStatus = {
      exportPaused: false,
      enabled: true,
      running: true,
      destinations: [
        {
          id: 'azure',
          kind: 'azure' as const,
          label: 'Azure Application Insights',
          enabled: true,
          level: 'standard' as const,
          preset: 'all' as const,
          configured: false,
          active: true,
          health: { state: 'ok' as const },
          offlineQueue: true,
        },
        {
          id: 'otlp',
          kind: 'otlp' as const,
          label: 'OpenTelemetry (OTLP)',
          enabled: false,
          level: 'standard' as const,
          preset: 'all' as const,
          configured: true,
          active: false,
          health: { state: 'off' as const },
          offlineQueue: false,
        },
      ],
      sampleRate: 1,
      azure: { configured: false },
      otlp: { configured: true, temporality: 'cumulative' as const },
      consentAccepted: true,
      secureStorage: 'available' as const,
      weakStorageAccepted: false,
      offlineItems: 0,
    };

    window.clubhouse.annexClient.appGetLoggingSettings = vi.fn(async () => ({
      settings: { enabled: true, retention: 'medium' as const, minLogLevel: 'info' as const, namespaces: {} },
      revision: rev('l'),
    }));
    window.clubhouse.annexClient.appGetLoggingNamespaces = vi.fn(async () => ({ namespaces: [] }));
    window.clubhouse.annexClient.appGetTelemetryStatus = vi.fn(async () => baseStatus);
    window.clubhouse.annexClient.appSaveTelemetryAzure = vi.fn()
      .mockResolvedValueOnce({ ok: false as const, reason: 'needs_confirmation' as const, needs: ['destination' as const], status: baseStatus })
      .mockResolvedValueOnce({ ok: true as const, status: { ...baseStatus, azure: { configured: true } } });
    window.clubhouse.annexClient.appClearTelemetryAzure = vi.fn(async () => ({
      ok: true as const,
      status: { ...baseStatus, azure: { configured: false } },
    }));
    window.clubhouse.annexClient.appSaveTelemetryOtlp = vi.fn(async () => ({
      ok: true as const,
      status: { ...baseStatus, otlp: { configured: true, temporality: 'cumulative' as const } },
    }));
    window.clubhouse.annexClient.appClearTelemetryOtlp = vi.fn(async () => ({
      ok: true as const,
      status: { ...baseStatus, otlp: { configured: false, temporality: 'cumulative' as const } },
    }));
    useUIStore.setState({ explorerTab: 'settings', settingsContext: 'app', settingsSubPage: 'logging' });
    const view = render(<MainContentView />);

    // Azure input is password-style; OTLP shows presence-only saved state (never stored endpoint/headers).
    const azureInput = await screen.findByLabelText('Azure connection string') as HTMLInputElement;
    expect(azureInput.type).toBe('password');
    expect(screen.getByTestId('remote-telemetry-otlp-saved')).toHaveTextContent('OTLP destination saved');

    // Save Azure triggers destination confirmation using locally extracted host, then retries with ack and clears input.
    fireEvent.change(azureInput, { target: { value: placeholderCs } });
    fireEvent.click(within(screen.getByTestId('remote-telemetry-azure-controls')).getByRole('button', { name: 'Save' }));
    const confirmModal = await screen.findByTestId('telemetry-confirm');
    expect(confirmModal).toHaveTextContent('example.applicationinsights.azure.com');
    fireEvent.click(within(confirmModal).getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(window.clubhouse.annexClient.appSaveTelemetryAzure).toHaveBeenLastCalledWith(
      'fp-mini',
      placeholderCs,
      { host: 'example.applicationinsights.azure.com' },
    ));
    expect(await screen.findByTestId('remote-telemetry-azure-saved')).toHaveTextContent('Connection string saved');

    // Clear Azure invokes remote clear.
    fireEvent.click(within(screen.getByTestId('remote-telemetry-azure-controls')).getByRole('button', { name: 'Clear' }));
    await waitFor(() => expect(window.clubhouse.annexClient.appClearTelemetryAzure).toHaveBeenCalledWith('fp-mini'));

    // Replace OTLP uses password-style endpoint & header value inputs and clears after save.
    fireEvent.click(within(screen.getByTestId('remote-telemetry-otlp-controls')).getByRole('button', { name: 'Replace' }));
    const otlpInput = screen.getByLabelText('OTLP endpoint') as HTMLInputElement;
    expect(otlpInput.type).toBe('password');
    expect(otlpInput.value).toBe('');
    fireEvent.change(otlpInput, { target: { value: placeholderOtlp } });
    fireEvent.click(within(screen.getByTestId('remote-telemetry-otlp-controls')).getByRole('button', { name: 'Add header' }));
    const headerName = screen.getByLabelText('OTLP header 1 name') as HTMLInputElement;
    const headerVal = screen.getByLabelText('OTLP header 1 value') as HTMLInputElement;
    expect(headerVal.type).toBe('password');
    fireEvent.change(headerName, { target: { value: 'x-placeholder' } });
    fireEvent.change(headerVal, { target: { value: 'PLACEHOLDER_VAL' } });
    fireEvent.click(within(screen.getByTestId('remote-telemetry-otlp-controls')).getByRole('button', { name: 'Save OTLP' }));
    await waitFor(() => expect(window.clubhouse.annexClient.appSaveTelemetryOtlp).toHaveBeenCalledWith(
      'fp-mini',
      { endpoint: placeholderOtlp, headers: [{ name: 'x-placeholder', value: 'PLACEHOLDER_VAL' }] },
    ));

    // Clear OTLP invokes remote clear.
    fireEvent.click(within(screen.getByTestId('remote-telemetry-otlp-controls')).getByRole('button', { name: 'Clear' }));
    await waitFor(() => expect(window.clubhouse.annexClient.appClearTelemetryOtlp).toHaveBeenCalledWith('fp-mini'));

    view.unmount();
  });

  it('ignores a late telemetry mutation response from a previous host and resets saving state on host switch (#4665)', async () => {
    const placeholderCs = 'InstrumentationKey=00000000-0000-4000-8000-000000000000;IngestionEndpoint=https://example.applicationinsights.azure.com/';
    const makeStatus = (configured: boolean) => ({
      exportPaused: false,
      enabled: false,
      running: false,
      destinations: [],
      sampleRate: 1,
      azure: { configured },
      otlp: { configured: false, temporality: 'cumulative' as const },
      consentAccepted: false,
      secureStorage: 'available' as const,
      weakStorageAccepted: false,
      offlineItems: 0,
    });

    let resolveMiniSave!: (value: import('../../../shared/remote-telemetry-parity').RemoteTelemetryEnableResult) => void;
    const miniSavePending = new Promise<import('../../../shared/remote-telemetry-parity').RemoteTelemetryEnableResult>((resolve) => {
      resolveMiniSave = resolve;
    });

    window.clubhouse.annexClient.appGetLoggingSettings = vi.fn(async () => ({
      settings: { enabled: true, retention: 'medium' as const, minLogLevel: 'info' as const, namespaces: {} },
      revision: rev('l'),
    }));
    window.clubhouse.annexClient.appGetLoggingNamespaces = vi.fn(async () => ({ namespaces: [] }));
    window.clubhouse.annexClient.appGetTelemetryStatus = vi.fn(async (fp) => makeStatus(fp === 'fp-studio'));
    window.clubhouse.annexClient.appSaveTelemetryAzure = vi.fn(() => miniSavePending);

    useUIStore.setState({ explorerTab: 'settings', settingsContext: 'app', settingsSubPage: 'logging' });
    const view = render(<MainContentView />);

    // Start saving Azure on Mac Mini; promise remains pending.
    const miniInput = await screen.findByLabelText('Azure connection string') as HTMLInputElement;
    fireEvent.change(miniInput, { target: { value: placeholderCs } });
    fireEvent.click(within(screen.getByTestId('remote-telemetry-azure-controls')).getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(window.clubhouse.annexClient.appSaveTelemetryAzure).toHaveBeenCalledWith('fp-mini', placeholderCs));

    // Switch to Mac Studio while Mac Mini's save is still in-flight.
    fireEvent.change(screen.getByTestId('settings-computer-select'), { target: { value: 'studio' } });
    expect(await screen.findByTestId('remote-telemetry-azure-saved')).toHaveTextContent('Connection string saved');
    // Saving state must have been reset for Mac Studio so Replace/Clear are enabled.
    expect(within(screen.getByTestId('remote-telemetry-azure-controls')).getByRole('button', { name: 'Replace' })).toBeEnabled();

    // Now Mac Mini's stale save resolves with needs_confirmation and azure.configured=false.
    await act(async () => {
      resolveMiniSave({ ok: false, reason: 'needs_confirmation', needs: ['destination'], status: makeStatus(false) });
      await Promise.resolve();
    });

    // Must not open a confirm dialog on Mac Studio or clobber Mac Studio's saved status.
    expect(screen.queryByTestId('telemetry-confirm')).not.toBeInTheDocument();
    expect(screen.getByTestId('remote-telemetry-azure-saved')).toHaveTextContent('Connection string saved');
    expect(window.clubhouse.annexClient.appSaveTelemetryAzure).toHaveBeenCalledTimes(1);

    view.unmount();
  });
});

describe('remote plan limits (#4674)', () => {
  const props = { satelliteId: 'one', fingerprint: 'fp-one', hostName: 'Computer one', connected: true, generation: 1 };
  const summary = (used = 40): UsageSummary => ({
    days: 1, since: '2026-12-09', roles: [], otherProviders: [], noLines: true, linesRecorded: true,
    providers: [{ id: 'codex-cli', name: 'Codex', quotaKind: 'reader', quota: {
      state: 'known', source: 'cli_query', asOf: new Date(Date.now() - 3 * 3_600_000 - 5_000).toISOString(),
      weekly: { usedPercent: used, resetsAt: new Date(Date.now() + 2 * 86_400_000).toISOString() },
      fiveHour: { usedPercent: 10, resetsAt: new Date(Date.now() + 3_600_000).toISOString() },
    }, projections: { weekly: [{ lookback: '2h', newestAt: Date.now(), outcome: 'left', leftPercent: 15 }] } }],
  });
  const row = () => screen.getByTestId('usage-quota-codex-cli');
  const refresh = () => fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));

  it('renders the host percentages, reset times, pace and projections as accessible bars', async () => {
    const data = summary();
    data.providers.push({ id: 'antigravity-cli', name: 'Antigravity CLI', quotaKind: 'reader', quota: {
      state: 'known', source: 'cli_query', asOf: new Date().toISOString(),
      buckets: [
        { group: 'Claude and GPT models', bucket: 'Weekly limit', window: 'weekly', usedPercent: 100, limitReached: true, resetsAt: new Date(Date.now() + 86_400_000).toISOString() },
        { group: 'Gemini Models', bucket: 'Weekly limit', window: 'weekly', usedPercent: 75, resetsAt: new Date(Date.now() + 86_400_000).toISOString() },
      ],
    } });
    window.clubhouse.annexClient.appGetUsageSummary = vi.fn(async () => data);
    render(<RemoteUsageSettingsView {...props} />);
    expect(await screen.findByRole('meter', { name: 'Codex weekly limit' })).toHaveAttribute('aria-valuenow', '40');
    expect(screen.getByRole('meter', { name: 'Codex 5-hour limit' })).toHaveAttribute('aria-valuenow', '10');
    expect(row()).toHaveTextContent('as of 3h ago');
    expect(row()).toHaveTextContent(/Resets/);
    expect(row()).toHaveTextContent(/Even pace/);
    expect(row()).toHaveTextContent(/projected ~85% used at reset/);
    const agy = screen.getByTestId('usage-quota-antigravity-cli');
    expect(within(agy).getByRole('meter', { name: /Gemini Models/ })).toHaveAttribute('aria-valuenow', '75');
    const secondary = within(agy).getByText('Other model pools');
    expect(secondary.closest('details')).not.toHaveAttribute('open');
    fireEvent.click(secondary);
    expect(secondary.closest('details')).toHaveAttribute('open');
    expect(within(agy).getByRole('meter', { name: /Claude\/GPT/ })).toHaveAttribute('aria-valuetext', '100% used (Limit reached)');
    expect(agy).toHaveTextContent(/Gemini Models.*75% used.*Claude\/GPT/);
    expect(within(agy).queryByRole('button')).toBeNull();
  });

  it('keeps paired groups distinct without exposing private names in headings, bucket labels or meters', async () => {
    const data = summary();
    data.providers[0].quota!.modelWindows = [
      { name: 'PRIVATE_MODEL_A', usedPercent: 15, resetsAt: null },
      { name: 'PRIVATE_MODEL_B', usedPercent: 45, resetsAt: null },
    ];
    data.providers.push({ id: 'antigravity-cli', name: 'Antigravity CLI', quotaKind: 'reader', quota: {
      state: 'known', source: 'cli_query', asOf: new Date().toISOString(),
      buckets: [
        { group: 'Gemini Models', bucket: 'Weekly limit', window: 'weekly', usedPercent: 0, resetsAt: null },
        { group: 'PRIVATE_MODEL', bucket: 'PRIVATE_A', window: 'weekly', usedPercent: 25, resetsAt: null },
        { group: 'PRIVATE_MODEL', bucket: 'PRIVATE_B', window: 'weekly', usedPercent: 40, resetsAt: null },
        { group: 'PRIVATE_MODEL_2', bucket: 'PRIVATE_A', window: 'weekly', usedPercent: 70, resetsAt: null },
        { group: '', bucket: 'PRIVATE_A', window: 'weekly', usedPercent: 10, resetsAt: null },
        { group: '', bucket: 'PRIVATE_B', window: 'weekly', usedPercent: 20, resetsAt: null },
        { group: '', bucket: 'PRIVATE_C', window: 'PRIVATE_WINDOW', usedPercent: 35, resetsAt: null },
      ],
    } });
    window.clubhouse.annexClient.appGetUsageSummary = vi.fn(async () => data);
    render(<RemoteUsageSettingsView {...props} />);
    await screen.findByRole('meter', { name: /Gemini Models/ });
    const agy = screen.getByTestId('usage-quota-antigravity-cli');
    for (const secondary of within(agy).getAllByText('Other model pools')) {
      expect(secondary.closest('details')).not.toHaveAttribute('open');
      fireEvent.click(secondary);
      expect(secondary.closest('details')).toHaveAttribute('open');
    }
    expect(within(agy).getByText('Model group 2')).toBeVisible();
    expect(within(agy).getByText('Model group 3')).toBeVisible();
    const meters = within(agy).getAllByRole('meter', { name: /Model group 2 weekly limit/ });
    expect(meters.map(m => m.getAttribute('aria-valuenow'))).toEqual(['25', '40']);
    expect(within(agy).getByRole('meter', { name: /Model group 3 weekly limit/ })).toHaveAttribute('aria-valuenow', '70');
    const ungrouped = within(agy).getAllByRole('meter', { name: 'Antigravity CLI weekly limit' });
    expect(ungrouped.map(m => m.getAttribute('aria-valuenow'))).toEqual(['10', '20']);
    expect(within(agy).getByRole('meter', { name: 'Antigravity CLI other limit' })).toHaveAttribute('aria-valuenow', '35');
    expect(agy.innerHTML).not.toContain('PRIVATE');
    expect(within(row()).getByRole('meter', { name: 'Codex Model 1 weekly limit' })).toHaveAttribute('aria-valuenow', '15');
    expect(within(row()).getByRole('meter', { name: 'Codex Model 2 weekly limit' })).toHaveAttribute('aria-valuenow', '45');
    expect(row().innerHTML).not.toContain('PRIVATE');
  });

  it('keeps dated visible bars after unknown and rejected refreshes, then replaces them on recovery', async () => {
    const failed: UsageSummary = { ...summary(), providers: [{ id: 'codex-cli', name: 'Codex', quotaKind: 'reader', quota: { state: 'unknown', unknownReason: 'read_failed', source: 'cli_query', asOf: null } }] };
    const read = vi.fn().mockResolvedValueOnce(summary()).mockResolvedValueOnce(failed).mockRejectedValueOnce(new Error('unavailable')).mockResolvedValueOnce(summary(20));
    window.clubhouse.annexClient.appGetUsageSummary = read;
    render(<RemoteUsageSettingsView {...props} />);
    await screen.findByRole('meter', { name: 'Codex weekly limit' });
    refresh();
    await waitFor(() => expect(row()).toHaveTextContent('couldn’t refresh'));
    expect(row()).toHaveTextContent('40% used');
    expect(row()).toHaveTextContent('as of 3h ago');
    expect(read).toHaveBeenLastCalledWith('fp-one', 1, { refreshQuota: true });
    refresh();
    await screen.findByRole('alert');
    expect(row()).toHaveTextContent('40% used');
    refresh();
    await waitFor(() => expect(screen.getByRole('meter', { name: 'Codex weekly limit' })).toHaveAttribute('aria-valuenow', '20'));
    expect(row()).not.toHaveTextContent('couldn’t refresh');
  });

  it('keeps a failed-refresh warning when a period change returns the old cached reading', async () => {
    const data = summary();
    const failed: UsageSummary = { ...data, providers: [{ id: 'codex-cli', name: 'Codex', quotaKind: 'reader', quota: { state: 'unknown', unknownReason: 'read_failed', source: 'cli_query', asOf: null } }] };
    window.clubhouse.annexClient.appGetUsageSummary = vi.fn().mockResolvedValueOnce(data).mockResolvedValueOnce(failed).mockResolvedValueOnce(data);
    render(<RemoteUsageSettingsView {...props} />);
    await screen.findByRole('meter', { name: 'Codex weekly limit' });
    refresh();
    await waitFor(() => expect(row()).toHaveTextContent('couldn’t refresh'));
    fireEvent.click(screen.getByRole('button', { name: 'Last 7 days' }));
    await waitFor(() => expect(window.clubhouse.annexClient.appGetUsageSummary).toHaveBeenLastCalledWith('fp-one', 7, undefined));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh' })).toBeEnabled());
    expect(row()).toHaveTextContent('40% used');
    expect(row()).toHaveTextContent('couldn’t refresh');
  });

  it('clears the old host bars immediately and ignores its late refresh reply', async () => {
    let oldReply!: (value: UsageSummary) => void;
    let newReply!: (value: UsageSummary) => void;
    window.clubhouse.annexClient.appGetUsageSummary = vi.fn().mockResolvedValueOnce(summary())
      .mockImplementationOnce(() => new Promise<UsageSummary>((resolve) => { oldReply = resolve; }))
      .mockImplementationOnce(() => new Promise<UsageSummary>((resolve) => { newReply = resolve; }));
    const view = render(<RemoteUsageSettingsView {...props} />);
    await screen.findByRole('meter', { name: 'Codex weekly limit' });
    refresh();
    await waitFor(() => expect(oldReply).toBeTypeOf('function'));
    view.rerender(<RemoteUsageSettingsView {...props} satelliteId="two" fingerprint="fp-two" hostName="Computer two" />);
    expect(screen.queryByRole('meter')).toBeNull();
    await waitFor(() => expect(newReply).toBeTypeOf('function'));
    await act(async () => { oldReply(summary(5)); });
    expect(screen.queryByRole('meter')).toBeNull();
    await act(async () => { newReply(summary(80)); });
    expect(screen.getByRole('meter', { name: 'Codex weekly limit' })).toHaveAttribute('aria-valuenow', '80');
  });

  it('leaves an older host with missing quota windows explicitly unknown', async () => {
    window.clubhouse.annexClient.appGetUsageSummary = vi.fn(async () => ({ ...summary(), providers: [{ id: 'codex-cli', name: 'Codex', quotaKind: 'reader' as const }] }));
    render(<RemoteUsageSettingsView {...props} />);
    await waitFor(() => expect(window.clubhouse.annexClient.appGetUsageSummary).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh' })).toBeEnabled());
    expect(row()).toHaveTextContent('unknown');
    expect(screen.queryByRole('meter')).toBeNull();
  });
});
