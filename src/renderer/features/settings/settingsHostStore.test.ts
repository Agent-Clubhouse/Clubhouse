import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { useChromeStore } from '../../chrome/chromeStore';
import { useAnnexClientStore, type SatelliteConnection } from '../../stores/annexClientStore';
import { useProjectStore } from '../../stores/projectStore';
import { namespacedProjectId } from '../../stores/remoteProjectStore';
import { useUIStore } from '../../stores/uiStore';
import { useDispatcherStore } from '../dispatcher/dispatcherStore';
import { useRemoteDispatcherSelection } from '../dispatcher/remoteDispatcherSelection';
import { useWelcomeTourStore } from '../welcome-tour/welcomeTourStore';
import {
  settingsComputerOptionLabel,
  useSettingsHost,
  useSettingsHostStore,
} from './settingsHostStore';

function makeSatellite(overrides: Partial<SatelliteConnection> = {}): SatelliteConnection {
  return {
    id: 'sat-1',
    alias: 'Mac Mini',
    icon: 'computer',
    color: 'blue',
    fingerprint: 'aa:bb:cc:dd:ee:f1',
    state: 'connected',
    host: '127.0.0.1',
    mainPort: 7443,
    pairingPort: 7444,
    snapshot: null,
    lastError: null,
    ...overrides,
  };
}

function resetStores() {
  useSettingsHostStore.setState({ hostId: null });
  useAnnexClientStore.setState({ satellites: [] });
  useUIStore.setState({
    explorerTab: 'agents',
    previousExplorerTab: null,
    settingsContext: 'app',
    activeHostId: null,
    dispatcherOpen: false,
  });
  useProjectStore.setState({ activeProjectId: null, projects: [] });
  useChromeStore.setState({ newAgent: null });
  useDispatcherStore.setState({ state: null, project: null });
  useRemoteDispatcherSelection.setState({ machine: null, controller: false, approvalsOnly: false });
  useWelcomeTourStore.setState({ open: false });
  localStorage.clear();
}

beforeEach(() => {
  resetStores();
});

afterEach(() => {
  cleanup();
  resetStores();
});

describe('useSettingsHostStore', () => {
  it('sets hostId by satellite id or fingerprint, and normalizes unknown ids to null', () => {
    const sat = makeSatellite({ id: 'sat-1', fingerprint: '11:22:33:44' });
    useAnnexClientStore.setState({ satellites: [sat] });

    expect(useSettingsHostStore.getState().hostId).toBeNull();

    useSettingsHostStore.getState().setHostId('sat-1');
    expect(useSettingsHostStore.getState().hostId).toBe('sat-1');

    useSettingsHostStore.getState().setHostId(null);
    expect(useSettingsHostStore.getState().hostId).toBeNull();

    // Fingerprint resolves to the satellite's canonical id.
    useSettingsHostStore.getState().setHostId('11:22:33:44');
    expect(useSettingsHostStore.getState().hostId).toBe('sat-1');

    // Unknown id falls back to this computer (null).
    useSettingsHostStore.getState().setHostId('missing-satellite');
    expect(useSettingsHostStore.getState().hostId).toBeNull();
  });

  it('resets settingsContext to app only when the project context belongs to a different host', () => {
    const sat1 = makeSatellite({ id: 'sat-1', fingerprint: 'fp-1' });
    const sat2 = makeSatellite({ id: 'sat-2', fingerprint: 'fp-2', alias: 'Studio' });
    useAnnexClientStore.setState({ satellites: [sat1, sat2] });

    const remoteProj1 = namespacedProjectId('sat-1', 'proj-a');
    useUIStore.setState({ settingsContext: remoteProj1 });

    // Switching to the same host keeps settingsContext intact.
    useSettingsHostStore.getState().setHostId('sat-1');
    expect(useUIStore.getState().settingsContext).toBe(remoteProj1);

    // Switching to another satellite resets settingsContext to app.
    useSettingsHostStore.getState().setHostId('sat-2');
    expect(useUIStore.getState().settingsContext).toBe('app');

    // Local project context stays when targeting this computer, resets when targeting a satellite.
    useUIStore.setState({ settingsContext: 'local-proj' });
    useSettingsHostStore.getState().setHostId(null);
    expect(useUIStore.getState().settingsContext).toBe('local-proj');

    useSettingsHostStore.getState().setHostId('sat-1');
    expect(useUIStore.getState().settingsContext).toBe('app');
  });

  it('falls back to this computer when the selected satellite is unpaired', () => {
    const sat1 = makeSatellite({ id: 'sat-1', fingerprint: 'fp-1' });
    const sat2 = makeSatellite({ id: 'sat-2', fingerprint: 'fp-2', alias: 'Studio' });
    useAnnexClientStore.setState({ satellites: [sat1, sat2] });
    useSettingsHostStore.getState().setHostId('sat-1');
    useUIStore.setState({ settingsContext: namespacedProjectId('sat-1', 'proj-a') });

    // Removing another satellite does not disturb sat-1.
    useAnnexClientStore.setState({ satellites: [sat1] });
    expect(useSettingsHostStore.getState().hostId).toBe('sat-1');
    expect(useUIStore.getState().settingsContext).toBe(namespacedProjectId('sat-1', 'proj-a'));

    // Removing sat-1 falls back to null and clears its project settingsContext.
    useAnnexClientStore.setState({ satellites: [] });
    expect(useSettingsHostStore.getState().hostId).toBeNull();
    expect(useUIStore.getState().settingsContext).toBe('app');
  });
});

