import { isProviderRecovery } from '../../shared/provider-recovery';
/**
 * Zustand store for remote satellite projects and agents (#866).
 *
 * Populated from satellite snapshots and real-time events forwarded
 * by the annex client. Agent IDs are namespaced as `remote:<satelliteId>:<originalAgentId>`
 * to prevent collisions with local agents.
 */
import { DISPATCHER_PROJECT_ID } from '../../shared/dispatcher-types';
import { isQuestionStatus } from '../../shared/chat-agent-status';
import { create } from 'zustand';
import { CachedDomain, reconcileCachedValue, remoteProjectionMutated } from './snapshot-delta';
import { usePluginStore } from '../plugins/plugin-store';
import { isDroppedBuiltin } from '../plugins/retired-plugins';
import type {
  Project,
  Agent,
  AgentStatus,
  AgentDetailedStatus,
  SatelliteSnapshot,
  SnapshotPluginSummary,
} from '../../shared/types';

/** Shape 2 keeps the legacy needs_permission enum for older paired desktops/phones. */
function readTerminalPromptStatus(status: AgentDetailedStatus): AgentDetailedStatus {
  return status.terminalPrompt?.state === 'waiting_input' ? { ...status, state: 'waiting_input' } : status;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface RemoteProject extends Project {
  remote: true;
  satelliteId: string;
  satelliteName: string;
}

export function isRemoteProject(project: Project | RemoteProject): project is RemoteProject {
  return 'remote' in project && (project as RemoteProject).remote === true;
}

/**
 * Namespace delimiter — must not appear in fingerprints (hex:hex colon-separated)
 * or agent/project IDs (alphanum + underscore). Double-pipe is safe.
 */
const NS_SEP = '||';
const NS_PREFIX = `remote${NS_SEP}`;

/** Namespace an agent ID for routing unambiguity. */
export function namespacedAgentId(satelliteId: string, agentId: string): string {
  return `${NS_PREFIX}${satelliteId}${NS_SEP}${agentId}`;
}

export function namespacedProjectId(satelliteId: string, projectId: string): string {
  return `${NS_PREFIX}${satelliteId}${NS_SEP}${projectId}`;
}

/**
 * A remote agent's parent link, namespaced to the same computer so it matches the
 * parent's namespaced id and the sidebar tree can nest the helper under it.
 */
function namespacedParentId(satelliteId: string, parentAgentId: string | undefined | null): string | undefined {
  return parentAgentId ? namespacedAgentId(satelliteId, parentAgentId) : undefined;
}

/** Return the prefix used for all IDs belonging to a satellite. */
export function satellitePrefix(satelliteId: string): string {
  return `${NS_PREFIX}${satelliteId}${NS_SEP}`;
}

/** Parse a namespaced ID (agent or project) back to its components. */
export function parseNamespacedId(id: string): { satelliteId: string; agentId: string } | null {
  if (!id.startsWith(NS_PREFIX)) return null;
  const rest = id.slice(NS_PREFIX.length);
  const sepIdx = rest.indexOf(NS_SEP);
  if (sepIdx === -1) return null;
  return { satelliteId: rest.slice(0, sepIdx), agentId: rest.slice(sepIdx + NS_SEP.length) };
}

/** Check if an agent ID is a remote (namespaced) ID. */
export function isRemoteAgentId(id: string): boolean {
  return id.startsWith(NS_PREFIX);
}

/** Check if a project ID is a remote (namespaced) ID. */
export function isRemoteProjectId(id: string): boolean {
  return id.startsWith(NS_PREFIX);
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

interface RemoteProjectStoreState {
  /** Remote projects keyed by satelliteId */
  satelliteProjects: Record<string, RemoteProject[]>;

  /** Remote agents keyed by namespaced ID */
  remoteAgents: Record<string, Agent>;

  /** Remote agent detailed statuses keyed by namespaced ID */
  remoteAgentDetailedStatus: Record<string, AgentDetailedStatus>;

  /** Plugin match results per satellite */
  pluginMatchState: Record<string, PluginMatchResult[]>;

  /** Remote project icon data URLs keyed by namespaced project ID */
  remoteProjectIcons: Record<string, string>;

  /** Remote agent icon data URLs keyed by namespaced agent ID */
  remoteAgentIcons: Record<string, string>;

  /** Remote canvas state keyed by namespaced project ID */
  remoteCanvasState: Record<string, { canvases: unknown[]; activeCanvasId: string; wireDefinitions?: unknown[]; zoneWireDefinitions?: unknown[] }>;

  /** App-level (global) canvas state keyed by satelliteId */
  remoteAppCanvasState: Record<string, { canvases: unknown[]; activeCanvasId: string; wireDefinitions?: unknown[]; zoneWireDefinitions?: unknown[] }>;

  /** Remote group projects keyed by satelliteId */
  remoteGroupProjects: Record<string, unknown[]>;

  /** Remote bulletin digests keyed by "satelliteId::projectId" */
  remoteBulletinDigests: Record<string, unknown[]>;

  /** Remote group project members keyed by "satelliteId::projectId" */
  remoteGroupProjectMembers: Record<string, Array<{ agentId: string; agentName: string; status: string }>>;

  /** Apply a full snapshot; undeclared run states keep the legacy wake guard. Cached updates use their delta API. */
  applySatelliteSnapshot: (satelliteId: string, satelliteName: string, snapshot: SatelliteSnapshot) => void;

  /** Reconcile cached source changes without replaying unchanged live projection fields. */
  applyCachedSatelliteSnapshot: (satelliteId: string, satelliteName: string, previous: SatelliteSnapshot, next: SatelliteSnapshot, uncertain?: number) => number;

  /** Remove all data for a satellite (e.g., on disconnect). */
  removeSatellite: (satelliteId: string) => void;

  updateRemoteAgentStatus: (satelliteId: string, agentId: string, status: AgentDetailedStatus) => void;

  /** Update a remote agent's run state (running/sleeping). */
  updateRemoteAgentRunState: (satelliteId: string, agentId: string, status: AgentStatus) => void;

  /** Drop stale remote CLI permission statuses on disconnect while keeping unrelated attention rows (#5261). */
  clearRemotePermissionStatuses: (satelliteId: string) => void;

  /** Drop a single remote agent's stale CLI permission status when its last permission settles (#5261). */
  clearRemotePermissionStatusForAgent: (satelliteId: string, agentId: string) => void;

  /** Upsert a remote agent (add if new, update run state if exists). */
  upsertRemoteAgent: (satelliteId: string, agent: Partial<Agent> & { id: string }) => void;

  /** Remove a remote agent by satellite ID and original agent ID. */
  removeRemoteAgent: (satelliteId: string, agentId: string) => void;

  /** Update canvas state for a remote project. */
  updateRemoteCanvasState: (namespacedProjectId: string, state: { canvases: unknown[]; activeCanvasId: string; wireDefinitions?: unknown[]; zoneWireDefinitions?: unknown[] }) => void;

  /** Update app-level (global scope) canvas state for a satellite. */
  updateRemoteAppCanvasState: (satelliteId: string, state: { canvases: unknown[]; activeCanvasId: string; wireDefinitions?: unknown[]; zoneWireDefinitions?: unknown[] }) => void;

  /** Update a remote group project (create/update/delete). */
  updateRemoteGroupProject: (satelliteId: string, action: string, project: unknown) => void;

  /** Add a bulletin message from a remote satellite. */
  addRemoteBulletinMessage: (satelliteId: string, projectId: string, message: unknown) => void;

  /** Set the full list of remote group projects for a satellite. */
  setRemoteGroupProjects: (satelliteId: string, projects: unknown[]) => void;

  /** Get all remote projects (flattened). */
  getAllRemoteProjects: () => RemoteProject[];
}

export interface PluginMatchResult {
  id: string;
  name: string;
  status: 'matched' | 'missing' | 'version_mismatch';
  /** Source of the locally matched plugin (builtin vs community/marketplace). */
  source?: 'builtin' | 'community' | 'marketplace';
  localVersion?: string;
  remoteVersion?: string;
  scope?: string;
  contributes?: unknown;
  /** Whether the remote plugin declares `annex` permission (defaults to false for old satellites). */
  annexEnabled: boolean;
}

/**
 * Compare satellite plugins against locally installed plugins.
 */
function computePluginMatchState(remotePlugins: SnapshotPluginSummary[]): PluginMatchResult[] {
  const localPlugins = usePluginStore.getState().plugins;

  // A computer on an older build still lists plugins Clubhouse has since removed; they aren't "missing" here.
  const offered = remotePlugins.filter((remote) => !isDroppedBuiltin(remote.id, (id) => id in localPlugins));

  return offered.map((remote) => {
    const annexEnabled = remote.annexEnabled ?? false;
    const local = localPlugins[remote.id];
    if (!local) {
      return {
        id: remote.id,
        name: remote.name,
        status: 'missing' as const,
        remoteVersion: remote.version,
        scope: remote.scope,
        contributes: remote.contributes,
        annexEnabled,
      };
    }
    if (local.manifest.version !== remote.version) {
      return {
        id: remote.id,
        name: remote.name,
        status: 'version_mismatch' as const,
        source: local.source,
        localVersion: local.manifest.version,
        remoteVersion: remote.version,
        scope: remote.scope,
        contributes: remote.contributes,
        annexEnabled,
      };
    }
    return {
      id: remote.id,
      name: remote.name,
      status: 'matched' as const,
      source: local.source,
      localVersion: local.manifest.version,
      remoteVersion: remote.version,
      scope: remote.scope,
      contributes: remote.contributes,
      annexEnabled,
    };
  });
}

/**
 * Re-namespace agentId/projectId/metadata fields inside canvas views
 * so they match the namespaced IDs used in remoteAgents. This mirrors
 * the logic in the canvas:state event handler in annexClientStore.
 */
function namespaceCanvasViews(satelliteId: string, views: unknown[]): unknown[] {
  return (views as Record<string, unknown>[]).map((v) => {
    const patched = { ...v };
    if (typeof patched.agentId === 'string' && !patched.agentId.startsWith('remote||')) {
      patched.agentId = namespacedAgentId(satelliteId, patched.agentId);
    }
    if (typeof patched.projectId === 'string' && !patched.projectId.startsWith('remote||')) {
      patched.projectId = namespacedProjectId(satelliteId, patched.projectId);
    }
    if (patched.metadata && typeof patched.metadata === 'object') {
      const meta = { ...(patched.metadata as Record<string, unknown>) };
      if (typeof meta.agentId === 'string' && !meta.agentId.startsWith('remote||')) {
        meta.agentId = namespacedAgentId(satelliteId, meta.agentId);
      }
      if (typeof meta.projectId === 'string' && !meta.projectId.startsWith('remote||')) {
        meta.projectId = namespacedProjectId(satelliteId, meta.projectId);
      }
      if (typeof meta.groupProjectId === 'string' && !meta.groupProjectId.startsWith('remote||')) {
        meta.groupProjectId = `remote||${satelliteId}||${meta.groupProjectId}`;
      }
      patched.metadata = meta;
    }
    return patched;
  });
}

/** Namespace views inside an entire canvas state object (canvases + views). */
function namespaceCanvasData(
  satelliteId: string,
  data: { canvases: unknown[]; activeCanvasId: string; wireDefinitions?: unknown[]; zoneWireDefinitions?: unknown[] },
): { canvases: unknown[]; activeCanvasId: string; wireDefinitions?: unknown[]; zoneWireDefinitions?: unknown[] } {
  const canvases = (data.canvases as Array<{ views?: unknown[] } & Record<string, unknown>>).map((canvas) => {
    if (!canvas.views || !Array.isArray(canvas.views)) return canvas;
    return { ...canvas, views: namespaceCanvasViews(satelliteId, canvas.views) };
  });
  return { ...data, canvases };
}

/** Shared transformation; plugin matching also reads the current local plugin cache. */
function projectSnapshot(satelliteId: string, satelliteName: string, snapshot: SatelliteSnapshot) {
  // Map projects to RemoteProject
  const projects: RemoteProject[] = (snapshot.projects || []).map((p) => ({
    ...p,
    id: namespacedProjectId(satelliteId, p.id),
    path: '__remote__',
    remote: true as const,
    satelliteId,
    satelliteName,
  }));

  // Map agents with namespaced IDs
  const newAgents: Record<string, Agent> = {};
  const agents = snapshot.agents || {};
  for (const [_projectId, projectAgents] of Object.entries(agents)) {
    for (const agent of projectAgents as Agent[]) {
      const nsId = namespacedAgentId(satelliteId, agent.id);
      newAgents[nsId] = {
        ...agent,
        providerRecovery: isProviderRecovery(agent.providerRecovery) ? agent.providerRecovery : undefined,
        id: nsId,
        projectId: namespacedProjectId(satelliteId, agent.projectId),
        ...(agent.parentAgentId && { parentAgentId: namespacedParentId(satelliteId, agent.parentAgentId) }),
      };
    }
  }

  // That machine's Dispatcher chat (#3043), in no project: kept so its run state follows events,
  // for a computer following it as the lead (#3352). Project lists don't show it.
  const dispatcher = snapshot.dispatcher?.agent;
  if (dispatcher?.id) {
    const nsId = namespacedAgentId(satelliteId, dispatcher.id);
    newAgents[nsId] = { ...dispatcher, providerRecovery: isProviderRecovery(dispatcher.providerRecovery) ? dispatcher.providerRecovery : undefined, id: nsId, projectId: namespacedProjectId(satelliteId, dispatcher.projectId || DISPATCHER_PROJECT_ID) };
  }

  for (const [projectId, quicks] of Object.entries(snapshot.quickAgents ?? {})) {
    for (const quick of quicks as Array<Partial<Agent> & { detailedStatus?: AgentDetailedStatus }>) {
      if (!quick.id || !quick.detailedStatus?.terminalPrompt || quick.status !== 'running') continue;
      const id = namespacedAgentId(satelliteId, quick.id);
      newAgents[id] = { ...quick, id, kind: 'quick', status: 'running', name: quick.name || quick.id,
        color: quick.color || '', projectId: namespacedProjectId(satelliteId, projectId),
        ...(quick.parentAgentId && { parentAgentId: namespacedParentId(satelliteId, quick.parentAgentId) }),
      };
    }
  }

  // Compute plugin match state
  const pluginMatches = snapshot.plugins
    ? computePluginMatchState(snapshot.plugins)
    : [];

  // Namespace icon data URLs
  const newProjectIcons: Record<string, string> = {};
  if (snapshot.projectIcons) {
    for (const [projId, dataUrl] of Object.entries(snapshot.projectIcons)) {
      newProjectIcons[namespacedProjectId(satelliteId, projId)] = dataUrl;
    }
  }

  const newAgentIcons: Record<string, string> = {};
  if (snapshot.agentIcons) {
    for (const [agentId, dataUrl] of Object.entries(snapshot.agentIcons)) {
      newAgentIcons[namespacedAgentId(satelliteId, agentId)] = dataUrl;
    }
  }

  // Namespace canvas state by project ID, including agentId/projectId
  // fields within each canvas view so they match the namespaced IDs
  // used in remoteAgents.
  const newCanvasState: Record<string, { canvases: unknown[]; activeCanvasId: string; wireDefinitions?: unknown[]; zoneWireDefinitions?: unknown[] }> = {};
  if (snapshot.canvasState) {
    for (const [projId, cs] of Object.entries(snapshot.canvasState)) {
      const typed = cs as { canvases: Array<{ views?: unknown[] } & Record<string, unknown>>; activeCanvasId: string; wireDefinitions?: unknown[] };
      const namespacedCanvases = typed.canvases.map((canvas) => {
        if (!canvas.views || !Array.isArray(canvas.views)) return canvas;
        return {
          ...canvas,
          views: namespaceCanvasViews(satelliteId, canvas.views),
        };
      });
      newCanvasState[namespacedProjectId(satelliteId, projId)] = {
        ...typed,
        canvases: namespacedCanvases,
      };
    }
  }

  // Extract detailed statuses from agentsMeta (snapshot includes current status for running agents)
  const newDetailedStatuses: Record<string, AgentDetailedStatus> = {};
  for (const quicks of Object.values(snapshot.quickAgents ?? {})) {
    for (const quick of quicks as Array<{ id: string; detailedStatus?: AgentDetailedStatus }>) {
      if (quick.detailedStatus?.terminalPrompt) newDetailedStatuses[namespacedAgentId(satelliteId, quick.id)] = readTerminalPromptStatus(quick.detailedStatus);
    }
  }
  if (snapshot.agentsMeta) {
    const meta = snapshot.agentsMeta as Record<string, { detailedStatus?: AgentDetailedStatus | null }>;
    for (const [agentId, agentMeta] of Object.entries(meta)) {
      if (agentMeta.detailedStatus) {
        newDetailedStatuses[namespacedAgentId(satelliteId, agentId)] = readTerminalPromptStatus(agentMeta.detailedStatus);
      }
    }
  }

  return {
    satelliteProjects: { [satelliteId]: projects },
    remoteAgents: newAgents,
    remoteAgentDetailedStatus: newDetailedStatuses,
    pluginMatchState: { [satelliteId]: pluginMatches },
    remoteProjectIcons: newProjectIcons,
    remoteAgentIcons: newAgentIcons,
    remoteCanvasState: newCanvasState,
    remoteAppCanvasState: snapshot.appCanvasState ? { [satelliteId]: namespaceCanvasData(satelliteId, snapshot.appCanvasState) } : {},
    remoteGroupProjects: snapshot.groupProjects ? { [satelliteId]: snapshot.groupProjects } : {},
    remoteBulletinDigests: Object.fromEntries(Object.entries(snapshot.bulletinDigests ?? {}).map(([id, digest]) => [`${satelliteId}::${id}`, digest])),
    remoteGroupProjectMembers: Object.fromEntries(Object.entries(snapshot.groupProjectMembers ?? {}).map(([id, members]) => [`${satelliteId}::${id}`, members])),
  };
}

export const useRemoteProjectStore = create<RemoteProjectStoreState>((set, get) => ({
  satelliteProjects: {},
  remoteAgents: {},
  remoteAgentDetailedStatus: {},
  pluginMatchState: {},
  remoteProjectIcons: {},
  remoteAgentIcons: {},
  remoteCanvasState: {},
  remoteAppCanvasState: {},
  remoteGroupProjects: {},
  remoteBulletinDigests: {},
  remoteGroupProjectMembers: {},

  applySatelliteSnapshot: (satelliteId, satelliteName, snapshot) => {
    // A declaration belongs to this payload only; never remember it as a host capability.
    const marker = Object.getOwnPropertyDescriptor(snapshot, 'agentRunStateVersion');
    const currentRunStates = typeof marker?.value === 'number' && marker.value === 1;
    const projected = projectSnapshot(satelliteId, satelliteName, snapshot);
    const projects = projected.satelliteProjects[satelliteId];
    const newAgents = projected.remoteAgents;
    const newDetailedStatuses = projected.remoteAgentDetailedStatus;
    const pluginMatches = projected.pluginMatchState[satelliteId];
    const newProjectIcons = projected.remoteProjectIcons;
    const newAgentIcons = projected.remoteAgentIcons;
    const newCanvasState = projected.remoteCanvasState;

    // Merge into store (replace this satellite's data, keep others)
    set((state) => {
      // Single-pass cleanup: iterate all namespaced keys once to remove
      // entries belonging to this satellite, tracking running agents.
      const prefix = satellitePrefix(satelliteId);
      const filteredAgents = { ...state.remoteAgents };
      const filteredStatuses = { ...state.remoteAgentDetailedStatus };
      const filteredProjectIcons = { ...state.remoteProjectIcons };
      const filteredAgentIcons = { ...state.remoteAgentIcons };
      const runningAgentIds = new Set<string>();

      for (const key of Object.keys(filteredAgents)) {
        if (key.startsWith(prefix)) {
          if (filteredAgents[key].status === 'running') runningAgentIds.add(key);
          delete filteredAgents[key];
        }
      }
      for (const key of Object.keys(filteredStatuses)) {
        if (key.startsWith(prefix)) delete filteredStatuses[key];
      }
      for (const key of Object.keys(filteredProjectIcons)) {
        if (key.startsWith(prefix)) delete filteredProjectIcons[key];
      }
      for (const key of Object.keys(filteredAgentIcons)) {
        if (key.startsWith(prefix)) delete filteredAgentIcons[key];
      }

      // Legacy hosts can capture sleeping before a later wake and finish the build afterward.
      // Preserve their existing protection; only declared atomic frames replace run state outright.
      if (!currentRunStates) {
        for (const [nsId, agent] of Object.entries(newAgents)) {
          if (agent.status === 'sleeping' && runningAgentIds.has(nsId)) {
            newAgents[nsId] = { ...agent, status: 'running' };
          }
        }
      }

      return {
        satelliteProjects: {
          ...state.satelliteProjects,
          [satelliteId]: projects,
        },
        remoteAgents: {
          ...filteredAgents,
          ...newAgents,
        },
        remoteAgentDetailedStatus: {
          ...filteredStatuses,
          ...newDetailedStatuses,
        },
        pluginMatchState: {
          ...state.pluginMatchState,
          [satelliteId]: pluginMatches,
        },
        remoteProjectIcons: {
          ...filteredProjectIcons,
          ...newProjectIcons,
        },
        remoteAgentIcons: {
          ...filteredAgentIcons,
          ...newAgentIcons,
        },
        remoteCanvasState: {
          ...state.remoteCanvasState,
          ...newCanvasState,
        },
        remoteAppCanvasState: snapshot.appCanvasState
          ? { ...state.remoteAppCanvasState, [satelliteId]: namespaceCanvasData(satelliteId, snapshot.appCanvasState) }
          : state.remoteAppCanvasState,
        remoteGroupProjects: snapshot.groupProjects
          ? { ...state.remoteGroupProjects, [satelliteId]: snapshot.groupProjects }
          : state.remoteGroupProjects,
        remoteBulletinDigests: snapshot.bulletinDigests
          ? (() => {
              const updated = { ...state.remoteBulletinDigests };
              for (const [gpId, digest] of Object.entries(snapshot.bulletinDigests!)) {
                updated[`${satelliteId}::${gpId}`] = digest as unknown[];
              }
              return updated;
            })()
          : state.remoteBulletinDigests,
        remoteGroupProjectMembers: snapshot.groupProjectMembers
          ? (() => {
              const updated = { ...state.remoteGroupProjectMembers };
              for (const [gpId, members] of Object.entries(snapshot.groupProjectMembers!)) {
                updated[`${satelliteId}::${gpId}`] = members as Array<{ agentId: string; agentName: string; status: string }>;
              }
              return updated;
            })()
          : state.remoteGroupProjectMembers,
      };
    });
  },

  applyCachedSatelliteSnapshot: (satelliteId, satelliteName, previous, next, uncertain = 0) => {
    const before = projectSnapshot(satelliteId, satelliteName, previous);
    const after = projectSnapshot(satelliteId, satelliteName, next);
    const domains = {
      satelliteProjects: CachedDomain.Projects, remoteAgents: CachedDomain.Agents,
      remoteAgentDetailedStatus: CachedDomain.Details, pluginMatchState: CachedDomain.Plugins,
      remoteProjectIcons: CachedDomain.ProjectIcons, remoteAgentIcons: CachedDomain.AgentIcons,
      remoteCanvasState: CachedDomain.Canvas, remoteAppCanvasState: CachedDomain.AppCanvas,
      remoteGroupProjects: CachedDomain.Groups, remoteBulletinDigests: CachedDomain.Digests,
      remoteGroupProjectMembers: CachedDomain.Members,
    };
    let deferred = 0;
    set((state) => Object.fromEntries(Object.entries(domains).map(([field, domain]) => {
      const key = field as keyof typeof before;
      // These authoritative fields merge only supplied keys. Missing data can
      // mean an unavailable read; it is not a deletion or a known empty value.
      const partial = key === 'remoteCanvasState' || key === 'remoteAppCanvasState' || key === 'remoteGroupProjects'
        || key === 'remoteBulletinDigests' || key === 'remoteGroupProjectMembers';
      const baseline = partial ? Object.fromEntries(Object.keys(after[key]).filter((id) => Object.prototype.hasOwnProperty.call(before[key], id))
        .map((id) => [id, (before[key] as Record<string, unknown>)[id]])) : before[key];
      const result = reconcileCachedValue(state[key], baseline, after[key], !!(uncertain & domain));
      if (result.deferred) deferred |= domain;
      return [field, result.value];
    })));
    return deferred;
  },

  removeSatellite: (satelliteId) => {
    set((state) => {
      const prefix = satellitePrefix(satelliteId);
      const compositePrefix = `${satelliteId}::`;

      // Build filtered copies — single pass per map
      const newAgents = { ...state.remoteAgents };
      const newStatuses = { ...state.remoteAgentDetailedStatus };
      const newProjectIcons = { ...state.remoteProjectIcons };
      const newAgentIcons = { ...state.remoteAgentIcons };
      const newCanvasState = { ...state.remoteCanvasState };
      const newBulletinDigests = { ...state.remoteBulletinDigests };
      const newGroupProjectMembers = { ...state.remoteGroupProjectMembers };

      for (const key of Object.keys(newAgents)) {
        if (key.startsWith(prefix)) { delete newAgents[key]; delete newStatuses[key]; }
      }
      for (const key of Object.keys(newProjectIcons)) {
        if (key.startsWith(prefix)) delete newProjectIcons[key];
      }
      for (const key of Object.keys(newAgentIcons)) {
        if (key.startsWith(prefix)) delete newAgentIcons[key];
      }
      for (const key of Object.keys(newCanvasState)) {
        if (key.startsWith(prefix)) delete newCanvasState[key];
      }
      for (const key of Object.keys(newBulletinDigests)) {
        if (key.startsWith(compositePrefix)) delete newBulletinDigests[key];
      }
      for (const key of Object.keys(newGroupProjectMembers)) {
        if (key.startsWith(compositePrefix)) delete newGroupProjectMembers[key];
      }

      const newProjects = { ...state.satelliteProjects };
      delete newProjects[satelliteId];
      const newPluginMatch = { ...state.pluginMatchState };
      delete newPluginMatch[satelliteId];
      const newAppCanvasState = { ...state.remoteAppCanvasState };
      delete newAppCanvasState[satelliteId];
      const newGroupProjects = { ...state.remoteGroupProjects };
      delete newGroupProjects[satelliteId];

      return {
        satelliteProjects: newProjects,
        remoteAgents: newAgents,
        remoteAgentDetailedStatus: newStatuses,
        pluginMatchState: newPluginMatch,
        remoteProjectIcons: newProjectIcons,
        remoteAgentIcons: newAgentIcons,
        remoteCanvasState: newCanvasState,
        remoteAppCanvasState: newAppCanvasState,
        remoteGroupProjects: newGroupProjects,
        remoteBulletinDigests: newBulletinDigests,
        remoteGroupProjectMembers: newGroupProjectMembers,
      };
    });
  },

  updateRemoteAgentStatus: (satelliteId, agentId, status) => {
    remoteProjectionMutated(satelliteId, CachedDomain.Details);
    const nsId = namespacedAgentId(satelliteId, agentId);
    set((state) => ({
      remoteAgentDetailedStatus: {
        ...state.remoteAgentDetailedStatus,
        [nsId]: readTerminalPromptStatus(status),
      },
    }));
  },

  updateRemoteAgentRunState: (satelliteId, agentId, status) => {
    remoteProjectionMutated(satelliteId, CachedDomain.Agents);
    const clearDetailed = status === 'sleeping' || status === 'error';
    if (clearDetailed) remoteProjectionMutated(satelliteId, CachedDomain.Details);
    const nsId = namespacedAgentId(satelliteId, agentId);
    set((state) => {
      const agent = state.remoteAgents[nsId];
      if (!agent) return state;
      const nextAgents = {
        ...state.remoteAgents,
        [nsId]: { ...agent, status },
      };
      if (clearDetailed && nsId in state.remoteAgentDetailedStatus) {
        const { [nsId]: _removed, ...restStatuses } = state.remoteAgentDetailedStatus;
        return { remoteAgents: nextAgents, remoteAgentDetailedStatus: restStatuses };
      }
      return { remoteAgents: nextAgents };
    });
  },

  clearRemotePermissionStatuses: (satelliteId) => {
    const prefix = satellitePrefix(satelliteId);
    set((state) => {
      let changed = false;
      const nextStatuses: Record<string, AgentDetailedStatus> = {};
      for (const [id, detail] of Object.entries(state.remoteAgentDetailedStatus)) {
        if (id.startsWith(prefix) && detail.state === 'needs_permission' && !isQuestionStatus(detail)) {
          changed = true;
          continue;
        }
        nextStatuses[id] = detail;
      }
      return changed ? { remoteAgentDetailedStatus: nextStatuses } : state;
    });
  },

  clearRemotePermissionStatusForAgent: (satelliteId, agentId) => {
    const nsId = namespacedAgentId(satelliteId, agentId);
    set((state) => {
      const detail = state.remoteAgentDetailedStatus[nsId];
      if (!detail || detail.state !== 'needs_permission' || isQuestionStatus(detail)) return state;
      const { [nsId]: _removed, ...rest } = state.remoteAgentDetailedStatus;
      return { remoteAgentDetailedStatus: rest };
    });
  },

  upsertRemoteAgent: (satelliteId, agent) => {
    remoteProjectionMutated(satelliteId, CachedDomain.Agents);
    const nsId = namespacedAgentId(satelliteId, agent.id);
    set((state) => {
      const existing = state.remoteAgents[nsId];
      if (existing) {
        // Update existing agent's run state
        return {
          remoteAgents: {
            ...state.remoteAgents,
            [nsId]: { ...existing, status: agent.status || existing.status },
          },
        };
      }
      // Add new agent — namespace its projectId
      const nsProjId = agent.projectId
        ? namespacedProjectId(satelliteId, agent.projectId)
        : '';
      const newAgent: Agent = {
        id: nsId,
        projectId: nsProjId,
        name: agent.name || agent.id,
        kind: agent.kind || 'quick',
        status: agent.status || 'running',
        color: agent.color || '',
        mission: agent.mission,
        model: agent.model,
        orchestrator: agent.orchestrator,
        freeAgentMode: agent.freeAgentMode,
        parentAgentId: namespacedParentId(satelliteId, agent.parentAgentId),
        ...(agent.parentProjectPath && { parentProjectPath: agent.parentProjectPath }),
      };
      return {
        remoteAgents: {
          ...state.remoteAgents,
          [nsId]: newAgent,
        },
      };
    });
  },

  removeRemoteAgent: (satelliteId, agentId) => {
    remoteProjectionMutated(satelliteId, CachedDomain.Agents | CachedDomain.Details);
    const nsId = namespacedAgentId(satelliteId, agentId);
    set((state) => {
      const newAgents = { ...state.remoteAgents };
      delete newAgents[nsId];
      const newStatuses = { ...state.remoteAgentDetailedStatus };
      delete newStatuses[nsId];
      return {
        remoteAgents: newAgents,
        remoteAgentDetailedStatus: newStatuses,
      };
    });
  },

  updateRemoteCanvasState: (nsProjId, canvasData) => {
    const satellite = parseNamespacedId(nsProjId)?.satelliteId;
    if (satellite) remoteProjectionMutated(satellite, CachedDomain.Canvas);
    set((state) => ({
      remoteCanvasState: {
        ...state.remoteCanvasState,
        [nsProjId]: canvasData,
      },
    }));
  },

  updateRemoteAppCanvasState: (satelliteId, canvasData) => {
    remoteProjectionMutated(satelliteId, CachedDomain.AppCanvas);
    set((state) => ({
      remoteAppCanvasState: {
        ...state.remoteAppCanvasState,
        [satelliteId]: canvasData,
      },
    }));
  },

  updateRemoteGroupProject: (satelliteId, action, project) => {
    remoteProjectionMutated(satelliteId, CachedDomain.Groups);
    set((state) => {
      const prev = state.remoteGroupProjects[satelliteId] || [];
      const gp = project as { id: string };
      let next: unknown[];
      if (action === 'created') {
        next = [...prev, project];
      } else if (action === 'updated') {
        const idx = prev.findIndex((p: any) => p.id === gp.id);
        next = idx >= 0
          ? [...prev.slice(0, idx), project, ...prev.slice(idx + 1)]
          : [...prev, project];
      } else if (action === 'deleted') {
        next = prev.filter((p: any) => p.id !== gp.id);
      } else {
        next = prev;
      }
      return {
        remoteGroupProjects: { ...state.remoteGroupProjects, [satelliteId]: next },
      };
    });
  },

  addRemoteBulletinMessage: (satelliteId, projectId, _message) => {
    remoteProjectionMutated(satelliteId, CachedDomain.Digests);
    // A new message was posted — invalidate the cached digest so UI re-fetches
    const key = `${satelliteId}::${projectId}`;
    set((state) => {
      const newDigests = { ...state.remoteBulletinDigests };
      delete newDigests[key]; // Force re-fetch
      return { remoteBulletinDigests: newDigests };
    });
  },

  setRemoteGroupProjects: (satelliteId, projects) => {
    remoteProjectionMutated(satelliteId, CachedDomain.Groups);
    set((state) => ({
      remoteGroupProjects: { ...state.remoteGroupProjects, [satelliteId]: projects },
    }));
  },

  getAllRemoteProjects: () => {
    const state = get();
    return Object.values(state.satelliteProjects).flat();
  },
}));
