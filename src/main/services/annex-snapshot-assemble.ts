/** One snapshot from what was read and what is live now, and the frame each connection gets of it. */
import { WebSocket } from 'ws';
import { annexPtyHost } from '../../shared/annex-pty';
import { SNAPSHOT_VERSIONS } from '../../shared/annex-snapshot-protocol';
import type { MobileGrantRequest } from '../../shared/mobile-control';
import { pickFields } from '../../shared/records';
import { type AgentDetailedStatus, ANNEX_PROTOCOL_VERSION } from '../../shared/types';
import type { SnapshotTrigger } from '../telemetry/annex-telemetry';
import { detectWindowsPty } from '../util/windows-pty';
import { observationProjectPaths } from './annex-agent-observation';
import { listArtifactPresentations } from './agent-artifact-presentations';
import { getDetailedStatus, isAgentRunning, lastActivityAt } from './annex-agent-status';
import { boundToolInput } from './annex-chat-bounds';
import * as eventReplay from './annex-event-replay';
import { fitSnapshotFrame, type SnapshotForm, type SnapshotIconStats } from './annex-frame-limits';
import { canObserveAgentState } from './annex-live-frames';
import { sessionPaused } from './annex-parked-sockets';
import * as permissionQueue from './annex-permission-queue';
import { QUICK_AGENT_COLOR, quickAgentWireFields, reconcileLocalQuickAgents, trackedQuickAgents } from './annex-quick-agents';
import * as annexSettings from './annex-settings';
import {
  dispatcherAgentView, finishedQuickAgentsSnapshot, getOrchestratorsMap, getTerminalColors, getThemeColors, mapDurableAgent, projectStateSnapshot,
  snapshotProjectLinks, thisMachine,
} from './annex-snapshot-fields';
import type { IconRefs, SnapshotSources } from './annex-snapshot-sources';
import { controllerSurface, findPairedPeer, isPhoneSocket, mobileSessionPeers, wsPeerFingerprints } from './annex-sockets';
import { getAppUpdateStatus } from './app-update-request';
import { bindingManager } from './clubhouse-mcp/binding-manager';
import { getDispatcherPresence } from './dispatcher-presence';
import { getDispatcherState } from './dispatcher/dispatcher-service';
import { grantRequestPlaces } from './grant-request-places';
import { localMemberObservation } from './group-project-member-status';
import { helperRoutingRevision } from './helper-routing';
import { DISPATCHER_PROJECT_ID, dispatcherOffFields, dispatcherRecord, dispatcherSnapshotFlags } from './mobile-dispatcher';
import { buildMobileGrantRequests, grantSnapshotForPeer } from './mobile-grant-requests';
import { buildMobileHelperRequests } from './mobile-helper-requests';
import * as pluginManifestRegistry from './plugin-manifest-registry';
import { REMOTE_AGENT_OBSERVATION_VERSION, type RemoteAgentState } from './remote-agent-event-feed';

export interface BuiltSnapshot {
  payload: { projects: unknown[]; agents: Record<string, unknown[]>; [field: string]: unknown };
  icons: SnapshotIconStats;
  iconRefs: IconRefs;
  observations?: Map<WebSocket, { states: Record<string, RemoteAgentState>; current: () => boolean }>;
}

/** assembleSnapshot's input. A build has `localQuickProjects`; without it, runs already tracked are left as they are. */
export type AssembledSources = Omit<SnapshotSources, 'localQuickProjects' | 'revision'> & Partial<Pick<SnapshotSources, 'localQuickProjects'>>;

/**
 * The snapshot, from its disk reads and today's live state. All in one tick, and a
 * caller sends it in that tick too, so `lastSeq` and every live field describe the
 * same moment. An agent that starts during the reads shows as running, rather than
 * a refresh overwriting that with a newer cursor. What came from disk can lag, but
 * what changes it asks for another refresh, which follows this one.
 */
