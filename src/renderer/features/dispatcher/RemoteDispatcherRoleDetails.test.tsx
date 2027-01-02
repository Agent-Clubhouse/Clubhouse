import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SatelliteConnection, SatelliteSnapshot } from '../../../shared/types';
import type { RemoteDispatcherPresence } from '../../../shared/dispatcher-presence';
import { REMOTE_DETAILS_CARD_IDS } from '../../../shared/remote-agent-details';
import { REMOTE_ACTION_PAGE_SOURCE } from '../../../shared/remote-action-page';
import type { SelectedDispatcherDetails } from '../../../shared/selected-dispatcher-details';
import { useAnnexClientStore } from '../../stores/annexClientStore';
import { RemoteDispatcherRoleDetails } from './RemoteDispatcherRoleDetails';

const remotePeer = (machineId: string, extra: Partial<RemoteDispatcherPresence> = {}): RemoteDispatcherPresence => ({
  machineId,
  machineName: machineId,
  address: `dispatcher@${machineId}`,
  dispatcherName: 'Peer Dispatcher',
  label: `Dispatcher on ${machineId}`,
  state: 'online',
  link: { state: 'active' },
  ...extra,
});

const makeSnapshot = (extra: Partial<SatelliteSnapshot> = {}): SatelliteSnapshot => ({
  projects: [],
  agents: {},
  quickAgents: {},
  theme: null,
  orchestrators: [],
  pendingPermissions: [],
  lastSeq: 1,
  dispatcher: { enabled: true, agent: null },
  dispatcherPresence: { remotes: [remotePeer('peer-alpha')] },
  ...extra,
});

const makeSatellite = (extra: Partial<SatelliteConnection> = {}): SatelliteConnection => ({
  id: 'sat-1',
  alias: 'Build Box',
  fingerprint: 'HOST-FP-1',
  state: 'connected',
  snapshot: makeSnapshot(),
  snapshotReceipt: 'receipt-1',
  connectionGeneration: 0,
  icon: '',
  color: 'blue',
  host: 'build-box.local',
  mainPort: 4001,
  pairingPort: 4002,
  lastError: null,
  ...extra,
});

function makeRoleDetails(overrides?: {
  agentId?: string;
  readAt?: number;
  settings?: Partial<NonNullable<SelectedDispatcherDetails['details']['settings']>> | null;
  detailsExtra?: Partial<SelectedDispatcherDetails['details']>;
}): SelectedDispatcherDetails {
  const agentId = overrides?.agentId ?? 'disp-role-1';
  const defaultSettings: NonNullable<SelectedDispatcherDetails['details']['settings']> = {
    version: 1,
    agentId,
    readOnly: true,
    provider: 'Claude Code',
    model: 'claude-opus-5.6',
    runtime: 'chat',
    access: 'Ask first',
    executionPolicy: 'Host default sandbox',
    autoSleep: '30 min',
    context: '200k tokens',
    setup: {
      state: 'ok',
      managed: true,
      template: 'Ops Dispatcher',
      instructions: '3 blocks',
      skills: ['triage', 'release'],
      mcps: ['clubhouse'],
      waiting: true,
    },
  };
  const resolvedSettings = overrides?.settings === null
    ? null
    : { ...defaultSettings, ...overrides?.settings };

  return {
    version: 1,
    role: 'dispatcher',
    agentId,
    details: {
      version: 1,
      agentId,
      readOnly: true,
      readAt: overrides?.readAt ?? 1_700_000_000_000,
      providerId: 'claude-code',
      running: true,
      status: 'running',
      spawnedAt: 1_700_000_000_000,
      sessionId: 'sess-1',
      nativeSessionId: null,
      settings: resolvedSettings,
      cards: REMOTE_DETAILS_CARD_IDS.map((id) => ({
        id,
        title: id,
        state: 'ok',
        summary: `Summary for ${id}`,
        rows: [{ label: `${id} row`, value: `Value for ${id}` }],
        notes: [],
        omitted: 0,
        observedAt: 1_700_000_000_000,
      })),
      ...overrides?.detailsExtra,
    },
  };
}