describe('UI store synchronization', () => {
  it('defaults hostId to the displayed remote project when entering Settings', () => {
    const sat1 = makeSatellite({ id: 'sat-1', fingerprint: 'fp-1' });
    useAnnexClientStore.setState({ satellites: [sat1] });
    useProjectStore.setState({ activeProjectId: namespacedProjectId('sat-1', 'proj-a') });

    useUIStore.setState({ explorerTab: 'settings' });
    expect(useSettingsHostStore.getState().hostId).toBe('sat-1');
  });

  it('defaults hostId to this computer when entering Settings from a local project, help tab, or welcome tour', () => {
    const sat1 = makeSatellite({ id: 'sat-1', fingerprint: 'fp-1' });
    useAnnexClientStore.setState({ satellites: [sat1] });
    useSettingsHostStore.getState().setHostId('sat-1');

    // Local active project.
    useProjectStore.setState({ activeProjectId: 'local-proj' });
    useUIStore.setState({ explorerTab: 'settings' });
    expect(useSettingsHostStore.getState().hostId).toBeNull();

    // Returning to help tab, selecting sat-1 as activeHostId, then entering Settings -> help yields null.
    useUIStore.setState({ explorerTab: 'help', activeHostId: 'sat-1' });
    useProjectStore.setState({ activeProjectId: null });
    useSettingsHostStore.getState().setHostId('sat-1');
    useUIStore.setState({ explorerTab: 'settings' });
    expect(useSettingsHostStore.getState().hostId).toBeNull();

    // Welcome tour open overrides remote project -> null.
    useUIStore.setState({ explorerTab: 'agents' });
    useProjectStore.setState({ activeProjectId: namespacedProjectId('sat-1', 'proj-a') });
    useWelcomeTourStore.setState({ open: true });
    useSettingsHostStore.getState().setHostId('sat-1');
    useUIStore.setState({ explorerTab: 'settings' });
    expect(useSettingsHostStore.getState().hostId).toBeNull();
  });

  it('defaults hostId to the displayed remote Dispatcher computer when entering Settings', () => {
    const sat1 = makeSatellite({ id: 'sat-1', fingerprint: 'AA:BB:CC:DD' });
    useAnnexClientStore.setState({ satellites: [sat1] });
    useDispatcherStore.setState({
      project: { id: '__dispatcher__', name: 'Dispatcher', path: '/tmp/dispatcher' },
      state: { chatAgentId: 'disp-chat' } as never,
    });
    useRemoteDispatcherSelection.setState({ machine: 'aa:bb:cc:dd' });
    useUIStore.setState({ explorerTab: 'agents', dispatcherOpen: true });

    useUIStore.setState({ explorerTab: 'settings' });
    expect(useSettingsHostStore.getState().hostId).toBe('sat-1');
  });

  it('follows the project host when entering Settings directly into project settings, and resets unknown hosts', () => {
    const sat1 = makeSatellite({ id: 'sat-1', fingerprint: 'fp-1' });
    useAnnexClientStore.setState({ satellites: [sat1] });
    useProjectStore.setState({ activeProjectId: 'local-proj' });

    const sat1Proj = namespacedProjectId('sat-1', 'proj-a');
    useUIStore.setState({ explorerTab: 'settings', settingsContext: sat1Proj });
    expect(useSettingsHostStore.getState().hostId).toBe('sat-1');
    expect(useUIStore.getState().settingsContext).toBe(sat1Proj);

    // Leaving and re-entering for an unpaired satellite's project normalizes host to null and context to app.
    useUIStore.setState({ explorerTab: 'agents', settingsContext: 'app' });
    const goneProj = namespacedProjectId('gone-sat', 'proj-z');
    useUIStore.setState({ explorerTab: 'settings', settingsContext: goneProj });
    expect(useSettingsHostStore.getState().hostId).toBeNull();
    expect(useUIStore.getState().settingsContext).toBe('app');
  });

  it('clears a stale settingsContext from another host when re-entering Settings on a different displayed host', () => {
    const sat1 = makeSatellite({ id: 'sat-1', fingerprint: 'fp-1' });
    useAnnexClientStore.setState({ satellites: [sat1] });
    useUIStore.setState({ explorerTab: 'agents', settingsContext: namespacedProjectId('sat-1', 'proj-a') });
    useProjectStore.setState({ activeProjectId: 'local-proj' });

    useUIStore.setState({ explorerTab: 'settings' });
    expect(useSettingsHostStore.getState().hostId).toBeNull();
    expect(useUIStore.getState().settingsContext).toBe('app');
  });

  it('updates hostId when switching settingsContext to a project while already in Settings, and ignores changes outside Settings', () => {
    const sat1 = makeSatellite({ id: 'sat-1', fingerprint: 'fp-1' });
    useAnnexClientStore.setState({ satellites: [sat1] });
    useUIStore.setState({ explorerTab: 'settings' });

    useUIStore.setState({ settingsContext: namespacedProjectId('sat-1', 'proj-a') });
    expect(useSettingsHostStore.getState().hostId).toBe('sat-1');

    // Switching back to app keeps the selected remote host.
    useUIStore.setState({ settingsContext: 'app' });
    expect(useSettingsHostStore.getState().hostId).toBe('sat-1');

    // Switching to a local project switches hostId back to null.
    useUIStore.setState({ settingsContext: 'local-proj' });
    expect(useSettingsHostStore.getState().hostId).toBeNull();

    // Outside Settings, changing settingsContext does not alter hostId.
    useUIStore.setState({ explorerTab: 'agents' });
    useUIStore.setState({ settingsContext: namespacedProjectId('sat-1', 'proj-a') });
    expect(useSettingsHostStore.getState().hostId).toBeNull();
  });
});

