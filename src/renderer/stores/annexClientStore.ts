/**
 * Zustand store for Annex V2 client state (controller side).
 *
 * Manages satellite connection state and snapshots, updated via IPC events
 * from the main process.
 */
import { useNotificationStore } from './notificationStore';
import { IPC } from '../../shared/ipc-channels';
import { BULLETIN_CHANGED_EVENT, readChangedGroupIds } from '../../shared/group-change-events';
import { PROJECT_IMPORTS_CHANGED_EVENT } from '../../shared/import-change-events';
import { useToastStore } from './toastStore';
import { create } from 'zustand';
import { ALL_CACHED_DOMAINS, CachedDomain, onRemoteProjectionMutation } from './snapshot-delta';
import { namespacedAgentId, namespacedProjectId, useRemoteProjectStore } from './remoteProjectStore';
import type { AgentStatus, HelperDeleteChoice, SatelliteSnapshot } from '../../shared/types';
import { usePendingPermissionStore } from './pendingPermissionStore';
import type { CanvasChange } from '../../shared/canvas-change';
import { remoteCanvasAfterChange } from './remote-canvas';
import { boardBus, dropQueuedPtyData, enqueuePtyData, importBus, remoteChatBus, satellitePtyExitBus, snapshotBus } from './satelliteEvents';
import { forgetClosedShellRefusal, forgetSizeRefusals, routeSizeRefusal, snapshotAgentIds } from './remoteSizeRefusals';
import {
  comparedSnapshots, comparisonFor, establishedDomains, eventDomains, projectionInput, reconcileAuthoritativeVisibility, remotePermission,
  type SatelliteConnection, visibleDirectory,
} from './satelliteVisibility';
import {
  applySnapshot, cancelThrottledHookUpdates, dropThrottledHookUpdates, isConnectedSatellite, reconcileSatellites,
  settleRemotePermission, startupJournal, throttledHookUpdate,
} from './satelliteReconcile';

export type { SatelliteConnection, SatelliteState } from './satelliteVisibility';
export { onRemoteBoardChanged, onRemoteChatEvent, onRemoteImportsChanged, onSatelliteSnapshot, satellitePtyDataBus, satellitePtyExitBus } from './satelliteEvents';
export { REMOTE_SIZE_REFUSED_MESSAGE, _resetSizeRefusalsForTests } from './remoteSizeRefusals';

// Retained across reconnects and listener reinstallations, never hydrated from snapshots.
const MAX_SEEN_GRANT_ATTENTION = 500;
const seenGrantAttention = new Set<string>();

function rememberGrantAttention(key: string): boolean {
  if (seenGrantAttention.has(key)) return false;
  if (seenGrantAttention.size >= MAX_SEEN_GRANT_ATTENTION) {
    seenGrantAttention.delete(seenGrantAttention.keys().next().value!);
  }
  seenGrantAttention.add(key);
  return true;
}

function findSatelliteAgent<T extends { id: string }>(
  agentsByProject: Record<string, readonly T[]> | undefined,
  match: (agent: T) => boolean,
): T | undefined {
  if (!agentsByProject) return undefined;
  for (const list of Object.values(agentsByProject)) {
    for (const agent of list) {
      if (match(agent)) return agent;
    }
  }
  return undefined;
}

// Invalidates local reads when any newer IPC update (including an incremental event)
// arrives. A second read also supersedes the first, regardless of completion order.
let satelliteRevision = 0;
let satelliteListRevision = 0;
let satelliteReadId = 0;
let startupRead: { promise: Promise<void>; listRevision: number } | null = null;

// ---------------------------------------------------------------------------
// Discovered service type (mirrors main process DiscoveredService)
// ---------------------------------------------------------------------------