let dispatcherDetailsSpy: ReturnType<typeof vi.fn>;

async function flushDebounce(): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(150);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  useAnnexClientStore.setState({
    satellites: [makeSatellite()],
    satellitePaused: {},
  });
  dispatcherDetailsSpy = vi.fn(async () => ({ status: 'ok', value: makeRoleDetails() }));
  Object.assign(window.clubhouse.annexClient, { dispatcherDetails: dispatcherDetailsSpy });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('RemoteDispatcherRoleDetails', () => {
  it('renders full settings, setup summary, evidence cards, peers, and publishedLink for a connected host', async () => {
    render(
      <RemoteDispatcherRoleDetails
        machineId="HoSt-Fp-1"
        dispatcherName="Build Dispatcher"
        publishedLink="Active over LAN"
      />,
    );

    // Loading state before the 150ms debounce fires.
    expect(screen.getByTestId('remote-dispatcher-role-status')).toHaveTextContent(
      'Reading Dispatcher details from the selected host…',
    );
    expect(screen.getByRole('button', { name: 'Refresh Dispatcher details' })).toBeDisabled();

    await flushDebounce();

    expect(dispatcherDetailsSpy).toHaveBeenCalledTimes(1);
    expect(dispatcherDetailsSpy).toHaveBeenCalledWith('host-fp-1');
    expect(screen.getByTestId('remote-dispatcher-role-status')).toHaveTextContent(
      'Read-only Dispatcher metadata read from Build Box at',
    );
    expect(screen.getByRole('button', { name: 'Refresh Dispatcher details' })).toBeEnabled();

    const settingsCard = screen.getByTestId('details-card-settings');
    expect(screen.getByTestId('details-card-settings-summary')).toHaveTextContent('Claude Code · claude-opus-5.6');
    expect(settingsCard).toHaveTextContent('On · host snapshot');
    expect(settingsCard).toHaveTextContent('Chat');
    expect(settingsCard).toHaveTextContent('Ask first');
    expect(settingsCard).toHaveTextContent('Host default sandbox');
    expect(settingsCard).toHaveTextContent('30 min');
    expect(settingsCard).toHaveTextContent('200k tokens');
    expect(settingsCard).toHaveTextContent('By Clubhouse · Ops Dispatcher');
    expect(settingsCard).toHaveTextContent('3 blocks');
    expect(settingsCard).toHaveTextContent('triage, release');
    expect(settingsCard).toHaveTextContent('clubhouse');
    expect(settingsCard).toHaveTextContent('Setup changed. Applies when it restarts or next wakes.');
    expect(settingsCard).toHaveTextContent('Value for settings');

    const connectionsCard = screen.getByTestId('details-card-connections');
    expect(connectionsCard).toHaveTextContent('Active over LAN');
    expect(connectionsCard).toHaveTextContent('published controller-connection observation');
    expect(connectionsCard).toHaveTextContent('Value for connections');
    expect(connectionsCard).toHaveTextContent('Source pages need a host update.');

    const peersCard = screen.getByTestId('details-card-other-machines');
    expect(within(peersCard).getByTestId('other-machine-peer-alpha')).toBeInTheDocument();

    const actionsCard = screen.getByTestId('details-card-actions');
    expect(actionsCard).toHaveTextContent('Value for actions');
    expect(actionsCard).toHaveTextContent('Relationship pages need a host update.');
  });

  it('handles terminal runtime, omitted optional fields, unmanaged/empty/null setup lists, and fallback alias', async () => {
    useAnnexClientStore.setState({ satellites: [makeSatellite({ alias: '' })] });
    dispatcherDetailsSpy.mockResolvedValue({
      status: 'ok',
      value: makeRoleDetails({
        settings: {
          runtime: 'terminal',
          autoSleep: null,
          context: null,
          setup: {
            state: 'ok',
            managed: false,
            template: null,
            instructions: 'None',
            skills: null,
            mcps: [],
          },
        },
      }),
    });

    render(<RemoteDispatcherRoleDetails machineId="host-fp-1" dispatcherName="Disp" />);
    await flushDebounce();

    expect(screen.getByTestId('remote-dispatcher-role-status')).toHaveTextContent('from the selected host at');
    const settingsCard = screen.getByTestId('details-card-settings');
    expect(settingsCard).toHaveTextContent('Terminal');
    expect(settingsCard).not.toHaveTextContent('Auto-sleep');
    expect(settingsCard).not.toHaveTextContent('Context');
    expect(settingsCard).not.toHaveTextContent('By Clubhouse');
    expect(settingsCard).toHaveTextContent('Not shared by host');
    expect(settingsCard).toHaveTextContent('None');
    expect(settingsCard).not.toHaveTextContent('Setup changed.');

    // No publishedLink passed -> no controller-connection row.
    expect(screen.getByTestId('details-card-connections')).not.toHaveTextContent('Connection from here');
  });

  it('renders managed without template and setup error fallback when setup.state is error', async () => {
    dispatcherDetailsSpy.mockResolvedValueOnce({
      status: 'ok',
      value: makeRoleDetails({
        settings: {
          setup: {
            state: 'ok',
            managed: true,
            template: null,
            instructions: '1 block',
            skills: [],
            mcps: null,
          },
        },
      }),
    });

    const { rerender } = render(<RemoteDispatcherRoleDetails machineId="host-fp-1" dispatcherName="Disp" />);
    await flushDebounce();
    expect(screen.getByTestId('details-card-settings')).toHaveTextContent('By Clubhouse');
    expect(screen.getByTestId('details-card-settings')).not.toHaveTextContent('By Clubhouse ·');

    dispatcherDetailsSpy.mockResolvedValueOnce({
      status: 'ok',
      value: makeRoleDetails({
        settings: {
          setup: {
            state: 'error',
            managed: false,
            template: null,
            instructions: '',
            skills: null,
            mcps: null,
          },
        },
      }),
    });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Dispatcher details' }));
    await flushDebounce();
    expect(screen.getByTestId('details-card-settings')).toHaveTextContent('The host’s configured setup summary is unavailable.');
    rerender(<RemoteDispatcherRoleDetails machineId="host-fp-1" dispatcherName="Disp" />);
  });

  it.each([
    {
      label: 'missing satellite',
      satellites: [] as SatelliteConnection[],
      satellitePaused: {},
      expected: 'This computer has no connected read from the selected host.',
    },
    {
      label: 'disconnected host',
      satellites: [makeSatellite({ state: 'disconnected' })],
      satellitePaused: {},
      expected: 'This computer has no connected read from the selected host.',
    },
    {
      label: 'needsPairing',
      satellites: [makeSatellite({ needsPairing: true })],
      satellitePaused: {},
      expected: 'Pairing with this host is unavailable. Access must be renewed before reading host details.',
    },
    {
      label: 'snapshotUnavailable',
      satellites: [makeSatellite({ snapshotUnavailable: true })],
      satellitePaused: {},
      expected: 'The host snapshot is unavailable. Earlier private fields are withheld.',
    },
    {
      label: 'snapshot sessionPaused',
      satellites: [makeSatellite({ snapshot: makeSnapshot({ sessionPaused: true }) })],
      satellitePaused: {},
      expected: 'Host sharing is paused. Earlier private fields are withheld.',
    },
    {
      label: 'store satellitePaused',
      satellites: [makeSatellite()],
      satellitePaused: { 'sat-1': true },
      expected: 'Host sharing is paused. Earlier private fields are withheld.',
    },
    {
      label: 'missing connectionGeneration',
      satellites: [makeSatellite({ connectionGeneration: undefined })],
      satellitePaused: {},
      expected: 'This local connection cannot attest its current generation. Dispatcher details are unavailable.',
    },
    {
      label: 'non-integer connectionGeneration',
      satellites: [makeSatellite({ connectionGeneration: 1.5 })],
      satellitePaused: {},
      expected: 'This local connection cannot attest its current generation. Dispatcher details are unavailable.',
    },
    {
      label: 'negative connectionGeneration',
      satellites: [makeSatellite({ connectionGeneration: -1 })],
      satellitePaused: {},
      expected: 'This host does not share this Dispatcher role read, or an existing role is unavailable.',
    },
  ])('withholds details and skips RPC when blocked ($label)', async ({ satellites, satellitePaused, expected }) => {
    useAnnexClientStore.setState({ satellites, satellitePaused });
    render(<RemoteDispatcherRoleDetails machineId="host-fp-1" dispatcherName="Disp" publishedLink="Published link" />);

    await flushDebounce();

    expect(dispatcherDetailsSpy).not.toHaveBeenCalled();
    expect(screen.getByTestId('remote-dispatcher-role-status')).toHaveTextContent(expected);
    expect(screen.getByRole('button', { name: 'Refresh Dispatcher details' })).toBeDisabled();
    expect(screen.getByTestId('details-card-connections')).toHaveTextContent('Published link');
    expect(screen.queryByTestId('other-machine-peer-alpha')).not.toBeInTheDocument();
  });

  it.each([
    ['forbidden', 'This host does not allow this desktop to read Dispatcher details.'],
    ['offline', 'The selected host is not connected. Current Dispatcher details are withheld.'],
    ['unavailable', 'This host does not share this Dispatcher role read, or an existing role is unavailable.'],
    ['rate_limited', 'The host is busy. Try reading Dispatcher details again shortly.'],
    ['error', 'Couldn’t read current Dispatcher details from the host.'],
  ] as const)('displays status-specific message for %s responses', async (status, expected) => {
    dispatcherDetailsSpy.mockResolvedValue({ status });
    render(<RemoteDispatcherRoleDetails machineId="host-fp-1" dispatcherName="Disp" />);
    await flushDebounce();
    expect(screen.getByTestId('remote-dispatcher-role-status')).toHaveTextContent(expected);
    expect(screen.getByRole('button', { name: 'Refresh Dispatcher details' })).toBeEnabled();
  });

  it('converts thrown RPC errors and invalid role payloads into generic error status', async () => {
    dispatcherDetailsSpy.mockRejectedValueOnce(new Error('network reset'));
    render(<RemoteDispatcherRoleDetails machineId="host-fp-1" dispatcherName="Disp" />);
    await flushDebounce();
    expect(screen.getByTestId('remote-dispatcher-role-status')).toHaveTextContent(
      'Couldn’t read current Dispatcher details from the host.',
    );

    // Invalid payload fails isSelectedDispatcherDetails validation.
    dispatcherDetailsSpy.mockResolvedValueOnce({ status: 'ok', value: { version: 1, role: 'wrong' } });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Dispatcher details' }));
    await flushDebounce();
    expect(screen.getByTestId('remote-dispatcher-role-status')).toHaveTextContent(
      'Couldn’t read current Dispatcher details from the host.',
    );
  });

  it('shows confirmed snapshot fields on unavailable role read, and respects omitted and absent fields', async () => {
    dispatcherDetailsSpy.mockResolvedValue({ status: 'unavailable' });
    useAnnexClientStore.setState({
      satellites: [makeSatellite({ snapshot: makeSnapshot({ dispatcher: { enabled: false, agent: null } }) })],
    });

    render(<RemoteDispatcherRoleDetails machineId="host-fp-1" dispatcherName="Disp" />);
    await flushDebounce();

    expect(screen.getByTestId('details-card-settings-summary')).toHaveTextContent('Turned off · host snapshot');
    expect(screen.getByTestId('details-card-settings')).toHaveTextContent(
      'The snapshot does not say whether a Dispatcher was previously created.',
    );
    expect(screen.getByTestId('other-machine-peer-alpha')).toBeInTheDocument();

    // Truncated snapshot with omitted fields hides those fields explicitly.
    act(() => {
      useAnnexClientStore.setState({
        satellites: [makeSatellite({
          snapshot: makeSnapshot({
            snapshotTruncated: { version: 1, reason: 'frame_limit', omitted: ['dispatcher'] },
          }),
        })],
      });
    });
    await flushDebounce();
    expect(screen.getByTestId('details-card-settings')).toHaveTextContent(
      'Dispatcher settings were omitted from this host snapshot.',
    );
    expect(screen.getByTestId('other-machine-peer-alpha')).toBeInTheDocument();

    // Truncated snapshot with undefined omitted list omits both sections.
    act(() => {
      useAnnexClientStore.setState({
        satellites: [makeSatellite({
          snapshot: makeSnapshot({
            snapshotTruncated: { version: 1, reason: 'frame_limit' },
          }),
        })],
      });
    });
    await flushDebounce();
    expect(screen.getByTestId('details-card-other-machines')).toHaveTextContent(
      'Other computers were omitted from this host snapshot.',
    );
    expect(screen.queryByTestId('other-machine-peer-alpha')).not.toBeInTheDocument();
  });

  it('enables Connections and Actions pagination controls when host advertises page support', async () => {
    dispatcherDetailsSpy.mockResolvedValue({
      status: 'ok',
      value: makeRoleDetails({
        detailsExtra: {
          connectionPages: 1,
          connectionPageSources: ['outgoing', 'incoming'],
          inventoryPages: 1,
          inventorySources: [REMOTE_ACTION_PAGE_SOURCE],
        },
      }),
    });

    render(<RemoteDispatcherRoleDetails machineId="host-fp-1" dispatcherName="Build Dispatcher" />);
    await flushDebounce();

    const connections = within(screen.getByTestId('details-card-connections'));
    expect(connections.getByRole('button', { name: 'Overview' })).toBeInTheDocument();
    expect(connections.getByRole('button', { name: 'Incoming connections' })).toBeInTheDocument();
    expect(connections.queryByText(/Source pages need a host update/)).not.toBeInTheDocument();

    const actions = within(screen.getByTestId('details-card-actions'));
    expect(actions.getByRole('button', { name: 'Browse recorded Actions' })).toBeInTheDocument();
    expect(actions.queryByText(/Relationship pages need a host update/)).not.toBeInTheDocument();
  });

  it('re-fetches on manual Refresh and matching dispatcher:changed events, and unsubscribes on unmount', async () => {
    let satelliteListener!: (event: { satelliteId: string; type: string; payload: unknown }) => void;
    const unsubscribe = vi.fn();
    vi.spyOn(window.clubhouse.annexClient, 'onSatelliteEvent').mockImplementation((cb) => {
      satelliteListener = cb;
      return unsubscribe;
    });

    const view = render(<RemoteDispatcherRoleDetails machineId="host-fp-1" dispatcherName="Disp" />);
    await flushDebounce();
    expect(dispatcherDetailsSpy).toHaveBeenCalledTimes(1);

    // Unrelated satellite or event type does not trigger a re-fetch.
    act(() => {
      satelliteListener({ satelliteId: 'other-sat', type: 'dispatcher:changed', payload: {} });
      satelliteListener({ satelliteId: 'sat-1', type: 'agent:updated', payload: {} });
    });
    await flushDebounce();
    expect(dispatcherDetailsSpy).toHaveBeenCalledTimes(1);

    // Matching dispatcher:changed triggers a re-fetch.
    act(() => {
      satelliteListener({ satelliteId: 'sat-1', type: 'dispatcher:changed', payload: {} });
    });
    await flushDebounce();
    expect(dispatcherDetailsSpy).toHaveBeenCalledTimes(2);

    // Clicking Refresh triggers another fetch.
    fireEvent.click(screen.getByRole('button', { name: 'Refresh Dispatcher details' }));
    await flushDebounce();
    expect(dispatcherDetailsSpy).toHaveBeenCalledTimes(3);

    view.unmount();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('cancels the pending debounce timer when unmounted before 150ms', async () => {
    const view = render(<RemoteDispatcherRoleDetails machineId="host-fp-1" dispatcherName="Disp" />);
    view.unmount();
    await flushDebounce();
    expect(dispatcherDetailsSpy).not.toHaveBeenCalled();
  });
});