describe('useSettingsHost', () => {
  it('returns this computer when hostId is null or unmatched', () => {
    const { result } = renderHook(() => useSettingsHost());
    expect(result.current).toEqual({
      satellite: null,
      hostId: null,
      fingerprint: null,
      hostName: 'this computer',
      connected: true,
    });
  });

  it('resolves connected, offline, needs-pairing, and fallback names/fingerprints reactively', () => {
    const sat = makeSatellite({
      id: 'sat-1',
      alias: '  ',
      fingerprint: '',
      state: 'connected',
      snapshot: { machine: { name: 'Build Box' } } as unknown as SatelliteConnection['snapshot'],
    });
    useAnnexClientStore.setState({ satellites: [sat] });
    useSettingsHostStore.getState().setHostId('sat-1');

    const { result } = renderHook(() => useSettingsHost());
    expect(result.current).toEqual({
      satellite: sat,
      hostId: 'sat-1',
      fingerprint: 'sat-1',
      hostName: 'Build Box',
      connected: true,
    });

    // Offline satellite with no name falls back to 'Other computer' and connected: false.
    const offlineSat = makeSatellite({
      id: 'sat-1',
      alias: '',
      fingerprint: 'aa:bb:cc:dd',
      state: 'disconnected',
      snapshot: null,
    });
    act(() => {
      useAnnexClientStore.setState({ satellites: [offlineSat] });
    });
    expect(result.current.hostName).toBe('Other computer');
    expect(result.current.fingerprint).toBe('aa:bb:cc:dd');
    expect(result.current.connected).toBe(false);

    // Connected state with needsPairing is still not connected for editing.
    act(() => {
      useAnnexClientStore.setState({
        satellites: [{ ...offlineSat, alias: 'Mini', state: 'connected', needsPairing: true }],
      });
    });
    expect(result.current.hostName).toBe('Mini');
    expect(result.current.connected).toBe(false);
  });
});