export function assembleSnapshot(sources: AssembledSources): BuiltSnapshot {
  const { projects, durablesByProject, policiesByProject, iconSet, canvasState, appCanvasState, groupProjects, groupProjectActions, bulletinDigests, repoKeys } = sources;
  if (sources.localQuickProjects) reconcileLocalQuickAgents(sources.localQuickProjects.filter((local) => projects.some((project) => project.id === local.id && project.path === local.path)));
  const { projectIcons, agentIcons, stats: icons, iconRefs } = iconSet;
  const agents: Record<string, unknown[]> = {};
  const quickAgents: Record<string, unknown[]> = {};
  for (const proj of projects) {
    for (const durable of durablesByProject[proj.id]) observationProjectPaths.set(durable.id, proj.path);
    agents[proj.id] = durablesByProject[proj.id].map((d) => mapDurableAgent(d, proj.id, policiesByProject[proj.id], proj.path));
    quickAgents[proj.id] = [];
  }

  // Add tracked quick agents to their project buckets
  for (const qa of trackedQuickAgents.values()) {
    if (!quickAgents[qa.projectId]) {
      quickAgents[qa.projectId] = [];
    }
    quickAgents[qa.projectId].push({
      ...quickAgentWireFields(qa),
      color: QUICK_AGENT_COLOR,
      detailedStatus: getDetailedStatus(qa.id),
      lastActivityAt: lastActivityAt(qa.id, qa.spawnedAt),
    });
  }

  // The Dispatcher (#2533): in no project, so on its own. Its record stays listed while it is off, so history isn't lost.
  const record = dispatcherRecord();
  const dispatcherAgent = record ? dispatcherAgentView(record) : null;

  // Build agents metadata (execution modes, detailed statuses)
  const agentsMeta: Record<string, { executionMode: string | null; detailedStatus: AgentDetailedStatus | null }> = {};
  for (const projectAgents of [...Object.values(agents), ...(dispatcherAgent ? [[dispatcherAgent]] : [])]) {
    for (const agent of projectAgents as Array<{ id: string; status: string; executionMode: string | null }>) {
      if (agent.status === 'running') {
        agentsMeta[agent.id] = {
          executionMode: agent.executionMode,
          detailedStatus: getDetailedStatus(agent.id),
        };
      }
    }
  }

  // Collect installed plugin summaries for remote plugin matching
  const plugins = pluginManifestRegistry.listAllManifests().map((m) => ({
    ...pickFields(m, ['id', 'name', 'version', 'scope', 'contributes']),
    annexEnabled: (m.permissions ?? []).includes('annex'),
  }));

  // Read group project members from binding manager
  const groupProjectMembers: Record<string, Array<{ agentId: string; agentName: string; status: string; runtimeStatus?: import('../../shared/group-project-roster').RosterStatus; lastSeen?: string }>> = {};
  try {
    const allBindings = bindingManager.getAllBindings();
    for (const gp of groupProjects) {
      const members = allBindings
        .filter(b => b.targetKind === 'group-project' && b.targetId === gp.id)
        .map(b => ({
          agentId: b.agentId,
          agentName: b.agentName || b.agentId,
          runtimeStatus: localMemberObservation(b.agentId).status,
          lastSeen: new Date().toISOString(),
          status: isAgentRunning(b.agentId) ? 'connected' : 'sleeping',
        }));
      if (members.length > 0) {
        groupProjectMembers[gp.id] = members;
      }
    }
  } catch {
    // telemetry-exempt: optional section: group project members are left out while the binding manager is unavailable.
  }

  return { icons, iconRefs, payload: {
    protocolVersion: ANNEX_PROTOCOL_VERSION,
    snapshotVersions: SNAPSHOT_VERSIONS,
    agentRunStateVersion: 1,
    // Which machine this is (#3063): its agents' addresses are `<agentId>@<fingerprint>`.
    ...thisMachine(),
    projects: projects.map((p) => (repoKeys?.[p.id] ? { ...p, repoKey: repoKeys[p.id] } : p)),
    agents,
    quickAgents,
    agentsMeta,
    theme: getThemeColors(),
    terminalColors: getTerminalColors(),
    orchestrators: getOrchestratorsMap(),
    pendingPermissions: permissionQueue.listPending().map((pending) => ({ ...pending, remainingMs: Math.max(0, pending.createdAt + pending.timeoutMs - Date.now()), ...boundToolInput(pending.toolInput) })),
    // Helper starts and disposes waiting on the user (#159); gated by capabilities.helperRequests.
    helperRequests: buildMobileHelperRequests(projects, durablesByProject),
    ...snapshotProjectLinks(),
    // Clubhouse permission requests waiting on the user (#3205); gated by capabilities.grantRequests.
    grantRequests: buildMobileGrantRequests(grantRequestPlaces(projects)),
    appUpdate: getAppUpdateStatus(),
    // Moves when presets or a cell's state change, so an open or cached page knows to refetch (#2671).
    helperRoutingRevision: helperRoutingRevision(),
    lastSeq: eventReplay.getLastSeq(),
    plugins,
    projectIcons,
    ...projectStateSnapshot(projects.map((p) => p.id), agents, quickAgents),
    ...finishedQuickAgentsSnapshot(projects.map((p) => p.id)),
    agentIcons,
    canvasState,
    appCanvasState,
    sessionPaused,
    groupProjects,
    ...(groupProjectActions.length > 0 && { groupProjectActions }),
    bulletinDigests,
    groupProjectMembers,
    ptyHost: annexPtyHost(process.platform, detectWindowsPty()),
    // Null until the Dispatcher exists; its agent is the agents[projectId][] shape plus isDispatcher.
    dispatcher: dispatcherAgent
      ? { ...dispatcherSnapshotFlags(), projectId: DISPATCHER_PROJECT_ID, ...dispatcherOffFields(getDispatcherState(), dispatcherAgentView), agent: dispatcherAgent }
      : null,
    // Other computers' Dispatchers (#3349), read-only; `dispatcher:presence` sends it again on a change.
    dispatcherPresence: getDispatcherPresence(),
    artifactPresentations: listArtifactPresentations(),
  } };
}

