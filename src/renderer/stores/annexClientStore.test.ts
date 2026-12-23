import { useNotificationStore } from './notificationStore';
import { useToastStore } from './toastStore';
/**
 * Tests for the Annex V2 Client Zustand store — discovered services, pairing,
 * satellites, and IPC listener wiring.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

// ---------- IPC mock ----------
const mockAnnexClient = {
  getSatellites: vi.fn(async () => []),
  getDiscovered: vi.fn(async () => []),
  pairWith: vi.fn(async () => ({ success: true })),
  pairWithLink: vi.fn(async () => ({ success: true })),
  pairWithEndpoint: vi.fn(async () => ({ success: true })),
  probeService: vi.fn(async () => ({ success: true })),
  connect: vi.fn(),
  disconnect: vi.fn(),
  retry: vi.fn(),
  scan: vi.fn(),
  ptyInput: vi.fn(),
  clipboardImage: vi.fn(),
  ptyResize: vi.fn(),
  ptyGetBuffer: vi.fn(async () => ''),
  ptySpawnShell: vi.fn(async () => {}),
  agentSpawn: vi.fn(),
  agentKill: vi.fn(),
  agentWake: vi.fn(),
  agentCreateDurable: vi.fn(async () => ({})),
  agentDeleteDurable: vi.fn(async () => ({})),
  agentWorktreeStatus: vi.fn(async () => ({})),
  agentReorder: vi.fn(),
  fileTree: vi.fn(async () => []),
  fileRead: vi.fn(async () => ''),
  gitOperation: vi.fn(async () => ({})),
  sessionList: vi.fn(async () => ({})),
  sessionTranscript: vi.fn(async () => ({})),
  sessionSummary: vi.fn(async () => ({})),
  canvasMutation: vi.fn(async () => {}),
  forgetSatellite: vi.fn(),
  forgetAllSatellites: vi.fn(),
  onSatellitesChanged: vi.fn((_cb: (satellites: SatelliteConnection[]) => void): (() => void) => vi.fn()),
  onDiscoveredChanged: vi.fn((_cb: (services: DiscoveredService[]) => void): (() => void) => vi.fn()),
  onSatelliteEvent: vi.fn((_cb: (event: { satelliteId: string; type: string; payload: unknown }) => void): (() => void) => vi.fn()),
};

Object.defineProperty(globalThis, 'window', {
  value: {
    clubhouse: {
      annex: {},
      annexClient: mockAnnexClient,
    },
  },
  writable: true,
});

import {
  useAnnexClientStore,
  initAnnexClientListener,
  onRemoteBoardChanged,
  onRemoteImportsChanged,
  PAIRING_UNAVAILABLE_ERROR,
  REMOTE_SIZE_REFUSED_MESSAGE,
  _resetSizeRefusalsForTests,
  type DiscoveredService,
  type SatelliteConnection,
} from './annexClientStore';
import { namespacedAgentId, useRemoteProjectStore } from './remoteProjectStore';
import { usePendingPermissionStore } from './pendingPermissionStore';
import { ANNEX_PROTOCOL_VERSION, type SatelliteSnapshot } from '../../shared/types';

// ---------- helpers ----------
function getState() {
  return useAnnexClientStore.getState();
}

it('forwards manual pairing and surfaces IPC failures', async () => {
  expect(await getState().pairWithEndpoint('localhost:7443', '123456', 'ab'.repeat(32))).toEqual({ success: true });
  expect(mockAnnexClient.pairWithEndpoint).toHaveBeenCalledWith('localhost:7443', '123456', 'ab'.repeat(32));
  mockAnnexClient.pairWithEndpoint.mockRejectedValueOnce(new Error('IPC unavailable'));
  expect(await getState().pairWithEndpoint('localhost:7443', '123456', 'ab'.repeat(32))).toEqual({
    success: false, error: PAIRING_UNAVAILABLE_ERROR,
  });
});

const DISCOVERED_SERVICE: DiscoveredService = {
  fingerprint: 'XX:YY:ZZ:11',
  alias: 'Remote Mac',
  icon: 'laptop',
  color: 'blue',
  host: 'remote.local',
  mainPort: 9000,
  pairingPort: 9001,
  publicKey: 'remote-pub-key',
};

const SATELLITE: SatelliteConnection = {
  id: 'PP:QQ:RR:SS',
  alias: 'Paired Mac',
  icon: 'server',
  color: 'green',
  fingerprint: 'PP:QQ:RR:SS',
  state: 'connected',
  host: 'paired.local',
  mainPort: 8000,
  pairingPort: 8001,
  snapshot: null,
  lastError: null,
};

// ---------- tests ----------
describe('annexClientStore', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    usePendingPermissionStore.setState({ byRequestId: {} });
    useRemoteProjectStore.setState({ satelliteProjects: {}, remoteAgents: {} });
    useAnnexClientStore.setState({
      satellites: [],
      discoveredServices: [],
    });
  });

  describe('remote terminal approval catch-up', () => {
    const permission = {
      requestId: 'remote-permission', agentId: 'durable_remote', toolName: 'Bash',
      toolInput: { command: 'git status' }, toolInputTruncated: { originalBytes: 2000000 }, createdAt: 1000, timeoutMs: 110_000,
    };
    const remoteAgentId = `remote||${SATELLITE.id}||${permission.agentId}`;
    const remoteRequestId = `remote||${SATELLITE.id}||${permission.requestId}`;
    let receive: (event: { satelliteId: string; type: string; payload: unknown }) => void;
    let changed: (satellites: SatelliteConnection[]) => void;
    let off: () => void;

    beforeEach(() => {
      mockAnnexClient.onSatelliteEvent.mockImplementationOnce((listener) => {
        receive = listener;
        return vi.fn();
      });
      mockAnnexClient.onSatellitesChanged.mockImplementationOnce((listener) => {
        changed = listener;
        return vi.fn();
      });
      mockAnnexClient.getSatellites.mockResolvedValueOnce([SATELLITE]);
      useAnnexClientStore.setState({ satellites: [SATELLITE] });
      off = initAnnexClientListener();
    });
    afterEach(() => off());

    const snapshot = (pendingPermissions: unknown[]) => receive({ satelliteId: SATELLITE.id, type: 'snapshot', payload: {
      projects: [], agents: {}, quickAgents: {}, pendingPermissions,
    } });

    it('notifies once for a live remote permission and never answers it', () => {
      const notify = vi.spyOn(useNotificationStore.getState(), 'checkAndNotify').mockImplementation(() => {});
      try {
        receive({ satelliteId: SATELLITE.id, type: 'permission:request', payload: permission });
        receive({ satelliteId: SATELLITE.id, type: 'permission:request', payload: permission });
        expect(notify).toHaveBeenCalledTimes(1);
        expect(notify).toHaveBeenCalledWith(expect.stringContaining('@'), 'permission_request', 'Bash', remoteAgentId, undefined);
        expect(usePendingPermissionStore.getState().byRequestId[remoteRequestId]).toBeDefined();
      } finally { notify.mockRestore(); }
    });

    it('does not repeat grant attention when a host notice is replayed after reconnect', () => {
      const notify = vi.spyOn(useNotificationStore.getState(), 'checkAndNotify').mockImplementation(() => {});
      const event = { satelliteId: SATELLITE.id, type: 'host:notice', payload: {
        channel: 'app:agent-attention', args: ['durable_remote', { requestId: 'grant-attention-replay-test', message: 'Open Needs you' }],
      } };
      try {
        receive(event);
        changed([{ ...SATELLITE, state: 'disconnected' }]);
        changed([SATELLITE]);
        receive(event);
        snapshot([]);
        expect(notify).toHaveBeenCalledTimes(1);
      } finally { notify.mockRestore(); }
    });

    it('presents remote attention with identity and failure reasons', () => {
      const notify = vi.spyOn(useNotificationStore.getState(), 'checkAndNotify').mockImplementation(() => {});
      try {
        receive({ satelliteId: SATELLITE.id, type: 'host:notice', payload: { channel: 'app:agent-attention', args: ['durable_remote', { message: 'Choose the next step' }] } });
        expect(notify).toHaveBeenCalledWith(expect.stringContaining('@'), 'attention', undefined, remoteAgentId, undefined, { message: 'Choose the next step' });
        receive({ satelliteId: SATELLITE.id, type: 'host:notice', payload: { channel: 'agent:agent-wake-failed', args: ['durable_remote', 'Missing binary'] } });
        expect(useToastStore.getState().toasts.some((t) => t.message.includes('Missing binary'))).toBe(true);
      } finally { notify.mockRestore(); }
    });

    it('presents the frozen Action notice wire payload from both old and new hosts', () => {
      receive({ satelliteId: SATELLITE.id, type: 'host:notice', payload: {
        channel: 'actions:notice', args: [{ actionId: 'a', name: 'A', message: 'Action could not run', exists: true }],
        nextAction: 'Open Actions to review the run.',
      } });
      expect(useToastStore.getState().toasts).toContainEqual(expect.objectContaining({
        type: 'error', message: expect.stringContaining('Action could not run. Open the agent or Actions to review.'),
      }));
    });

    it.each([-3_600_000, 3_600_000])('rebases a host duration despite %s ms clock skew, for snapshots and events', (skew) => {
      const now = Date.now();
      const host = { ...permission, createdAt: now + skew, timeoutMs: 110_000, remainingMs: 42_000 };
      const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      try {
        snapshot([host]);
        expect(usePendingPermissionStore.getState().byRequestId[remoteRequestId].createdAt + 110_000 - now).toBe(42_000);
        receive({ satelliteId: SATELLITE.id, type: 'permission:request', payload: host });
        expect(usePendingPermissionStore.getState().byRequestId[remoteRequestId].createdAt + 110_000 - now).toBe(42_000);
      } finally { clock.mockRestore(); }
    });

    it('hydrates pending terminal permissions from a reconnect snapshot', () => {
      snapshot([permission]);
      expect(usePendingPermissionStore.getState().byRequestId[remoteRequestId])
        .toMatchObject({ ...permission, requestId: remoteRequestId, agentId: remoteAgentId });
    });

    it('shows a live terminal permission under its originating machine, not a local agent', () => {
      const { createdAt, timeoutMs, ...live } = permission;
      receive({ satelliteId: SATELLITE.id, type: 'permission:request', payload: {
        ...live, timeout: timeoutMs, deadline: createdAt + timeoutMs,
      } });
      expect(usePendingPermissionStore.getState().byRequestId[remoteRequestId])
        .toMatchObject({ ...permission, requestId: remoteRequestId, agentId: remoteAgentId });
    });

    it('clears only that host on snapshot settlement, even with identical request ids on another host and locally', () => {
      const store = usePendingPermissionStore.getState();
      store.addPending(permission);
      useAnnexClientStore.setState({ satellites: [SATELLITE, { ...SATELLITE, id: 'other', fingerprint: 'other' }] });
      receive({ satelliteId: 'other', type: 'permission:request', payload: permission });
      snapshot([permission]);
      snapshot([]);
      expect(Object.keys(usePendingPermissionStore.getState().byRequestId).sort())
        .toEqual([permission.requestId, `remote||other||${permission.requestId}`]);
    });

    it('clears a live answer only on its originating host', () => {
      snapshot([permission]);
      receive({ satelliteId: 'other', type: 'permission:response', payload: { requestId: permission.requestId } });
      expect(usePendingPermissionStore.getState().byRequestId[remoteRequestId]).toBeDefined();
      receive({ satelliteId: SATELLITE.id, type: 'permission:response', payload: { requestId: permission.requestId } });
      expect(usePendingPermissionStore.getState().byRequestId[remoteRequestId]).toBeUndefined();
    });

    it('keeps prompts cleared through cached reconnect lists, then restores from the authoritative snapshot', () => {
      snapshot([permission]);
      changed([{ ...SATELLITE, state: 'disconnected' }]);
      expect(usePendingPermissionStore.getState().byRequestId[remoteRequestId]).toBeUndefined();
      changed([{ ...SATELLITE, snapshot: { pendingPermissions: [permission] } as never }]);
      // A cached-list difference does not establish that this request is current.
      expect(usePendingPermissionStore.getState().byRequestId[remoteRequestId]).toBeUndefined();
      snapshot([permission]);
      expect(usePendingPermissionStore.getState().byRequestId[remoteRequestId]).toBeDefined();
    });

    it('does not resurrect prompts from late frames after disconnect or revocation', () => {
      changed([]);
      receive({ satelliteId: SATELLITE.id, type: 'permission:request', payload: permission });
      snapshot([permission]);
      expect(usePendingPermissionStore.getState().byRequestId).toEqual({});
    });
  });

  describe('initialization', () => {
    it('has empty satellites and discoveredServices by default', () => {
      expect(getState().satellites).toEqual([]);
      expect(getState().discoveredServices).toEqual([]);
    });
  });

  describe('loadSatellites', () => {
    it('loads satellites from IPC', async () => {
      mockAnnexClient.getSatellites.mockResolvedValueOnce([SATELLITE]);
      await getState().loadSatellites();
      expect(getState().satellites).toEqual([SATELLITE]);
    });

    it('keeps empty on error', async () => {
      mockAnnexClient.getSatellites.mockRejectedValueOnce(new Error('ipc failed'));
      await getState().loadSatellites();
      expect(getState().satellites).toEqual([]);
    });
  });

  describe('loadDiscovered', () => {
    it('loads discovered services from IPC', async () => {
      mockAnnexClient.getDiscovered.mockResolvedValueOnce([DISCOVERED_SERVICE]);
      await getState().loadDiscovered();
      expect(getState().discoveredServices).toEqual([DISCOVERED_SERVICE]);
    });

    it('keeps empty on error', async () => {
      mockAnnexClient.getDiscovered.mockRejectedValueOnce(new Error('ipc failed'));
      await getState().loadDiscovered();
      expect(getState().discoveredServices).toEqual([]);
    });
  });

  describe('pairWith', () => {
    it('delegates to IPC and returns result', async () => {
      mockAnnexClient.pairWith.mockResolvedValueOnce({ success: true });
      const result = await getState().pairWith('XX:YY:ZZ:11', '123456');
      expect(mockAnnexClient.pairWith).toHaveBeenCalledWith('XX:YY:ZZ:11', '123456');
      expect(result).toEqual({ success: true });
    });

    it('returns error on IPC failure', async () => {
      mockAnnexClient.pairWith.mockRejectedValueOnce(new Error('boom'));
      const result = await getState().pairWith('XX:YY:ZZ:11', '123456');
      expect(result).toEqual({ success: false, error: PAIRING_UNAVAILABLE_ERROR });
    });
  });

  describe('probeService', () => {
    it('delegates to IPC and returns the certificate fingerprint', async () => {
      mockAnnexClient.probeService.mockResolvedValueOnce({ success: true, certFingerprint: 'ab'.repeat(32) } as never);
      const result = await getState().probeService('XX:YY:ZZ:11');
      expect(mockAnnexClient.probeService).toHaveBeenCalledWith('XX:YY:ZZ:11');
      expect(result).toEqual({ success: true, certFingerprint: 'ab'.repeat(32) });
    });

    it('returns a plain error on IPC failure', async () => {
      mockAnnexClient.probeService.mockRejectedValueOnce(new Error('boom'));
      const result = await getState().probeService('XX:YY:ZZ:11');
      expect(result).toEqual({ success: false, error: PAIRING_UNAVAILABLE_ERROR });
    });
  });

  describe('pairWithLink', () => {
    it('delegates to IPC and returns the result', async () => {
      mockAnnexClient.pairWithLink.mockResolvedValueOnce({ success: true, alias: 'Studio Mac' } as never);
      const result = await getState().pairWithLink('clubhousego://pair?v=1');
      expect(mockAnnexClient.pairWithLink).toHaveBeenCalledWith('clubhousego://pair?v=1', undefined);
      expect(result).toEqual({ success: true, alias: 'Studio Mac' });
    });

    it('returns a plain error on IPC failure', async () => {
      mockAnnexClient.pairWithLink.mockRejectedValueOnce(new Error('boom'));
      const result = await getState().pairWithLink('clubhousego://pair?v=1');
      expect(result).toEqual({ success: false, error: PAIRING_UNAVAILABLE_ERROR });
    });
  });

  describe('scan', () => {
    it('delegates to IPC', async () => {
      await getState().scan();
      expect(mockAnnexClient.scan).toHaveBeenCalled();
    });
  });

  describe('initAnnexClientListener', () => {
    it('registers satellite, discovered, and event listeners', () => {
      initAnnexClientListener();

      expect(mockAnnexClient.onSatellitesChanged).toHaveBeenCalledTimes(1);
      expect(mockAnnexClient.onDiscoveredChanged).toHaveBeenCalledTimes(1);
      expect(mockAnnexClient.onSatelliteEvent).toHaveBeenCalledTimes(1);
    });

    it('updates satellites state when satellites change', () => {
      let callback: ((sats: SatelliteConnection[]) => void) | undefined;
      mockAnnexClient.onSatellitesChanged.mockImplementationOnce((cb: any) => {
        callback = cb;
        return vi.fn();
      });

      initAnnexClientListener();
      callback!([SATELLITE]);

      expect(getState().satellites).toEqual([SATELLITE]);
    });

    it('updates discoveredServices state when discovered changes', () => {
      let callback: ((services: DiscoveredService[]) => void) | undefined;
      mockAnnexClient.onDiscoveredChanged.mockImplementationOnce((cb: any) => {
        callback = cb;
        return vi.fn();
      });

      initAnnexClientListener();
      callback!([DISCOVERED_SERVICE]);

      expect(getState().discoveredServices).toEqual([DISCOVERED_SERVICE]);
    });

    it('passes on that a satellite says its repository imports changed (#5470)', () => {
      let callback: ((event: { satelliteId: string; type: string; payload: unknown }) => void) | undefined;
      mockAnnexClient.onSatelliteEvent.mockImplementationOnce((cb) => { callback = cb; return vi.fn(); });
      const heard = vi.fn();
      const off = onRemoteImportsChanged(heard);
      const cleanup = initAnnexClientListener();
      callback!({ satelliteId: SATELLITE.id, type: 'project-imports:changed', payload: {} });
      expect(heard.mock.calls).toEqual([[SATELLITE.id]]);
      off();
      callback!({ satelliteId: SATELLITE.id, type: 'project-imports:changed', payload: {} });
      expect(heard).toHaveBeenCalledTimes(1);
      cleanup();
    });

    it('passes on which boards a satellite says changed, and ignores a malformed event (#5470)', () => {
      let callback: ((event: { satelliteId: string; type: string; payload: unknown }) => void) | undefined;
      mockAnnexClient.onSatelliteEvent.mockImplementationOnce((cb) => { callback = cb; return vi.fn(); });
      const heard = vi.fn();
      const off = onRemoteBoardChanged(heard);
      const cleanup = initAnnexClientListener();
      callback!({ satelliteId: SATELLITE.id, type: 'bulletin:changed', payload: { projectIds: ['gp1'] } });
      callback!({ satelliteId: SATELLITE.id, type: 'bulletin:changed', payload: { projectIds: null } });
      callback!({ satelliteId: SATELLITE.id, type: 'bulletin:changed', payload: {} });
      expect(heard.mock.calls).toEqual([[SATELLITE.id, ['gp1']], [SATELLITE.id, null]]);
      off();
      callback!({ satelliteId: SATELLITE.id, type: 'bulletin:changed', payload: { projectIds: null } });
      expect(heard).toHaveBeenCalledTimes(2);
      cleanup();
    });

    it('returns a cleanup function that unsubscribes all listeners', () => {
      const unsubSatellites = vi.fn();
      const unsubDiscovered = vi.fn();
      const unsubEvents = vi.fn();
      mockAnnexClient.onSatellitesChanged.mockReturnValueOnce(unsubSatellites);
      mockAnnexClient.onDiscoveredChanged.mockReturnValueOnce(unsubDiscovered);
      mockAnnexClient.onSatelliteEvent.mockReturnValueOnce(unsubEvents);

      const cleanup = initAnnexClientListener();
      cleanup();

      expect(unsubSatellites).toHaveBeenCalled();
      expect(unsubDiscovered).toHaveBeenCalled();
      expect(unsubEvents).toHaveBeenCalled();
    });

    it('forwards pty:data events to satellitePtyDataBus', async () => {
      const { satellitePtyDataBus } = await import('./annexClientStore');
      let eventCallback: ((event: any) => void) | undefined;
      mockAnnexClient.onSatelliteEvent.mockImplementationOnce((cb: any) => {
        eventCallback = cb;
        return vi.fn();
      });

      initAnnexClientListener();

      const received: any[] = [];
      const unsub = satellitePtyDataBus.on((satId, agentId, data, seq) => {
        received.push({ satId, agentId, data, seq });
      });

      vi.useFakeTimers();
      eventCallback!({ satelliteId: 'sat-1', type: 'pty:data', payload: { agentId: 'agent-1', data: 'hello world', seq: 11 } });

      // PTY data is batched with a 100ms window
      vi.advanceTimersByTime(100);

      expect(received).toHaveLength(1);
      // The seq rides along so terminals can trim against a buffer snapshot (#2324).
      expect(received[0]).toEqual({ satId: 'sat-1', agentId: 'agent-1', data: 'hello world', seq: 11 });
      unsub();
      vi.useRealTimers();
    });

    it('forwards agent:woken events to updateRemoteAgentRunState', async () => {
      const { useRemoteProjectStore } = await import('./remoteProjectStore');
      const spy = vi.spyOn(useRemoteProjectStore.getState(), 'updateRemoteAgentRunState');
      const connectedSat: SatelliteConnection = { ...SATELLITE, id: 'sat-1', fingerprint: 'sat-1', state: 'connected' };
      mockAnnexClient.getSatellites.mockResolvedValueOnce([connectedSat]);
      useAnnexClientStore.setState({ satellites: [connectedSat] });

      let eventCallback: ((event: any) => void) | undefined;
      mockAnnexClient.onSatelliteEvent.mockImplementationOnce((cb: any) => {
        eventCallback = cb;
        return vi.fn();
      });

      const cleanup = initAnnexClientListener();
      try {
        eventCallback!({ satelliteId: 'sat-1', type: 'agent:woken', payload: { agentId: 'agent-1' } });

        expect(spy).toHaveBeenCalledWith('sat-1', 'agent-1', 'running');
      } finally {
        cleanup();
        spy.mockRestore();
      }
    });

    it('forwards pty:exit events to updateRemoteAgentRunState as sleeping', async () => {
      const { useRemoteProjectStore } = await import('./remoteProjectStore');
      const spy = vi.spyOn(useRemoteProjectStore.getState(), 'updateRemoteAgentRunState');
      const connectedSat: SatelliteConnection = { ...SATELLITE, id: 'sat-1', fingerprint: 'sat-1', state: 'connected' };
      mockAnnexClient.getSatellites.mockResolvedValueOnce([connectedSat]);
      useAnnexClientStore.setState({ satellites: [connectedSat] });

      let eventCallback: ((event: any) => void) | undefined;
      mockAnnexClient.onSatelliteEvent.mockImplementationOnce((cb: any) => {
        eventCallback = cb;
        return vi.fn();
      });

      const cleanup = initAnnexClientListener();
      try {
        eventCallback!({ satelliteId: 'sat-1', type: 'pty:exit', payload: { agentId: 'agent-1', exitCode: 0 } });

        expect(spy).toHaveBeenCalledWith('sat-1', 'agent-1', 'sleeping');
      } finally {
        cleanup();
        spy.mockRestore();
      }
    });

    it('forwards hook:event detailedStatus to updateRemoteAgentStatus', async () => {
      const { useRemoteProjectStore } = await import('./remoteProjectStore');
      const spy = vi.spyOn(useRemoteProjectStore.getState(), 'updateRemoteAgentStatus');
      const connectedSat: SatelliteConnection = { ...SATELLITE, id: 'sat-1', fingerprint: 'sat-1', state: 'connected' };
      mockAnnexClient.getSatellites.mockResolvedValueOnce([connectedSat]);
      useAnnexClientStore.setState({ satellites: [connectedSat] });

      let eventCallback: ((event: any) => void) | undefined;
      mockAnnexClient.onSatelliteEvent.mockImplementationOnce((cb: any) => {
        eventCallback = cb;
        return vi.fn();
      });

      const cleanup = initAnnexClientListener();
      const detailedStatus = { state: 'working', message: 'Running Bash', timestamp: 1000 };
      vi.useFakeTimers();
      try {
        eventCallback!({ satelliteId: 'sat-1', type: 'hook:event', payload: { agentId: 'agent-1', event: {}, detailedStatus } });

        // Hook events are throttled to 50ms
        vi.advanceTimersByTime(50);

        expect(spy).toHaveBeenCalledWith('sat-1', 'agent-1', detailedStatus);
      } finally {
        cleanup();
        spy.mockRestore();
        vi.useRealTimers();
      }
    });

    it('still updates status from a hook:event whose tool input was cut down', async () => {
      const { useRemoteProjectStore } = await import('./remoteProjectStore');
      const spy = vi.spyOn(useRemoteProjectStore.getState(), 'updateRemoteAgentStatus');
      const connectedSat: SatelliteConnection = { ...SATELLITE, id: 'sat-1', fingerprint: 'sat-1', state: 'connected' };
      mockAnnexClient.getSatellites.mockResolvedValueOnce([connectedSat]);
      useAnnexClientStore.setState({ satellites: [connectedSat] });

      let eventCallback: ((event: any) => void) | undefined;
      mockAnnexClient.onSatelliteEvent.mockImplementationOnce((cb: any) => {
        eventCallback = cb;
        return vi.fn();
      });

      const cleanup = initAnnexClientListener();
      const detailedStatus = { state: 'working', message: 'Running Bash', timestamp: 1000 };
      vi.useFakeTimers();
      try {
        eventCallback!({ satelliteId: 'sat-1', type: 'hook:event', payload: { agentId: 'agent-1', event: { kind: 'pre_tool', toolName: 'Write', toolInput: { file_path: '/x' }, toolInputTruncated: { originalBytes: 2097152 } }, detailedStatus } });

        // Hook events are throttled to 50ms
        vi.advanceTimersByTime(50);

        expect(spy).toHaveBeenCalledWith('sat-1', 'agent-1', detailedStatus);
      } finally {
        cleanup();
        spy.mockRestore();
        vi.useRealTimers();
      }
    });

    it('ignores hook:event without detailedStatus', async () => {
      const { useRemoteProjectStore } = await import('./remoteProjectStore');
      const spy = vi.spyOn(useRemoteProjectStore.getState(), 'updateRemoteAgentStatus');

      let eventCallback: ((event: any) => void) | undefined;
      mockAnnexClient.onSatelliteEvent.mockImplementationOnce((cb: any) => {
        eventCallback = cb;
        return vi.fn();
      });

      const cleanup = initAnnexClientListener();
      try {
        eventCallback!({ satelliteId: 'sat-1', type: 'hook:event', payload: { agentId: 'agent-1', event: {} } });

        expect(spy).not.toHaveBeenCalled();
      } finally {
        cleanup();
        spy.mockRestore();
      }
    });

    it('forwards agent:status detailedStatus to updateRemoteAgentStatus (#2211)', async () => {
      const { useRemoteProjectStore } = await import('./remoteProjectStore');
      const spy = vi.spyOn(useRemoteProjectStore.getState(), 'updateRemoteAgentStatus');
      const connectedSat: SatelliteConnection = { ...SATELLITE, id: 'sat-1', fingerprint: 'sat-1', state: 'connected' };
      mockAnnexClient.getSatellites.mockResolvedValueOnce([connectedSat]);
      useAnnexClientStore.setState({ satellites: [connectedSat] });

      let eventCallback: ((event: any) => void) | undefined;
      mockAnnexClient.onSatelliteEvent.mockImplementationOnce((cb: any) => {
        eventCallback = cb;
        return vi.fn();
      });

      const cleanup = initAnnexClientListener();
      const detailedStatus = { state: 'working', message: 'Working', timestamp: 1000 };
      vi.useFakeTimers();
      try {
        eventCallback!({ satelliteId: 'sat-1', type: 'agent:status', payload: { id: 'agent-1', agentId: 'agent-1', kind: 'durable', status: 'running', detailedStatus } });
        vi.advanceTimersByTime(50);

        expect(spy).toHaveBeenCalledWith('sat-1', 'agent-1', detailedStatus);
      } finally {
        cleanup();
        spy.mockRestore();
        vi.useRealTimers();
      }
    });

    it('applies agent:status run state, so a remote durable chat agent that slept shows asleep (#3352)', async () => {
      const { useRemoteProjectStore } = await import('./remoteProjectStore');
      const spy = vi.spyOn(useRemoteProjectStore.getState(), 'updateRemoteAgentRunState');
      const connectedSat: SatelliteConnection = { ...SATELLITE, id: 'sat-1', fingerprint: 'sat-1', state: 'connected' };
      mockAnnexClient.getSatellites.mockResolvedValueOnce([connectedSat]);
      useAnnexClientStore.setState({ satellites: [connectedSat] });
      let eventCallback: ((event: any) => void) | undefined;
      mockAnnexClient.onSatelliteEvent.mockImplementationOnce((cb: any) => {
        eventCallback = cb;
        return vi.fn();
      });
      const cleanup = initAnnexClientListener();
      try {
        eventCallback!({ satelliteId: 'sat-1', type: 'agent:status', payload: { id: 'chat-1', agentId: 'chat-1', kind: 'durable', status: 'sleeping', detailedStatus: null } });
        eventCallback!({ satelliteId: 'sat-1', type: 'agent:status', payload: { id: 'chat-1', agentId: 'chat-1', kind: 'durable', status: 'running', detailedStatus: { state: 'idle', message: 'Idle', timestamp: 1 } } });
        expect(spy).toHaveBeenNthCalledWith(1, 'sat-1', 'chat-1', 'sleeping');
        expect(spy).toHaveBeenNthCalledWith(2, 'sat-1', 'chat-1', 'running');
      } finally {
        cleanup();
        spy.mockRestore();
      }
    });

    it('ignores agent:status without detailedStatus (a quick agent run state)', async () => {
      const { useRemoteProjectStore } = await import('./remoteProjectStore');
      const spy = vi.spyOn(useRemoteProjectStore.getState(), 'updateRemoteAgentStatus');

      let eventCallback: ((event: any) => void) | undefined;
      mockAnnexClient.onSatelliteEvent.mockImplementationOnce((cb: any) => {
        eventCallback = cb;
        return vi.fn();
      });

      const cleanup = initAnnexClientListener();
      vi.useFakeTimers();
      try {
        eventCallback!({ satelliteId: 'sat-1', type: 'agent:status', payload: { id: 'quick-1', kind: 'quick', status: 'running', projectId: 'p1' } });
        vi.advanceTimersByTime(50);

        expect(spy).not.toHaveBeenCalled();
      } finally {
        cleanup();
        spy.mockRestore();
        vi.useRealTimers();
      }
    });

    it('forwards structured:event detailedStatus to updateRemoteAgentStatus', async () => {
      const { useRemoteProjectStore } = await import('./remoteProjectStore');
      const spy = vi.spyOn(useRemoteProjectStore.getState(), 'updateRemoteAgentStatus');
      const connectedSat: SatelliteConnection = { ...SATELLITE, id: 'sat-1', fingerprint: 'sat-1', state: 'connected' };
      mockAnnexClient.getSatellites.mockResolvedValueOnce([connectedSat]);
      useAnnexClientStore.setState({ satellites: [connectedSat] });

      let eventCallback: ((event: any) => void) | undefined;
      mockAnnexClient.onSatelliteEvent.mockImplementationOnce((cb: any) => {
        eventCallback = cb;
        return vi.fn();
      });

      const cleanup = initAnnexClientListener();
      const detailedStatus = { state: 'working', message: 'Editing file', toolName: 'Edit', timestamp: 2000 };
      vi.useFakeTimers();
      try {
        eventCallback!({ satelliteId: 'sat-1', type: 'structured:event', payload: { agentId: 'agent-1', event: {}, detailedStatus } });

        // Structured events are throttled to 50ms
        vi.advanceTimersByTime(50);

        expect(spy).toHaveBeenCalledWith('sat-1', 'agent-1', detailedStatus);
      } finally {
        cleanup();
        spy.mockRestore();
        vi.useRealTimers();
      }
    });

    it('rejects throttled host status when a satellite is removed/unpaired before flush (#5261)', () => {
      useRemoteProjectStore.setState({ remoteAgentDetailedStatus: {} });
      const spy = vi.spyOn(useRemoteProjectStore.getState(), 'updateRemoteAgentStatus');
      const connectedSat: SatelliteConnection = { ...SATELLITE, id: 'sat-removed', fingerprint: 'sat-removed', state: 'connected' };
      mockAnnexClient.getSatellites.mockResolvedValueOnce([connectedSat]);
      useAnnexClientStore.setState({ satellites: [connectedSat] });

      let eventCallback: ((event: any) => void) | undefined;
      let satellitesCallback: ((sats: SatelliteConnection[]) => void) | undefined;
      mockAnnexClient.onSatelliteEvent.mockImplementationOnce((cb: any) => { eventCallback = cb; return vi.fn(); });
      mockAnnexClient.onSatellitesChanged.mockImplementationOnce((cb: any) => { satellitesCallback = cb; return vi.fn(); });

      vi.useFakeTimers();
      const cleanup = initAnnexClientListener();
      try {
        eventCallback!({
          satelliteId: 'sat-removed',
          type: 'hook:event',
          payload: { agentId: 'agent-1', event: {}, detailedStatus: { state: 'working', message: 'Working', timestamp: 1000 } },
        });
        eventCallback!({
          satelliteId: 'sat-removed',
          type: 'hook:event',
          payload: { agentId: 'agent-2', event: {}, detailedStatus: { state: 'needs_permission', message: 'Approve Bash', toolName: 'Bash', timestamp: 1001 } },
        });
        // Remove/unpair before the 50ms throttle flushes.
        satellitesCallback!([]);
        vi.advanceTimersByTime(50);

        expect(spy).not.toHaveBeenCalled();
        expect(useRemoteProjectStore.getState().remoteAgentDetailedStatus).toEqual({});
      } finally {
        cleanup();
        spy.mockRestore();
        vi.useRealTimers();
      }
    });

    it('rejects fresh status and permission hook events arriving after a satellite was removed/unpaired (#5261)', () => {
      useRemoteProjectStore.setState({ remoteAgentDetailedStatus: {} });
      const statusSpy = vi.spyOn(useRemoteProjectStore.getState(), 'updateRemoteAgentStatus');
      const notifySpy = vi.spyOn(useNotificationStore.getState(), 'checkAndNotify').mockImplementation(() => {});
      const connectedSat: SatelliteConnection = { ...SATELLITE, id: 'sat-gone', fingerprint: 'sat-gone', state: 'connected' };
      mockAnnexClient.getSatellites.mockResolvedValueOnce([connectedSat]);
      useAnnexClientStore.setState({ satellites: [connectedSat] });

      let eventCallback: ((event: any) => void) | undefined;
      let satellitesCallback: ((sats: SatelliteConnection[]) => void) | undefined;
      mockAnnexClient.onSatelliteEvent.mockImplementationOnce((cb: any) => { eventCallback = cb; return vi.fn(); });
      mockAnnexClient.onSatellitesChanged.mockImplementationOnce((cb: any) => { satellitesCallback = cb; return vi.fn(); });

      vi.useFakeTimers();
      const cleanup = initAnnexClientListener();
      try {
        satellitesCallback!([]);
        eventCallback!({
          satelliteId: 'sat-gone',
          type: 'hook:event',
          payload: { agentId: 'agent-1', event: { kind: 'permission_request', toolName: 'Bash' }, detailedStatus: { state: 'needs_permission', message: 'Approve Bash', toolName: 'Bash', timestamp: 2000 } },
        });
        eventCallback!({
          satelliteId: 'sat-gone',
          type: 'agent:status',
          payload: { id: 'agent-2', agentId: 'agent-2', status: 'running', detailedStatus: { state: 'working', message: 'Working', timestamp: 2001 } },
        });
        eventCallback!({
          satelliteId: 'sat-gone',
          type: 'structured:event',
          payload: { agentId: 'agent-3', event: { kind: 'permission_request', toolName: 'Edit' }, detailedStatus: { state: 'needs_permission', message: 'Approve Edit', toolName: 'Edit', timestamp: 2002 } },
        });
        vi.advanceTimersByTime(50);

        expect(statusSpy).not.toHaveBeenCalled();
        expect(notifySpy).not.toHaveBeenCalled();
        expect(useRemoteProjectStore.getState().remoteAgentDetailedStatus).toEqual({});
      } finally {
        cleanup();
        statusSpy.mockRestore();
        notifySpy.mockRestore();
        vi.useRealTimers();
      }
    });

    it('rejects late spawned/status/woken/exit/completed mutations after host removal or disconnect and rejects absent-agent permission statuses (#5261)', () => {
      for (const transition of ['removed', 'disconnected'] as const) {
        useRemoteProjectStore.setState({ satelliteProjects: {}, remoteAgents: {}, remoteAgentDetailedStatus: {} });
        const runSpy = vi.spyOn(useRemoteProjectStore.getState(), 'updateRemoteAgentRunState');
        const upsertSpy = vi.spyOn(useRemoteProjectStore.getState(), 'upsertRemoteAgent');
        const statusSpy = vi.spyOn(useRemoteProjectStore.getState(), 'updateRemoteAgentStatus');
        const connectedSat: SatelliteConnection = { ...SATELLITE, id: 'sat-late', fingerprint: 'sat-late', state: 'connected' };
        mockAnnexClient.getSatellites.mockResolvedValueOnce([connectedSat]);
        useAnnexClientStore.setState({ satellites: [connectedSat] });

        let eventCallback: ((event: any) => void) | undefined;
        let satellitesCallback: ((sats: SatelliteConnection[]) => void) | undefined;
        mockAnnexClient.onSatelliteEvent.mockImplementationOnce((cb: any) => { eventCallback = cb; return vi.fn(); });
        mockAnnexClient.onSatellitesChanged.mockImplementationOnce((cb: any) => { satellitesCallback = cb; return vi.fn(); });

        vi.useFakeTimers();
        const cleanup = initAnnexClientListener();
        try {
          // Even while connected, an absent agent must never receive a needs_permission status.
          eventCallback!({
            satelliteId: 'sat-late',
            type: 'hook:event',
            payload: { agentId: 'absent-agent', event: {}, detailedStatus: { state: 'needs_permission', message: 'Ghost', toolName: 'Bash', timestamp: 1000 } },
          });
          vi.advanceTimersByTime(50);
          expect(statusSpy).not.toHaveBeenCalled();

          // Transition host to removed or disconnected.
          satellitesCallback!(transition === 'removed' ? [] : [{ ...connectedSat, state: 'disconnected' }]);

          eventCallback!({ satelliteId: 'sat-late', type: 'agent:spawned', payload: { id: 'ghost-spawn', projectId: 'p1', name: 'Ghost', kind: 'quick', status: 'running' } });
          eventCallback!({ satelliteId: 'sat-late', type: 'agent:woken', payload: { agentId: 'agent-1' } });
          eventCallback!({ satelliteId: 'sat-late', type: 'agent:status', payload: { agentId: 'agent-1', status: 'running', detailedStatus: { state: 'working', message: 'Late', timestamp: 1001 } } });
          eventCallback!({ satelliteId: 'sat-late', type: 'pty:exit', payload: { agentId: 'agent-1', exitCode: 0 } });
          eventCallback!({ satelliteId: 'sat-late', type: 'agent:completed', payload: { agentId: 'agent-1', exitCode: 0 } });
          vi.advanceTimersByTime(50);

          expect(upsertSpy).not.toHaveBeenCalled();
          expect(runSpy).not.toHaveBeenCalled();
          expect(statusSpy).not.toHaveBeenCalled();
          expect(useRemoteProjectStore.getState().remoteAgents).toEqual({});
          expect(useRemoteProjectStore.getState().remoteAgentDetailedStatus).toEqual({});
        } finally {
          cleanup();
          runSpy.mockRestore();
          upsertSpy.mockRestore();
          statusSpy.mockRestore();
          vi.useRealTimers();
        }
      }
    });

    it('replays startup permissions/statuses against absent, sleeping, and running snapshots, preserves legitimate startup ordering, and clears status-only waits on settlement (#5261)', async () => {
      const makeSnap = (agents: Array<{ id: string; status: 'running' | 'sleeping' }>, withStatusOnlyWait = false): SatelliteSnapshot => ({
        protocolVersion: ANNEX_PROTOCOL_VERSION,
        agentRunStateVersion: 1,
        projects: [{ id: 'p1', name: 'Synthetic', path: '/synthetic' }],
        agents: {
          p1: agents.map((a) => ({ id: a.id, projectId: 'p1', name: a.id, kind: 'durable', color: '', status: a.status })),
        },
        quickAgents: {},
        theme: {},
        orchestrators: {},
        pendingPermissions: [],
        lastSeq: 1,
        ...(withStatusOnlyWait && {
          agentsMeta: {
            'agent-status-only': {
              executionMode: 'chat',
              detailedStatus: { state: 'needs_permission', message: 'Status only wait', toolName: 'Bash', timestamp: 10 },
            },
          },
        }),
      });
      const permPayload = (requestId: string, agentId: string) => ({
        requestId, agentId, toolName: 'Bash', message: `Approve ${requestId}`, createdAt: 1000, timeoutMs: 60_000,
      });

      // 1. Replay against running, sleeping, and absent agents: only running target accepts permission & needs_permission status.
      useRemoteProjectStore.setState({ satelliteProjects: {}, remoteAgents: {}, remoteAgentDetailedStatus: {} });
      usePendingPermissionStore.setState({ byRequestId: {} });
      useAnnexClientStore.setState({ satellites: [] });
      let resolve1!: (sats: SatelliteConnection[]) => void;
      mockAnnexClient.getSatellites.mockReturnValueOnce(new Promise<SatelliteConnection[]>((r) => { resolve1 = r; }));
      let cb1: ((event: any) => void) | undefined;
      mockAnnexClient.onSatelliteEvent.mockImplementationOnce((cb: any) => { cb1 = cb; return vi.fn(); });
      vi.useFakeTimers();
      const cleanup1 = initAnnexClientListener();
      try {
        for (const target of ['agent-running', 'agent-sleeping', 'agent-absent']) {
          cb1!({ satelliteId: 'sat-replay', type: 'permission:request', payload: permPayload(`req-${target}`, target) });
          cb1!({ satelliteId: 'sat-replay', type: 'hook:event', payload: { agentId: target, event: {}, detailedStatus: { state: 'needs_permission', message: `Wait ${target}`, toolName: 'Bash', timestamp: 3000 } } });
        }
        vi.advanceTimersByTime(50);
        expect(usePendingPermissionStore.getState().byRequestId).toEqual({});
        expect(useRemoteProjectStore.getState().remoteAgentDetailedStatus).toEqual({});

        resolve1([{
          ...SATELLITE, id: 'sat-replay', fingerprint: 'sat-replay', state: 'connected',
          snapshot: makeSnap([{ id: 'agent-running', status: 'running' }, { id: 'agent-sleeping', status: 'sleeping' }]),
        }]);
        await Promise.resolve();
        await Promise.resolve();

        expect(Object.keys(usePendingPermissionStore.getState().byRequestId)).toEqual([namespacedAgentId('sat-replay', 'req-agent-running')]);
        expect(useRemoteProjectStore.getState().remoteAgentDetailedStatus[namespacedAgentId('sat-replay', 'agent-running')])
          .toMatchObject({ state: 'needs_permission', message: 'Wait agent-running' });
        expect(useRemoteProjectStore.getState().remoteAgentDetailedStatus[namespacedAgentId('sat-replay', 'agent-sleeping')]).toBeUndefined();
        expect(useRemoteProjectStore.getState().remoteAgentDetailedStatus[namespacedAgentId('sat-replay', 'agent-absent')]).toBeUndefined();
      } finally {
        cleanup1();
        vi.useRealTimers();
      }

      // 2. Legitimate startup ordering: agent:woken -> permission:request + needs_permission against a sleeping snapshot succeeds,
      // and permission:response (even without agentId for the last status-only wait) clears status-only needs_permission.
      useRemoteProjectStore.setState({ satelliteProjects: {}, remoteAgents: {}, remoteAgentDetailedStatus: {} });
      usePendingPermissionStore.setState({ byRequestId: {} });
      useAnnexClientStore.setState({ satellites: [] });
      let resolve2!: (sats: SatelliteConnection[]) => void;
      mockAnnexClient.getSatellites.mockReturnValueOnce(new Promise<SatelliteConnection[]>((r) => { resolve2 = r; }));
      let cb2: ((event: any) => void) | undefined;
      mockAnnexClient.onSatelliteEvent.mockImplementationOnce((cb: any) => { cb2 = cb; return vi.fn(); });
      vi.useFakeTimers();
      const cleanup2 = initAnnexClientListener();
      try {
        cb2!({ satelliteId: 'sat-order', type: 'agent:woken', payload: { agentId: 'agent-woke' } });
        cb2!({ satelliteId: 'sat-order', type: 'permission:request', payload: permPayload('req-woke', 'agent-woke') });
        cb2!({ satelliteId: 'sat-order', type: 'hook:event', payload: { agentId: 'agent-woke', event: {}, detailedStatus: { state: 'needs_permission', message: 'Woken wait', toolName: 'Bash', timestamp: 3100 } } });
        cb2!({ satelliteId: 'sat-order', type: 'permission:response', payload: { requestId: 'req-status-only', agentId: 'agent-status-only' } });

        resolve2([{
          ...SATELLITE, id: 'sat-order', fingerprint: 'sat-order', state: 'connected',
          snapshot: makeSnap([{ id: 'agent-woke', status: 'sleeping' }, { id: 'agent-status-only', status: 'running' }], true),
        }]);
        await Promise.resolve();
        await Promise.resolve();

        expect(useRemoteProjectStore.getState().remoteAgents[namespacedAgentId('sat-order', 'agent-woke')].status).toBe('running');
        expect(usePendingPermissionStore.getState().byRequestId[namespacedAgentId('sat-order', 'req-woke')]).toBeDefined();
        expect(useRemoteProjectStore.getState().remoteAgentDetailedStatus[namespacedAgentId('sat-order', 'agent-woke')])
          .toMatchObject({ state: 'needs_permission', message: 'Woken wait' });
        expect(useRemoteProjectStore.getState().remoteAgentDetailedStatus[namespacedAgentId('sat-order', 'agent-status-only')]).toBeUndefined();

        // Settle req-woke -> clears both byRequestId and detailedStatus.
        cb2!({ satelliteId: 'sat-order', type: 'permission:response', payload: { requestId: 'req-woke' } });
        expect(usePendingPermissionStore.getState().byRequestId).toEqual({});
        expect(useRemoteProjectStore.getState().remoteAgentDetailedStatus[namespacedAgentId('sat-order', 'agent-woke')]).toBeUndefined();

        // Duplicate settlement for A (unmatched requestId without agentId) must NOT guess-clear B's status-only wait.
        useRemoteProjectStore.getState().updateRemoteAgentStatus('sat-order', 'agent-status-only', { state: 'needs_permission', message: 'B waiting', toolName: 'Bash', timestamp: 3200 });
        cb2!({ satelliteId: 'sat-order', type: 'permission:response', payload: { requestId: 'req-woke' } });
        expect(useRemoteProjectStore.getState().remoteAgentDetailedStatus[namespacedAgentId('sat-order', 'agent-status-only')])
          .toMatchObject({ state: 'needs_permission', message: 'B waiting' });

        // Authoritative snapshot from the connected host reconciles ambiguous legacy status-only state.
        useRemoteProjectStore.getState().updateRemoteAgentStatus('sat-order', 'agent-woke', { state: 'needs_permission', message: 'Ambiguous legacy A', toolName: 'Bash', timestamp: 3250 });
        cb2!({
          satelliteId: 'sat-order',
          type: 'snapshot',
          payload: makeSnap([{ id: 'agent-woke', status: 'running' }, { id: 'agent-status-only', status: 'running' }], true),
        });
        expect(useRemoteProjectStore.getState().remoteAgentDetailedStatus[namespacedAgentId('sat-order', 'agent-woke')]).toBeUndefined();
        expect(useRemoteProjectStore.getState().remoteAgentDetailedStatus[namespacedAgentId('sat-order', 'agent-status-only')])
          .toMatchObject({ state: 'needs_permission', message: 'Status only wait' });
      } finally {
        cleanup2();
        vi.useRealTimers();
      }

      // 3. Startup agent:status sleeping/error matches live semantics: clears pending permissions and stale detailedStatus.
      for (const stoppedStatus of ['sleeping', 'error'] as const) {
        useRemoteProjectStore.setState({ satelliteProjects: {}, remoteAgents: {}, remoteAgentDetailedStatus: {} });
        usePendingPermissionStore.setState({ byRequestId: {} });
        useAnnexClientStore.setState({ satellites: [] });
        let resolveStop!: (sats: SatelliteConnection[]) => void;
        mockAnnexClient.getSatellites.mockReturnValueOnce(new Promise<SatelliteConnection[]>((r) => { resolveStop = r; }));
        let cbStop: ((event: any) => void) | undefined;
        mockAnnexClient.onSatelliteEvent.mockImplementationOnce((cb: any) => { cbStop = cb; return vi.fn(); });
        vi.useFakeTimers();
        const cleanupStop = initAnnexClientListener();
        try {
          cbStop!({ satelliteId: 'sat-stop', type: 'permission:request', payload: permPayload('req-stop', 'agent-stop') });
          cbStop!({ satelliteId: 'sat-stop', type: 'hook:event', payload: { agentId: 'agent-stop', event: {}, detailedStatus: { state: 'needs_permission', message: 'Pending', toolName: 'Bash', timestamp: 3300 } } });
          cbStop!({ satelliteId: 'sat-stop', type: 'agent:status', payload: { agentId: 'agent-stop', status: stoppedStatus, detailedStatus: { state: 'working', message: 'Stale detail', timestamp: 3301 } } });

          resolveStop([{
            ...SATELLITE, id: 'sat-stop', fingerprint: 'sat-stop', state: 'connected',
            snapshot: {
              ...makeSnap([{ id: 'agent-stop', status: 'running' }]),
              pendingPermissions: [permPayload('req-snap', 'agent-stop')],
              agentsMeta: { 'agent-stop': { executionMode: 'chat', detailedStatus: { state: 'needs_permission', message: 'Snap wait', toolName: 'Bash', timestamp: 5 } } },
            },
          }]);
          await Promise.resolve();
          await Promise.resolve();

          expect(useRemoteProjectStore.getState().remoteAgents[namespacedAgentId('sat-stop', 'agent-stop')].status).toBe(stoppedStatus);
          expect(usePendingPermissionStore.getState().byRequestId).toEqual({});
          expect(useRemoteProjectStore.getState().remoteAgentDetailedStatus[namespacedAgentId('sat-stop', 'agent-stop')]).toBeUndefined();
        } finally {
          cleanupStop();
          vi.useRealTimers();
        }
      }
    });

    it('holds startup status before initial getSatellites resolves and replays permission status only onto live connected running hosts (#5261)', async () => {
      useRemoteProjectStore.setState({ satelliteProjects: {}, remoteAgents: {}, remoteAgentDetailedStatus: {} });
      const makeSnap = (): SatelliteSnapshot => ({
        protocolVersion: ANNEX_PROTOCOL_VERSION,
        agentRunStateVersion: 1,
        projects: [{ id: 'p1', name: 'Synthetic', path: '/synthetic' }],
        agents: {
          p1: [
            { id: 'agent-running', projectId: 'p1', name: 'Running', kind: 'durable', color: '', status: 'running' },
            { id: 'agent-sleeping', projectId: 'p1', name: 'Sleeping', kind: 'durable', color: '', status: 'sleeping' },
          ],
        },
        quickAgents: {},
        theme: {},
        orchestrators: {},
        pendingPermissions: [],
        lastSeq: 1,
      });

      // 1. Connected host returned by initial getSatellites replays running status & drops needs_permission for sleeping agent.
      let resolveConnected!: (sats: SatelliteConnection[]) => void;
      mockAnnexClient.getSatellites.mockReturnValueOnce(new Promise<SatelliteConnection[]>((r) => { resolveConnected = r; }));
      let eventCb1: ((event: any) => void) | undefined;
      mockAnnexClient.onSatelliteEvent.mockImplementationOnce((cb: any) => { eventCb1 = cb; return vi.fn(); });

      vi.useFakeTimers();
      const cleanup1 = initAnnexClientListener();
      try {
        eventCb1!({
          satelliteId: 'sat-startup',
          type: 'hook:event',
          payload: { agentId: 'agent-running', event: {}, detailedStatus: { state: 'needs_permission', message: 'Approve Bash', toolName: 'Bash', timestamp: 3000 } },
        });
        eventCb1!({
          satelliteId: 'sat-startup',
          type: 'hook:event',
          payload: { agentId: 'agent-sleeping', event: {}, detailedStatus: { state: 'needs_permission', message: 'Stale Bash', toolName: 'Bash', timestamp: 3001 } },
        });
        // Before getSatellites resolves, throttled flush must not apply unattested status.
        vi.advanceTimersByTime(50);
        expect(useRemoteProjectStore.getState().remoteAgentDetailedStatus).toEqual({});

        resolveConnected([{ ...SATELLITE, id: 'sat-startup', fingerprint: 'sat-startup', state: 'connected', snapshot: makeSnap() }]);
        await Promise.resolve();
        await Promise.resolve();

        expect(useRemoteProjectStore.getState().remoteAgentDetailedStatus[namespacedAgentId('sat-startup', 'agent-running')])
          .toMatchObject({ state: 'needs_permission', message: 'Approve Bash', toolName: 'Bash' });
        expect(useRemoteProjectStore.getState().remoteAgentDetailedStatus[namespacedAgentId('sat-startup', 'agent-sleeping')])
          .toBeUndefined();
      } finally {
        cleanup1();
        vi.useRealTimers();
      }

      // 2. Startup resolving to a disconnected or removed/unpaired host drops buffered status and permission status.
      for (const outcome of [[{ ...SATELLITE, id: 'sat-unpaired', fingerprint: 'sat-unpaired', state: 'disconnected' as const, snapshot: makeSnap() }], []] as SatelliteConnection[][]) {
        useRemoteProjectStore.setState({ satelliteProjects: {}, remoteAgents: {}, remoteAgentDetailedStatus: {} });
        useAnnexClientStore.setState({ satellites: [] });
        let resolveDropped!: (sats: SatelliteConnection[]) => void;
        mockAnnexClient.getSatellites.mockReturnValueOnce(new Promise<SatelliteConnection[]>((r) => { resolveDropped = r; }));
        let eventCb2: ((event: any) => void) | undefined;
        mockAnnexClient.onSatelliteEvent.mockImplementationOnce((cb: any) => { eventCb2 = cb; return vi.fn(); });

        vi.useFakeTimers();
        const cleanup2 = initAnnexClientListener();
        try {
          eventCb2!({
            satelliteId: 'sat-unpaired',
            type: 'hook:event',
            payload: { agentId: 'agent-running', event: {}, detailedStatus: { state: 'needs_permission', message: 'Ghost Bash', toolName: 'Bash', timestamp: 4000 } },
          });
          vi.advanceTimersByTime(50);
          expect(useRemoteProjectStore.getState().remoteAgentDetailedStatus).toEqual({});

          resolveDropped(outcome);
          await Promise.resolve();
          await Promise.resolve();

          expect(useRemoteProjectStore.getState().remoteAgentDetailedStatus).toEqual({});
          expect(usePendingPermissionStore.getState().byRequestId).toEqual({});
        } finally {
          cleanup2();
          vi.useRealTimers();
        }
      }
    });
  });

  // -------------------------------------------------------------------------
  // session:paused / session:resumed events
  // -------------------------------------------------------------------------

  describe('session pause/resume events', () => {
    it('drops only new-card admission on pause, never reattests on resume or synthetic snapshot events', () => {
      const cached = { projects: [], agents: {}, quickAgents: {}, theme: null, orchestrators: [], pendingPermissions: [], lastSeq: 1 };
      useAnnexClientStore.setState({ satellites: [{ ...SATELLITE, snapshot: cached, snapshotReceipt: 'main-receipt' }] });
      let eventCallback!: (event: { satelliteId: string; type: string; payload: unknown }) => void;
      mockAnnexClient.onSatelliteEvent.mockImplementationOnce((cb: typeof eventCallback) => { eventCallback = cb; return vi.fn(); });
      const cleanup = initAnnexClientListener();
      eventCallback({ satelliteId: SATELLITE.id, type: 'session:paused', payload: {} });
      expect(getState().satellites[0].snapshot).toBe(cached);
      expect(getState().satellites[0].snapshotReceipt).toBeUndefined();
      eventCallback({ satelliteId: SATELLITE.id, type: 'session:resumed', payload: {} });
      // Snapshot events now store their payload; the renderer still never mints or restores a receipt.
      eventCallback({ satelliteId: SATELLITE.id, type: 'snapshot', payload: JSON.parse(JSON.stringify(cached)) });
      expect(getState().satellites[0].snapshot).toEqual(cached);
      expect(getState().satellites[0].snapshotReceipt).toBeUndefined();
      cleanup();
    });

    it('sets satellitePaused to true on session:paused', () => {
      let eventCallback: ((event: any) => void) | undefined;
      mockAnnexClient.onSatelliteEvent.mockImplementationOnce((cb: any) => {
        eventCallback = cb;
        return vi.fn();
      });

      initAnnexClientListener();
      eventCallback!({ satelliteId: 'sat-1', type: 'session:paused', payload: { paused: true } });

      expect(getState().satellitePaused['sat-1']).toBe(true);
    });

    it('sets satellitePaused to false on session:resumed', () => {
      useAnnexClientStore.setState({ satellitePaused: { 'sat-1': true } });

      let eventCallback: ((event: any) => void) | undefined;
      mockAnnexClient.onSatelliteEvent.mockImplementationOnce((cb: any) => {
        eventCallback = cb;
        return vi.fn();
      });

      initAnnexClientListener();
      eventCallback!({ satelliteId: 'sat-1', type: 'session:resumed', payload: { paused: false } });

      expect(getState().satellitePaused['sat-1']).toBe(false);
    });

    it('clears stale paused state when snapshot arrives with sessionPaused=false', () => {
      // Simulate stale paused state from a previous connection
      useAnnexClientStore.setState({
        satellitePaused: { 'sat-1': true },
        satellites: [{ ...SATELLITE, id: 'sat-1' }],
      });

      let eventCallback: ((event: any) => void) | undefined;
      mockAnnexClient.onSatelliteEvent.mockImplementationOnce((cb: any) => {
        eventCallback = cb;
        return vi.fn();
      });

      initAnnexClientListener();
      eventCallback!({
        satelliteId: 'sat-1',
        type: 'snapshot',
        payload: { projects: [], agents: {}, quickAgents: {}, theme: {}, orchestrators: {}, pendingPermissions: [], lastSeq: 0, sessionPaused: false },
      });

      expect(getState().satellitePaused['sat-1']).toBe(false);
    });

    it('preserves paused state when snapshot arrives with sessionPaused=true', () => {
      useAnnexClientStore.setState({
        satellitePaused: {},
        satellites: [{ ...SATELLITE, id: 'sat-1' }],
      });

      let eventCallback: ((event: any) => void) | undefined;
      mockAnnexClient.onSatelliteEvent.mockImplementationOnce((cb: any) => {
        eventCallback = cb;
        return vi.fn();
      });

      initAnnexClientListener();
      eventCallback!({
        satelliteId: 'sat-1',
        type: 'snapshot',
        payload: { projects: [], agents: {}, quickAgents: {}, theme: {}, orchestrators: {}, pendingPermissions: [], lastSeq: 0, sessionPaused: true },
      });

      expect(getState().satellitePaused['sat-1']).toBe(true);
    });

    it('clears satellitePaused when satellite transitions to disconnected', () => {
      // Simulate a satellite that was paused but then disconnected
      useAnnexClientStore.setState({ satellitePaused: { 'PP:QQ:RR:SS': true } });

      let satellitesCallback: ((sats: SatelliteConnection[]) => void) | undefined;
      mockAnnexClient.onSatellitesChanged.mockImplementationOnce((cb: any) => {
        satellitesCallback = cb;
        return vi.fn();
      });

      initAnnexClientListener();

      // Satellite disconnects (e.g. mobile app killed, heartbeat timeout)
      satellitesCallback!([{ ...SATELLITE, state: 'disconnected' }]);

      expect(getState().satellitePaused['PP:QQ:RR:SS']).toBeUndefined();
    });

    it('preserves satellitePaused for connected satellites on update', () => {
      useAnnexClientStore.setState({ satellitePaused: { 'PP:QQ:RR:SS': true } });

      let satellitesCallback: ((sats: SatelliteConnection[]) => void) | undefined;
      mockAnnexClient.onSatellitesChanged.mockImplementationOnce((cb: any) => {
        satellitesCallback = cb;
        return vi.fn();
      });

      initAnnexClientListener();

      // Satellite is still connected
      satellitesCallback!([{ ...SATELLITE, state: 'connected' }]);

      expect(getState().satellitePaused['PP:QQ:RR:SS']).toBe(true);
    });

    it('defaults to unpaused when snapshot has no sessionPaused field', () => {
      useAnnexClientStore.setState({
        satellitePaused: { 'sat-1': true },
        satellites: [{ ...SATELLITE, id: 'sat-1' }],
      });

      let eventCallback: ((event: any) => void) | undefined;
      mockAnnexClient.onSatelliteEvent.mockImplementationOnce((cb: any) => {
        eventCallback = cb;
        return vi.fn();
      });

      initAnnexClientListener();
      eventCallback!({
        satelliteId: 'sat-1',
        type: 'snapshot',
        payload: { projects: [], agents: {}, quickAgents: {}, theme: {}, orchestrators: {}, pendingPermissions: [], lastSeq: 0 },
      });

      expect(getState().satellitePaused['sat-1']).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // sendAgentWake
  // -------------------------------------------------------------------------

  it.each([
    ['agentSpawn', 'sendAgentSpawn', ['sat', { projectId: 'p', prompt: 'Task' }]],
    ['agentKill', 'sendAgentKill', ['sat', 'a']],
    ['agentReorder', 'sendAgentReorder', ['sat', 'p', ['a']]],
  ] as const)('shows failures and accepts success for %s', async (ipc, action, args) => {
    const invoke = getState()[action] as (...values: unknown[]) => Promise<void>;
    await expect(invoke(...args)).resolves.toBeUndefined();
    mockAnnexClient[ipc].mockRejectedValueOnce(new Error('Host refused'));
    const failure = invoke(...args);
    if (action === 'sendAgentReorder') await failure;
    else await expect(failure).rejects.toThrow('Host refused');
    expect(useToastStore.getState().toasts.some(t => t.message.includes('Host refused'))).toBe(true);
  });

  it.each(['canvas:mutation:error', 'error'])('shows a host failure event once, also while the computers are still loading: %s', (type) => {
    const toast = vi.spyOn(useToastStore.getState(), 'addToast');
    let callback: ((event: any) => void) | undefined;
    mockAnnexClient.onSatelliteEvent.mockImplementationOnce((cb: any) => { callback = cb; return vi.fn(); });
    const cleanup = initAnnexClientListener();
    callback!({ satelliteId: 'sat-1', type, payload: { message: 'Host refused mutation' } });
    expect(toast.mock.calls).toEqual([['Remote action failed: Host refused mutation', 'error']]);
    cleanup();
    toast.mockRestore();
  });

  describe('a remote computer refusing a terminal size (#4409)', () => {
    let receive: (event: { satelliteId: string; type: string; payload: unknown }) => void;
    let changed: (satellites: SatelliteConnection[]) => void;
    let off: () => void;
    let toast: ReturnType<typeof vi.spyOn>;
    const sat = SATELLITE.id;
    const refused = (extra: Record<string, unknown> = {}) => ({ message: 'invalid_size', op: 'pty:resize', ...extra });
    const notices = () => toast.mock.calls.filter(([message]) => message === REMOTE_SIZE_REFUSED_MESSAGE).length;
    const failures = () => toast.mock.calls.filter(([message]) => String(message).startsWith('Remote action failed')).map(([message]) => message);

    beforeEach(() => {
      _resetSizeRefusalsForTests();
      mockAnnexClient.onSatelliteEvent.mockImplementationOnce((listener) => { receive = listener; return vi.fn(); });
      mockAnnexClient.onSatellitesChanged.mockImplementationOnce((listener) => { changed = listener; return vi.fn(); });
      mockAnnexClient.getSatellites.mockResolvedValueOnce([SATELLITE]);
      useAnnexClientStore.setState({ satellites: [SATELLITE] });
      toast = vi.spyOn(useToastStore.getState(), 'addToast');
      off = initAnnexClientListener();
    });
    afterEach(() => { off(); toast.mockRestore(); _resetSizeRefusalsForTests(); });

    it('shows the neutral notice once per terminal, and asks for nothing again', () => {
      receive({ satelliteId: sat, type: 'error', payload: refused({ agentId: 'a1' }) });
      receive({ satelliteId: sat, type: 'error', payload: refused({ agentId: 'a1' }) });
      expect(notices()).toBe(1);
      expect(toast).toHaveBeenCalledWith(REMOTE_SIZE_REFUSED_MESSAGE, 'error');
      receive({ satelliteId: sat, type: 'error', payload: refused({ agentId: 'a2' }) });
      expect(notices()).toBe(2);
      expect(failures()).toEqual([]);
      // No retry, and no other size is tried.
      expect(mockAnnexClient.ptyResize).not.toHaveBeenCalled();
      // The notice says only that it was refused.
      expect(REMOTE_SIZE_REFUSED_MESSAGE).toBe('The remote computer refused this terminal size.');
    });

    it('takes the refusal from either error route and from a code field', () => {
      receive({ satelliteId: sat, type: 'canvas:mutation:error', payload: refused({ agentId: 'a1' }) });
      receive({ satelliteId: sat, type: 'error', payload: { code: 'invalid_size', message: 'Size refused', op: 'pty:resize', agentId: 'a2' } });
      expect(notices()).toBe(2);
      expect(failures()).toEqual([]);
    });

    it('keeps one notice per host for a refusal naming no terminal, apart from named ones', () => {
      receive({ satelliteId: sat, type: 'error', payload: refused() });
      receive({ satelliteId: sat, type: 'error', payload: refused({ agentId: '' }) });
      receive({ satelliteId: sat, type: 'error', payload: refused({ agentId: 'x'.repeat(257) }) });
      receive({ satelliteId: sat, type: 'error', payload: refused({ agentId: 7 }) });
      expect(notices()).toBe(1);
      // A named terminal still gets its own, and a refusal naming none can't hide it.
      receive({ satelliteId: sat, type: 'error', payload: refused({ agentId: 'undefined' }) });
      receive({ satelliteId: sat, type: 'error', payload: refused({ agentId: 'a1' }) });
      expect(notices()).toBe(3);
      receive({ satelliteId: 'other-host', type: 'error', payload: refused() });
      expect(notices()).toBe(4);
    });

    it('leaves every other failure as it was', () => {
      receive({ satelliteId: sat, type: 'error', payload: { message: 'invalid_size' } });
      receive({ satelliteId: sat, type: 'error', payload: { message: 'session_not_found', op: 'pty:resize', agentId: 'a1' } });
      receive({ satelliteId: sat, type: 'error', payload: { message: 'invalid_size', op: 'pty:input', agentId: 'a1' } });
      receive({ satelliteId: sat, type: 'canvas:mutation:error', payload: { message: 'Host refused mutation' } });
      receive({ satelliteId: sat, type: 'error', payload: { code: 'busy', message: 'invalid_size', op: 'pty:resize', agentId: 'a1' } });
      expect(notices()).toBe(0);
      expect(failures()).toEqual([
        'Remote action failed: invalid_size', 'Remote action failed: session_not_found', 'Remote action failed: invalid_size',
        'Remote action failed: Host refused mutation', 'Remote action failed: invalid_size',
      ]);
    });

    it('shows a notice again once the host disconnected', () => {
      receive({ satelliteId: sat, type: 'error', payload: refused({ agentId: 'a1' }) });
      receive({ satelliteId: sat, type: 'error', payload: refused() });
      changed([{ ...SATELLITE, state: 'disconnected' }]);
      changed([SATELLITE]);
      receive({ satelliteId: sat, type: 'error', payload: refused({ agentId: 'a1' }) });
      receive({ satelliteId: sat, type: 'error', payload: refused() });
      expect(notices()).toBe(4);
    });

    it('forgets a terminal that left the host\'s snapshot, and only that one', () => {
      receive({ satelliteId: sat, type: 'error', payload: refused({ agentId: 'gone' }) });
      receive({ satelliteId: sat, type: 'error', payload: refused({ agentId: 'kept' }) });
      receive({ satelliteId: sat, type: 'error', payload: refused() });
      receive({ satelliteId: sat, type: 'snapshot', payload: {
        protocolVersion: ANNEX_PROTOCOL_VERSION, agentRunStateVersion: 1,
        projects: [{ id: 'p1', name: 'Synthetic', path: '/synthetic' }],
        agents: { p1: [{ id: 'kept', projectId: 'p1', name: 'kept', kind: 'durable', color: '', status: 'running' }] },
        quickAgents: {}, theme: {}, orchestrators: {}, pendingPermissions: [], lastSeq: 1,
      } });
      expect(notices()).toBe(3);
      receive({ satelliteId: sat, type: 'error', payload: refused({ agentId: 'gone' }) });
      receive({ satelliteId: sat, type: 'error', payload: refused({ agentId: 'kept' }) });
      receive({ satelliteId: sat, type: 'error', payload: refused() });
      expect(notices()).toBe(4);
    });

    const shells = ['canvas-widget-terminal:w1', 'plugin:terminal:shell-1'];
    const refuseShells = () => { for (const id of shells) receive({ satelliteId: sat, type: 'error', payload: refused({ agentId: id }) }); };

    it('keeps a shell\'s notice across snapshots, which never list shells', () => {
      refuseShells();
      receive({ satelliteId: sat, type: 'snapshot', payload: {
        protocolVersion: ANNEX_PROTOCOL_VERSION, agentRunStateVersion: 1,
        projects: [{ id: 'p1', name: 'Synthetic', path: '/synthetic' }],
        agents: { p1: [] }, quickAgents: {}, theme: {}, orchestrators: {}, pendingPermissions: [], lastSeq: 1,
      } });
      refuseShells();
      expect(notices()).toBe(2);
      changed([{ ...SATELLITE, state: 'disconnected' }]);
      changed([SATELLITE]);
      refuseShells();
      expect(notices()).toBe(4);
    });

    it.each([
      ['pty:exit', 'agentId'],
      ['pty:close:ack', 'sessionId'],
    ])('shows a shell\'s notice again after its %s, and only that shell\'s', (type, field) => {
      refuseShells();
      receive({ satelliteId: 'other-host', type, payload: { [field]: shells[1] } });
      receive({ satelliteId: sat, type, payload: { [field]: shells[0] } });
      refuseShells();
      expect(notices()).toBe(3);
    });

    it('keeps an agent\'s notice when its process exits', () => {
      receive({ satelliteId: sat, type: 'error', payload: refused({ agentId: 'a1' }) });
      receive({ satelliteId: sat, type: 'pty:exit', payload: { agentId: 'a1', exitCode: 0 } });
      receive({ satelliteId: sat, type: 'error', payload: refused({ agentId: 'a1' }) });
      expect(notices()).toBe(1);
    });

    it('holds at most 256 shown refusals, oldest first', () => {
      for (let i = 0; i < 300; i++) receive({ satelliteId: sat, type: 'error', payload: refused({ agentId: `a${i}` }) });
      expect(notices()).toBe(300);
      // The newest are still held; the oldest can show again.
      receive({ satelliteId: sat, type: 'error', payload: refused({ agentId: 'a299' }) });
      expect(notices()).toBe(300);
      receive({ satelliteId: sat, type: 'error', payload: refused({ agentId: 'a0' }) });
      expect(notices()).toBe(301);
      expect(_resetSizeRefusalsForTests()).toBe(256);
    });
  });

  describe('sendAgentWake', () => {
    it('delegates to IPC agentWake with no options', async () => {
      await getState().sendAgentWake('sat-1', 'agent-1');
      expect(mockAnnexClient.agentWake).toHaveBeenCalledWith('sat-1', 'agent-1', undefined);
    });

    it('delegates to IPC agentWake with resume option', async () => {
      await getState().sendAgentWake('sat-1', 'agent-1', { resume: true });
      expect(mockAnnexClient.agentWake).toHaveBeenCalledWith('sat-1', 'agent-1', { resume: true });
    });

    it('delegates to IPC agentWake with mission option', async () => {
      await getState().sendAgentWake('sat-1', 'agent-1', { mission: 'do something' });
      expect(mockAnnexClient.agentWake).toHaveBeenCalledWith('sat-1', 'agent-1', { mission: 'do something' });
    });

    it('shows and propagates IPC errors', async () => {
      mockAnnexClient.agentWake.mockRejectedValueOnce(new Error('IPC failed'));
      await expect(getState().sendAgentWake('sat-1', 'agent-1')).rejects.toThrow('IPC failed');
      expect(useToastStore.getState().toasts.some(t => t.message.includes('IPC failed'))).toBe(true);
    });
  });

    // -------------------------------------------------------------------------
    // LB-SM-007: cleanup discards buffered PTY data — no stale emit on reconnect
    // -------------------------------------------------------------------------

    it('cleanup discards buffered pty:data — no emission after cleanup', async () => {
      const { satellitePtyDataBus } = await import('./annexClientStore');
      let eventCallback: ((event: any) => void) | undefined;
      mockAnnexClient.onSatelliteEvent.mockImplementationOnce((cb: any) => {
        eventCallback = cb;
        return vi.fn();
      });

      const cleanup = initAnnexClientListener();

      const received: any[] = [];
      const unsub = satellitePtyDataBus.on((satId, agentId, data) => {
        received.push({ satId, agentId, data });
      });

      vi.useFakeTimers();
      // Enqueue PTY data into the buffer (timer has NOT fired yet)
      eventCallback!({ satelliteId: 'sat-1', type: 'pty:data', payload: { agentId: 'agent-1', data: 'stale data' } });

      // Cleanup before the 100ms flush timer fires — buffer should be discarded
      cleanup();

      // Advance past the flush window — should not emit
      vi.advanceTimersByTime(200);

      expect(received).toHaveLength(0);
      unsub();
      vi.useRealTimers();
    });

    it('cleanup allows a fresh listener session to start clean', async () => {
      const { satellitePtyDataBus } = await import('./annexClientStore');
      let eventCb1: ((event: any) => void) | undefined;

      mockAnnexClient.onSatelliteEvent
        .mockImplementationOnce((cb: any) => { eventCb1 = cb; return vi.fn(); })
        .mockImplementationOnce((_cb: any) => vi.fn());

      // First session: enqueue data and clean up before flush
      vi.useFakeTimers();
      const cleanup1 = initAnnexClientListener();
      eventCb1!({ satelliteId: 'sat-1', type: 'pty:data', payload: { agentId: 'agent-1', data: 'session1' } });
      cleanup1();

      // Second session: start fresh
      const cleanup2 = initAnnexClientListener();
      const received: any[] = [];
      const unsub = satellitePtyDataBus.on((satId, agentId, data) => {
        received.push({ satId, agentId, data });
      });

      // Advance — only second session data (none queued) should fire
      vi.advanceTimersByTime(200);

      expect(received).toHaveLength(0); // no stale data from session 1
      cleanup2();
      unsub();
      vi.useRealTimers();
    });

  // -------------------------------------------------------------------------
  // satellitePtyDataBus
  // -------------------------------------------------------------------------

  describe('satellitePtyDataBus', () => {
    it('emits to all registered listeners', async () => {
      const { satellitePtyDataBus } = await import('./annexClientStore');
      const listener1 = vi.fn();
      const listener2 = vi.fn();

      const unsub1 = satellitePtyDataBus.on(listener1);
      const unsub2 = satellitePtyDataBus.on(listener2);

      satellitePtyDataBus.emit('sat-1', 'agent-1', 'hello', 5);

      expect(listener1).toHaveBeenCalledWith('sat-1', 'agent-1', 'hello', 5);
      expect(listener2).toHaveBeenCalledWith('sat-1', 'agent-1', 'hello', 5);

      unsub1();
      unsub2();
    });

    it('unsubscribe stops listener from receiving', async () => {
      const { satellitePtyDataBus } = await import('./annexClientStore');
      const listener = vi.fn();
      const unsub = satellitePtyDataBus.on(listener);

      unsub();
      satellitePtyDataBus.emit('sat-1', 'agent-1', 'hello');

      expect(listener).not.toHaveBeenCalled();
    });

    it('settles who hears an event as it is delivered: not one removed meanwhile, nor one added', async () => {
      const { satellitePtyDataBus } = await import('./annexClientStore');
      const removed = vi.fn();
      const added = vi.fn();
      const offs: Array<() => void> = [];
      offs.push(satellitePtyDataBus.on(() => {
        offs[1]();
        if (offs.length === 2) offs.push(satellitePtyDataBus.on(added));
      }));
      offs.push(satellitePtyDataBus.on(removed));

      satellitePtyDataBus.emit('sat-1', 'agent-1', 'first');
      expect(removed).not.toHaveBeenCalled();
      expect(added).not.toHaveBeenCalled();

      satellitePtyDataBus.emit('sat-1', 'agent-1', 'second');
      expect(added.mock.calls).toEqual([['sat-1', 'agent-1', 'second']]);
      offs.forEach((off) => off());
    });
  });
});