describe('settingsComputerOptionLabel', () => {
  it('omits the fingerprint tail when names are unique and falls back to snapshot name or Other computer', () => {
    const a = makeSatellite({ id: 'a', alias: 'Studio', fingerprint: '11:22:ab:cd' });
    const b = makeSatellite({
      id: 'b',
      alias: '',
      fingerprint: '33:44:ef:01',
      snapshot: { machine: { name: 'Laptop' } } as unknown as SatelliteConnection['snapshot'],
    });
    const c = makeSatellite({ id: 'c', alias: '', fingerprint: '55:66:77:88', snapshot: null });
    const all = [a, b, c];

    expect(settingsComputerOptionLabel(a, all)).toBe('Studio');
    expect(settingsComputerOptionLabel(b, all)).toBe('Laptop');
    expect(settingsComputerOptionLabel(c, all)).toBe('Other computer');
  });

  it('appends the last 4 uppercase fingerprint hex chars only when names collide case-insensitively', () => {
    const a = makeSatellite({ id: 'a', alias: 'Mac Mini', fingerprint: 'aa:bb:cc:de:f1' });
    const b = makeSatellite({ id: 'b', alias: 'mac mini', fingerprint: '11:22:33:45:ab' });
    const noFp = makeSatellite({ id: 'c', alias: 'MAC MINI', fingerprint: '' });
    const all = [a, b, noFp];

    expect(settingsComputerOptionLabel(a, all)).toBe('Mac Mini (DEF1)');
    expect(settingsComputerOptionLabel(b, all)).toBe('mac mini (45AB)');
    expect(settingsComputerOptionLabel(noFp, all)).toBe('MAC MINI');
  });

  it('appends offline and needs-pairing suffixes, with needs pairing taking precedence', () => {
    const dup1 = makeSatellite({ id: 'a', alias: 'Studio', fingerprint: 'aa:bb:cc:12:34', state: 'disconnected' });
    const dup2 = makeSatellite({
      id: 'b',
      alias: 'Studio',
      fingerprint: 'aa:bb:cc:99:ff',
      state: 'disconnected',
      needsPairing: true,
    });
    const all = [dup1, dup2];

    expect(settingsComputerOptionLabel(dup1, all)).toBe('Studio (1234) (offline)');
    expect(settingsComputerOptionLabel(dup2, all)).toBe('Studio (99FF) (needs pairing)');
  });
});