/** What only a desktop draws. A phone gets a canvas from its own route, and has no terminal theme. */
const DESKTOP_ONLY_SNAPSHOT_FIELDS = ['canvasState', 'appCanvasState', 'terminalColors'] as const;

/** A snapshot as one frame for one socket: its form, its approvals and what it may observe, fitted to the limit. */
export function snapshotFrame({ payload: built, icons, iconRefs, observations }: BuiltSnapshot, trigger: SnapshotTrigger, form: SnapshotForm = 'inline', viewer?: string, version = ANNEX_PROTOCOL_VERSION, features: readonly string[] = [], socket?: WebSocket): string {
  // Identity encoder for the only implemented shape. A future bump needs an explicit
  // down-converter before it can advertise a floor of 2; never just relabel it.
  if (version !== 2 || built.protocolVersion !== 2) throw new Error('Unsupported snapshot encoder');
  const payload = { ...built, ...grantsForViewer(built, viewer, features) };
  const items = payload.projects.length + Object.values(payload.agents).reduce((sum, list) => sum + list.length, 0);
  // A phone that fetches images has both legacy maps empty, because it clears its inline icons on seeing either.
  const formPayload: Record<string, unknown> = form === 'refs' ? { ...payload, projectIcons: {}, agentIcons: {}, ...(iconRefs && { iconRefs }) } : { ...payload };
  // Shape 2 is the only implemented encoder. Widen support only with explicit adapters.
  formPayload.protocolVersion = version;
  // Not a truncation: a phone never had these, so `snapshotTruncated` doesn't name them.
  const phone = !!socket && isPhoneSocket(socket);
  if (phone) for (const field of DESKTOP_ONLY_SNAPSHOT_FIELDS) delete formPayload[field];
  const observation = socket && observations?.get(socket);
  if (socket && canObserveAgentState(socket) && observation?.current()) formPayload.agentObservation = { version: REMOTE_AGENT_OBSERVATION_VERSION, lastSeq: eventReplay.getLastSeq(), states: observation.states };
  const refCount = iconRefs ? Object.keys(iconRefs.agents).length + Object.keys(iconRefs.projects).length : 0;
  const sentIcons = form === 'refs' ? { iconCount: refCount, iconBytes: 0, iconsLeftOut: 0 } : icons;
  return fitSnapshotFrame(formPayload, { form, phone, trigger, items, icons: sentIcons });
}

/** The approvals this viewer may see and answer, for a snapshot of either form. */
export function grantsForViewer(built: BuiltSnapshot['payload'], viewer: string | undefined, features: readonly string[]): ReturnType<typeof grantSnapshotForPeer> {
  const peer = viewer ? findPairedPeer(viewer) : undefined;
  return grantSnapshotForPeer(snapshotGrantRows(built), {
    fingerprint: viewer ?? '', peer, networkEnabled: annexSettings.networkEnabled(),
    surface: peer ? controllerSurface(peer) : undefined, features,
    sessionOnly: !!viewer && mobileSessionPeers.has(viewer), hostLabel: thisMachine().machine?.name ?? 'Clubhouse',
  });
}

function snapshotGrantRows(payload: BuiltSnapshot['payload']): MobileGrantRequest[] {
  return (payload.grantRequests as MobileGrantRequest[] | undefined) ?? [];
}

/** Every authenticated paired socket gets its own approval projection, including phone relays. */
export function grantViewerOf(_built: BuiltSnapshot, ws: WebSocket): string | undefined {
  return wsPeerFingerprints.get(ws)?.toLowerCase();
}

/** An agent's policy in a snapshot row, to tell one that has changed. */
export function agentPolicies(agents: BuiltSnapshot['payload']['agents'], ids: ReadonlySet<string>): Map<string, string> {
  const rows = Object.values(agents).flat() as Array<{ id: string; orchestration?: unknown }>;
  return new Map(rows.filter((row) => ids.has(row.id)).map((row) => [row.id, JSON.stringify(row.orchestration) ?? '']));
}