export interface DiscoveredService {
  fingerprint: string;
  alias: string;
  icon: string;
  color: string;
  host: string;
  mainPort: number;
  pairingPort: number;
  publicKey: string;
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

export interface PairResult {
  success: boolean;
  /** A plain sentence to show as is. */
  error?: string;
  alias?: string;
}

/** Shown when the request never reached the main process. */
export const PAIRING_UNAVAILABLE_ERROR = "Couldn't start pairing. Try again.";

interface AnnexClientStoreState {
  satellites: SatelliteConnection[];
  discoveredServices: DiscoveredService[];
  /** Track which satellites have paused remote control */
  satellitePaused: Record<string, boolean>;
  loadSatellites: () => Promise<void>;
  loadDiscovered: () => Promise<void>;
  /** Reads a discovered service's certificate fingerprint, for comparing its code before pairing. */
  probeService: (fingerprint: string) => Promise<{ success: boolean; certFingerprint?: string; error?: string }>;
  /** Pairs with a discovered service after `probeService`. */
  pairWith: (fingerprint: string, pin: string) => Promise<PairResult>;
  /** Pairs using another computer's pairing link. */
  pairWithLink: (link: string, addressOverride?: string) => Promise<PairResult>;
  pairWithEndpoint: (address: string, pin: string, certificateFingerprint: string) => Promise<PairResult>;
  connect: (fingerprint: string, bearerToken?: string) => Promise<void>;
  disconnect: (fingerprint: string) => Promise<void>;
  retry: (fingerprint: string) => Promise<void>;
  scan: () => Promise<void>;
  sendPtyInput: (satelliteId: string, agentId: string, data: string) => Promise<void>;
  /** Binary input (one byte per character, from xterm `onBinary`). */
  sendPtyBinary: (satelliteId: string, agentId: string, data: string) => Promise<void>;
  sendClipboardImage: (satelliteId: string, agentId: string, base64: string, mimeType: string) => Promise<void>;
  sendPtyResize: (satelliteId: string, agentId: string, cols: number, rows: number) => Promise<void>;
  sendAgentKill: (satelliteId: string, agentId: string) => Promise<void>;
  sendAgentWake: (satelliteId: string, agentId: string, options?: { resume?: boolean; mission?: string }) => Promise<void>;
  /** The buffer plus the seq it includes; `satellitePtyDataBus` chunks carry the same seq. */
  requestPtyBufferSnapshot: (satelliteId: string, agentId: string) => Promise<{ data: string; seq: number }>;
  sendAgentCreateDurable: (satelliteId: string, projectId: string, params: {
    name: string; color: string; model?: string; useWorktree?: boolean;
    orchestrator?: string; freeAgentMode?: boolean; mcpIds?: string[];
  }) => Promise<unknown>;
  sendAgentDeleteDurable: (satelliteId: string, projectId: string, agentId: string, mode: string, helpers?: HelperDeleteChoice) => Promise<unknown>;
  requestWorktreeStatus: (satelliteId: string, projectId: string, agentId: string) => Promise<unknown>;
  sendAgentReorder: (satelliteId: string, projectId: string, orderedIds: string[]) => Promise<void>;
}

/** Runs a request to a satellite. A failure is only logged, with the ids it was for. */
async function runLogged(name: string, ids: string[], run: () => Promise<unknown>): Promise<void> {
  try {
    await run();
  } catch (err) {
    // telemetry-exempt: a satellite request failing is a remote or network condition; logged with the ids it was for
    console.warn(`[annex-client] ${name} failed:`, ...ids, err);
  }
}

/** Runs an agent action on a satellite. A failure is shown, logged and passed on. */
async function showFailure(name: string, ids: string[], run: () => Promise<unknown>): Promise<void> {
  try {
    await run();
  } catch (err) {
    useToastStore.getState().addToast(`Remote action failed: ${err instanceof Error ? err.message : String(err)}`, 'error');
    console.warn(`[annex-client] ${name} failed:`, ...ids, err);
    throw err;
  }
}

/** Runs a pairing request, with a plain result when it never reached the main process. */
async function pairingRequest<T>(run: () => Promise<T>): Promise<T | { success: false; error: string }> {
  try {
    return await run();
  } catch {
    // telemetry-exempt: returned to the caller as a pairing-unavailable result
    return { success: false, error: PAIRING_UNAVAILABLE_ERROR };
  }
}

export const useAnnexClientStore = create<AnnexClientStoreState>((set) => ({
  satellites: [],
  discoveredServices: [],
  satellitePaused: {},

  loadSatellites: async () => {
    // Settings may request the same initial catalog while the app bridge starts.
    // Share its overlay/read rather than race a second unprotected hydration.
    if (startupRead?.listRevision === satelliteListRevision) return startupRead.promise;
    const readId = ++satelliteReadId;
    const revision = satelliteRevision;
    try {
      const satellites: SatelliteConnection[] = await window.clubhouse.annexClient.getSatellites();
      if (readId !== satelliteReadId || revision !== satelliteRevision) return;
      reconcileSatellites(satellites);
    } catch (err) {
      // telemetry-exempt: the satellites shown stay; logged to the console
      console.warn('[annex-client] loadSatellites failed:', err);
    }
  },

  loadDiscovered: async () => {
    try {
      const discoveredServices = await window.clubhouse.annexClient.getDiscovered();
      set({ discoveredServices });
    } catch (err) {
      // telemetry-exempt: the discovered services shown stay; logged to the console
      console.warn('[annex-client] loadDiscovered failed:', err);
    }
  },

  probeService: (fingerprint) => pairingRequest(() => window.clubhouse.annexClient.probeService(fingerprint)),
  pairWith: (fingerprint, pin) => pairingRequest(() => window.clubhouse.annexClient.pairWith(fingerprint, pin)),
  pairWithLink: (link, addressOverride) => pairingRequest(() => window.clubhouse.annexClient.pairWithLink(link, addressOverride)),
  pairWithEndpoint: (address, pin, certificateFingerprint) =>
    pairingRequest(() => window.clubhouse.annexClient.pairWithEndpoint(address, pin, certificateFingerprint)),

  connect: (fingerprint, bearerToken) =>
    runLogged('connect', [fingerprint], () => window.clubhouse.annexClient.connect(fingerprint, bearerToken)),
  disconnect: (fingerprint) =>
    runLogged('disconnect', [fingerprint], () => window.clubhouse.annexClient.disconnect(fingerprint)),
  retry: (fingerprint) => runLogged('retry', [fingerprint], () => window.clubhouse.annexClient.retry(fingerprint)),
  scan: () => runLogged('scan', [], () => window.clubhouse.annexClient.scan()),

  sendPtyInput: (satelliteId, agentId, data) =>
    runLogged('sendPtyInput', [satelliteId, agentId], () => window.clubhouse.annexClient.ptyInput(satelliteId, agentId, data)),
  sendPtyBinary: (satelliteId, agentId, data) =>
    runLogged('sendPtyBinary', [satelliteId, agentId], () => window.clubhouse.annexClient.ptyInputBinary(satelliteId, agentId, data)),
  sendClipboardImage: (satelliteId, agentId, base64, mimeType) =>
    runLogged('sendClipboardImage', [satelliteId, agentId], () => window.clubhouse.annexClient.clipboardImage(satelliteId, agentId, base64, mimeType)),
  sendPtyResize: (satelliteId, agentId, cols, rows) =>
    runLogged('sendPtyResize', [satelliteId, agentId], () => window.clubhouse.annexClient.ptyResize(satelliteId, agentId, cols, rows)),

  sendAgentKill: (satelliteId, agentId) =>
    showFailure('sendAgentKill', [satelliteId, agentId], () => window.clubhouse.annexClient.agentKill(satelliteId, agentId)),
  sendAgentWake: (satelliteId, agentId, options) =>
    showFailure('sendAgentWake', [satelliteId, agentId], () => window.clubhouse.annexClient.agentWake(satelliteId, agentId, options)),

  requestPtyBufferSnapshot: (satelliteId, agentId) =>
    window.clubhouse.annexClient.ptyGetBufferSnapshot(satelliteId, agentId),

  sendAgentCreateDurable: async (satelliteId, projectId, params) => {
    return window.clubhouse.annexClient.agentCreateDurable(satelliteId, projectId, params);
  },

  sendAgentDeleteDurable: async (satelliteId, projectId, agentId, mode, helpers) => {
    return window.clubhouse.annexClient.agentDeleteDurable(satelliteId, projectId, agentId, mode, helpers);
  },

  requestWorktreeStatus: async (satelliteId, projectId, agentId) => {
    return window.clubhouse.annexClient.agentWorktreeStatus(satelliteId, projectId, agentId);
  },

  sendAgentReorder: async (satelliteId, projectId, orderedIds) => {
    try {
      await showFailure('sendAgentReorder', [satelliteId, projectId], () => window.clubhouse.annexClient.agentReorder(satelliteId, projectId, orderedIds));
    } catch { /* telemetry-exempt: already shown and logged, and callers don't expect a rejection */ }
  },
}));

/** Listen for satellite updates pushed from main process. */
export function initAnnexClientListener(): () => void {
  let active = true;
  const journal = startupJournal();
  const unsubMutations = onRemoteProjectionMutation((satelliteId, domains) => {
    const satellite = useAnnexClientStore.getState().satellites.find((sat) => sat.id === satelliteId);
    if (active && satellite) comparisonFor(satellite).uncertain |= domains;
  });
  // Existing records can span a listener observation gap; this is not an epoch.
  for (const satellite of useAnnexClientStore.getState().satellites) comparisonFor(satellite).uncertain |= ALL_CACHED_DOMAINS;
  const unsubSatellites = window.clubhouse.annexClient.onSatellitesChanged((satellites: SatelliteConnection[]) => {
    if (!active) return;
    satelliteRevision++;
    satelliteListRevision++;
    reconcileSatellites(satellites, journal);
  });

  const unsubDiscovered = window.clubhouse.annexClient.onDiscoveredChanged((services: DiscoveredService[]) => {
    if (!active) return;
    useAnnexClientStore.setState({ discoveredServices: services });
  });

  const unsubEvents = window.clubhouse.annexClient.onSatelliteEvent((event: { satelliteId: string; type: string; payload: unknown }) => {
    if (!active) return;
    const { satelliteId, type, payload } = event;

    satelliteRevision++;
    const currentSatellite = useAnnexClientStore.getState().satellites.find((sat) => sat.id === satelliteId);
    if (currentSatellite && eventDomains[type]) comparisonFor(currentSatellite).uncertain |= eventDomains[type];
    journal.record(event);
    forgetClosedShellRefusal(satelliteId, type, payload);
    if (type === 'snapshot') {
      const satellite = useAnnexClientStore.getState().satellites.find((s) => s.id === satelliteId);
      // A late frame cannot restore a removed host's catalog or permissions.
      if (satellite?.state !== 'connected') return;
      cancelThrottledHookUpdates(satelliteId);
      const snap = payload as SatelliteSnapshot;
      const store = useRemoteProjectStore.getState();
      const priorProjectRows = store.satelliteProjects[satelliteId];
      const priorProjects = (priorProjectRows ?? []).map((project) => project.id);
      const priorGroups = visibleDirectory(store.remoteGroupProjects[satelliteId]) ?? [];
      const input = projectionInput(snap);
      applySnapshot(satellite, input);
      const present = snapshotAgentIds(snap);
      if (present) forgetSizeRefusals(satelliteId, present);
      if (visibleDirectory(snap.projects) === null) useRemoteProjectStore.setState((state) => {
        const projects = { ...state.satelliteProjects };
        if (priorProjectRows) projects[satelliteId] = priorProjectRows;
        else delete projects[satelliteId];
        return { satelliteProjects: projects };
      });
      const previous = comparisonFor(satellite);
      const visibility = reconcileAuthoritativeVisibility(satelliteId, snap, priorProjects, priorGroups, previous.uncertain);
      const established = establishedDomains(snap);
      const deferred = (previous.deferred & ~established) | visibility.deferred
        | (visibleDirectory(snap.projects) === null ? CachedDomain.Projects : 0);
      const connection = { ...satellite, snapshot: snap, catalogIncomplete: !!deferred };
      comparedSnapshots.set(connection, { snapshot: structuredClone(input), uncertain: (ALL_CACHED_DOMAINS & ~established) | visibility.removed | visibility.deferred, deferred });
      useAnnexClientStore.setState((state) => ({
        satellites: state.satellites.map((sat) => sat.id === satelliteId ? connection : sat),
      }));
      snapshotBus.emit(satelliteId);
    } else if (type === 'canvas:mutation:error' || type === 'error') {
      const message = (payload as { message?: unknown })?.message;
      // A refused terminal size has its own notice, shown once (#4409); every other failure as before.
      if (!routeSizeRefusal(satelliteId, payload) && typeof message === 'string') useToastStore.getState().addToast(`Remote action failed: ${message}`, 'error');
    } else if (type === 'host:notice') {
      const p = payload as { channel?: string; args?: unknown[] };
      if (!Array.isArray(p?.args)) return;
      const satellite = useAnnexClientStore.getState().satellites.find((sat) => sat.id === satelliteId && sat.state === 'connected');
      if (!satellite) return;
      const rawId = typeof p.args[0] === 'string' ? p.args[0] : undefined;
      const agent = rawId ? findSatelliteAgent(satellite.snapshot?.agents, (a) => a.id === rawId)
        ?? (satellite.snapshot?.dispatcher?.agent?.id === rawId ? satellite.snapshot.dispatcher.agent : undefined) : undefined;
      const name = `${agent?.name ?? rawId ?? 'Action'} @ ${satellite.alias}`;
      const id = rawId ? namespacedAgentId(satelliteId, rawId) : undefined;
      const project = agent?.projectId ? namespacedProjectId(satelliteId, agent.projectId) : undefined;
      if (p.channel === IPC.APP.AGENT_ATTENTION) {
        const attention = p.args[1] as { message?: unknown; title?: unknown; requestId?: unknown };
        if (typeof attention?.message !== 'string') return;
        if (typeof attention.requestId === 'string') {
          const key = JSON.stringify([satelliteId, attention.requestId]);
          if (!rememberGrantAttention(key)) return;
        }
        useNotificationStore.getState().checkAndNotify(name, 'attention', undefined, id, project, {
          message: attention.message,
          ...(typeof attention.title === 'string' && { title: `${attention.title} — ${name}` }),
        });
      } else if ([IPC.AGENT.AGENT_WAKE_FAILED, IPC.AGENT.AGENT_SLEEP_REASON, IPC.CHAT.RUNTIME_NOTICE, 'actions:notice'].some((channel) => channel === p.channel)) {
        const notice = (rawId ? p.args[1] : p.args[0]) as { message?: string; reason?: string } | string;
        const reason = typeof notice === 'string' ? notice : notice?.message ?? notice?.reason;
        if (typeof reason === 'string') useToastStore.getState().addToast(`${name}: ${reason}. Open the agent or Actions to review.`, p.channel === IPC.AGENT.AGENT_SLEEP_REASON ? 'info' : 'error');
      }
    } else if (type === 'permission:request') {
      if (!isConnectedSatellite(satelliteId)) return;
      const permission = remotePermission(satelliteId, payload);
      if (permission) {
        const fresh = !usePendingPermissionStore.getState().byRequestId[permission.requestId];
        usePendingPermissionStore.getState().addPending(permission);
        if (fresh) {
          const satellite = useAnnexClientStore.getState().satellites.find((sat) => sat.id === satelliteId);
          const agent = findSatelliteAgent(satellite?.snapshot?.agents, (a) => namespacedAgentId(satelliteId, a.id) === permission.agentId);
          useNotificationStore.getState().checkAndNotify(`${agent?.name ?? 'Agent'} @ ${satellite?.alias ?? satelliteId}`,
            'permission_request', permission.toolName, permission.agentId,
            agent?.projectId ? namespacedProjectId(satelliteId, agent.projectId) : undefined);
        }
      }
    } else if (type === 'permission:response') {
      const p = payload as { requestId?: string; agentId?: string };
      if (typeof p?.requestId === 'string') {
        settleRemotePermission(satelliteId, p.requestId, typeof p.agentId === 'string' && p.agentId ? p.agentId : undefined);
      }
    } else if (type === 'chat:event') {
      // A satellite chat agent's event (#2390): the chat store keys it by the namespaced agent id.
      const p = payload as { agentId?: string; event?: { agentId?: string } };
      if (p?.event && typeof p.event === 'object') remoteChatBus.emit(satelliteId, p.event as never);
    } else if (type === 'pty:data') {
      const p = payload as { agentId: string; data: string; seq?: number };
      enqueuePtyData(satelliteId, p.agentId, p.data, typeof p.seq === 'number' ? p.seq : undefined);
    } else if (type === 'hook:event' || type === 'structured:event') {
      // Only satellites on versions before structured mode was removed send structured:event.
      if (!isConnectedSatellite(satelliteId)) return;
      // Agent detailed status update (pre_tool, post_tool, etc.)
      const p = payload as { agentId: string; event: unknown; detailedStatus?: import('../../shared/types').AgentDetailedStatus };
      if (p.agentId && p.detailedStatus) {
        throttledHookUpdate(satelliteId, p.agentId, p.detailedStatus);
        const event = p.event as { kind?: string; toolName?: string };
        if (event && ['stop', 'tool_error', 'permission_request'].includes(event.kind ?? '')) {
          const satellite = useAnnexClientStore.getState().satellites.find((sat) => sat.id === satelliteId);
          if (satellite?.state === 'connected') {
            const agent = findSatelliteAgent(satellite.snapshot?.agents, (a) => a.id === p.agentId);
            useNotificationStore.getState().checkAndNotify(`${agent?.name ?? p.agentId} @ ${satellite.alias}`,
              event.kind!, event.toolName, namespacedAgentId(satelliteId, p.agentId),
              agent?.projectId ? namespacedProjectId(satelliteId, agent.projectId) : undefined);
          }
        }
      }
    } else if (type === 'agent:status') {
      if (!isConnectedSatellite(satelliteId)) return;
      // A chat agent's status on a session state change or turn start/end (#2211).
      // Older satellites never send detailedStatus here.
      const p = payload as { id?: string; agentId?: string; status?: string; detailedStatus?: import('../../shared/types').AgentDetailedStatus };
      const agentId = p.agentId || p.id;
      const stopped = p.status === 'sleeping' || p.status === 'error';
      if (agentId && stopped) {
        cancelThrottledHookUpdates(satelliteId, agentId);
        usePendingPermissionStore.getState().clearForAgent(namespacedAgentId(satelliteId, agentId));
      } else if (agentId && p.detailedStatus) {
        throttledHookUpdate(satelliteId, agentId, p.detailedStatus);
      }
      // Its run state too, so a durable chat agent that slept there shows asleep here (a lead's Dispatcher, #3352).
      if (agentId && p.status && ['running', 'sleeping', 'waking', 'error', 'creating', 'spawning'].includes(p.status)) {
        useRemoteProjectStore.getState().updateRemoteAgentRunState(satelliteId, agentId, p.status as AgentStatus);
      }
    } else if (type === 'agent:woken') {
      if (!isConnectedSatellite(satelliteId)) return;
      // Existing agent woken — update status to 'running'
      const p = payload as { agentId?: string; id?: string };
      const agentId = p.agentId || p.id;
      if (agentId) {
        useRemoteProjectStore.getState().updateRemoteAgentRunState(satelliteId, agentId, 'running');
      }
    } else if (type === 'agent:spawned') {
      if (!isConnectedSatellite(satelliteId)) return;
      // New or existing agent spawned — upsert into remote agents
      const p = payload as {
        id?: string; agentId?: string; name?: string; kind?: string;
        status?: string; projectId?: string; prompt?: string;
        model?: string; orchestrator?: string; freeAgentMode?: boolean;
        parentAgentId?: string;
      };
      const agentId = p.id || p.agentId;
      if (agentId) {
        useRemoteProjectStore.getState().upsertRemoteAgent(satelliteId, {
          id: agentId,
          name: p.name || agentId,
          kind: (p.kind || 'quick') as import('../../shared/types').AgentKind,
          status: (p.status === 'starting' ? 'running' : p.status || 'running') as import('../../shared/types').AgentStatus,
          projectId: p.projectId || '',
          color: '',
          mission: p.prompt,
          model: p.model,
          orchestrator: p.orchestrator as import('../../shared/types').OrchestratorId | undefined,
          freeAgentMode: p.freeAgentMode,
          parentAgentId: p.parentAgentId,
        });
      }
    } else if (type === 'pty:exit' || type === 'agent:completed') {
      if (!isConnectedSatellite(satelliteId)) return;
      // Agent stopped — update status to 'sleeping'
      const p = payload as { agentId?: string; id?: string; exitCode?: number };
      const agentId = p.agentId || p.id;
      if (agentId) {
        cancelThrottledHookUpdates(satelliteId, agentId);
        usePendingPermissionStore.getState().clearForAgent(namespacedAgentId(satelliteId, agentId));
        useRemoteProjectStore.getState().updateRemoteAgentRunState(satelliteId, agentId, 'sleeping');
        satellitePtyExitBus.emit(satelliteId, agentId, p.exitCode ?? -1);
      }
    } else if (type === 'canvas:state') {
      const { projectId, scope, state: change } = payload as { projectId?: string | null; state?: CanvasChange; scope?: string };
      if (change && (projectId || scope === 'global')) {
        // Deferred, so a burst of changes doesn't block the page. It merges when it runs, on top of the changes before it.
        const commit = () => {
          const { remoteCanvasState, remoteAppCanvasState, updateRemoteCanvasState, updateRemoteAppCanvasState } = useRemoteProjectStore.getState();
          if (!projectId || scope === 'global') {
            updateRemoteAppCanvasState(satelliteId, remoteCanvasAfterChange(satelliteId, change, remoteAppCanvasState[satelliteId]));
          } else {
            const id = namespacedProjectId(satelliteId, projectId);
            updateRemoteCanvasState(id, remoteCanvasAfterChange(satelliteId, change, remoteCanvasState[id]));
          }
        };
        if (typeof requestIdleCallback === 'function') requestIdleCallback(commit);
        else setTimeout(commit, 0);
      }
    } else if (type === 'session:paused') {
      useAnnexClientStore.setState((state) => ({
        // The main process drops admission on this same socket event; keep cached snapshot data unchanged.
        satellites: state.satellites.map((sat) => sat.id === satelliteId ? { ...sat, snapshotReceipt: undefined } : sat),
        satellitePaused: { ...state.satellitePaused, [satelliteId]: true },
      }));
    } else if (type === 'session:resumed') {
      useAnnexClientStore.setState((state) => ({
        satellitePaused: { ...state.satellitePaused, [satelliteId]: false },
      }));
    } else if (type === 'group-project:changed') {
      const p = payload as { action?: string; project?: unknown };
      if (p.action && p.project) {
        useRemoteProjectStore.getState().updateRemoteGroupProject(satelliteId, p.action as string, p.project);
      }
    } else if (type === 'bulletin:message') {
      const p = payload as { projectId?: string; message?: unknown };
      if (p.projectId && p.message) {
        useRemoteProjectStore.getState().addRemoteBulletinMessage(satelliteId, p.projectId, p.message);
      }
    } else if (type === BULLETIN_CHANGED_EVENT) {
      const ids = readChangedGroupIds(payload);
      if (ids !== undefined) boardBus.emit(satelliteId, ids);
    } else if (type === PROJECT_IMPORTS_CHANGED_EVENT) {
      importBus.emit(satelliteId);
    } else if (type === 'group-project:list') {
      const p = payload as { projects?: unknown[] };
      if (p.projects) {
        useRemoteProjectStore.getState().setRemoteGroupProjects(satelliteId, p.projects);
      }
    }
  });

  // Subscribe first. The startup-only overlay can preserve events delivered
  // before the initial catalog exists; ordinary later reads reject stale data.
  const readInitial = async (retried = false): Promise<void> => {
    const readId = ++satelliteReadId;
    const revision = satelliteRevision;
    const listRevision = satelliteListRevision;
    const snapshotRevision = journal.snapshotRevision;
    try {
      const satellites: SatelliteConnection[] = await window.clubhouse.annexClient.getSatellites();
      if (!active || readId !== satelliteReadId || listRevision !== satelliteListRevision) return;
      if (snapshotRevision !== journal.snapshotRevision) {
        if (!retried) return readInitial(true);
        // No retry loop under sustained snapshots. A live snapshot with host
        // metadata is the only authority that can clear this incomplete state.
        journal.defer();
      }
      const current = useAnnexClientStore.getState().satellites;
      reconcileSatellites(revision === satelliteRevision ? satellites : satellites.map((sat) => {
        const existing = current.find((item) => item.id === sat.id);
        return existing && useRemoteProjectStore.getState().satelliteProjects[sat.id] ? existing : sat;
      }), journal);
    } catch (err) {
      // telemetry-exempt: the satellites shown stay; logged to the console
      console.warn('[annex-client] loadSatellites failed:', err);
    }
  };
  const initialRead = { promise: readInitial(), listRevision: satelliteListRevision };
  startupRead = initialRead;
  void initialRead.promise.finally(() => {
    journal.stop();
    if (startupRead === initialRead) startupRead = null;
  });

  return () => {
    if (!active) return;
    if (startupRead === initialRead) startupRead = null;
    active = false;
    for (const satellite of useAnnexClientStore.getState().satellites) comparisonFor(satellite).uncertain |= ALL_CACHED_DOMAINS;
    journal.stop();
    satelliteRevision++;
    unsubSatellites();
    unsubDiscovered();
    unsubEvents();
    unsubMutations();
    // Discard buffered PTY data — do NOT emit into the next session on reconnect.
    dropQueuedPtyData();
    dropThrottledHookUpdates();
  };
}
