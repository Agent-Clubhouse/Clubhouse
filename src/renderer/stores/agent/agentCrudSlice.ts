import { Agent, DurableAgentConfig } from '../../../shared/types';
import { isDisposedAgent } from '../../../shared/agent-helpers';
import { AgentCrudSlice, AgentState, GetAgentState, SetAgentState } from './types';
import { isCreatingPlaceholderId, markFoundRunning, omitRecordKeys, patchAgent, removeAgentsFromState } from './agentUtils';
import { clearPendingQuickDeleteFallback } from './agentLifecycleSlice';
import { parentLinkFields } from './parentLink';

/** A loaded durable agent's status: creating or failed while its creation is unfinished (#2226), else asleep. */
function creationStatus(config: DurableAgentConfig): Pick<Agent, 'status' | 'errorMessage' | 'creationFailed'> {
  if (config.creation?.state === 'creating') return { status: 'creating', creationFailed: undefined };
  if (config.creation?.state === 'failed') return { status: 'error', errorMessage: config.creation.reason, creationFailed: true };
  return { status: 'sleeping', creationFailed: undefined };
}

/** A durable agent as loaded from its config, asleep unless its creation is unfinished. */
export function durableAgentFromConfig(projectId: string, config: DurableAgentConfig): Agent {
  return {
    id: config.id,
    projectId,
    name: config.name,
    kind: 'durable',
    ...creationStatus(config),
    color: config.color,
    icon: config.icon,
    emoji: config.emoji,
    worktreePath: config.worktreePath,
    branch: config.branch,
    model: config.model,
    orchestrator: config.orchestrator,
    freeAgentMode: config.freeAgentMode,
    access: config.access,
    mcpIds: config.mcpIds,
    lastSleep: config.lastSleep,
    ...parentLinkFields(config),
  };
}

function refreshCreation(agent: Agent, config: DurableAgentConfig): Agent {
  // A stale creating snapshot must not undo readiness or a session that started meanwhile.
  if (agent.status !== 'creating' && !agent.creationFailed) return agent;
  const updated = {
    ...agent,
    ...creationStatus(config),
    errorMessage: config.creation?.state === 'failed' ? config.creation.reason : undefined,
    worktreePath: config.worktreePath,
    branch: config.branch,
  };
  return updated.status === agent.status && updated.creationFailed === agent.creationFailed
    && updated.errorMessage === agent.errorMessage && updated.worktreePath === agent.worktreePath
    && updated.branch === agent.branch ? agent : updated;
}

/** Reconcile only the window and request that made this record, never another same-name agent. */
export function replaceCreatingPlaceholder(state: AgentState, projectId: string, config: DurableAgentConfig): Partial<AgentState> | AgentState {
  const id = config.creation?.requestId;
  const placeholder = id ? state.agents[id] : undefined;
  if (!id || !isCreatingPlaceholderId(id) || placeholder?.projectId !== projectId) return state;
  const base = removeAgentsFromState(state, [id]);
  return {
    ...base,
    agents: { ...(base.agents ?? state.agents), [config.id]: state.agents[config.id] ?? durableAgentFromConfig(projectId, config) },
    activeAgentId: state.activeAgentId === id ? config.id : state.activeAgentId,
    projectActiveAgent: state.projectActiveAgent[projectId] === id
      ? { ...state.projectActiveAgent, [projectId]: config.id }
      : base.projectActiveAgent ?? state.projectActiveAgent,
  };
}

/** How long a project's first rows wait for the other projects still being read. */
const FIRST_ROWS_WAIT_MS = 50;

/** One project's agents as read from disk, not in the store yet. */
interface ReadAgents {
  projectId: string;
  /** Every record, disposed helpers included. */
  all: DurableAgentConfig[];
  /** The ones that get a row. */
  shown: DurableAgentConfig[];
}

export function createCrudSlice(set: SetAgentState, get: GetAgentState): AgentCrudSlice {
  /** Projects whose live agents this window has already read. */
  const reconciledProjects = new Set<string>();
  /** Projects whose rows this window has had: a reload of one isn't "loading". */
  const listedProjects = new Set<string>();
  const doneLoading = (s: Pick<AgentCrudSlice, 'loadingAgentLists'>, projectIds: string[]) => (
    { loadingAgentLists: omitRecordKeys(s.loadingAgentLists, new Set(projectIds)) }
  );
  /** Each project's first load, for `whenDurableAgentsLoaded`. */
  const firstLoads = new Map<string, { loaded: Promise<void>; settle: () => void }>();
  const firstLoadOf = (projectId: string) => {
    let entry = firstLoads.get(projectId);
    if (!entry) {
      let settle!: () => void;
      const loaded = new Promise<void>((resolve) => { settle = resolve; });
      entry = { loaded, settle };
      firstLoads.set(projectId, entry);
    }
    return entry;
  };

  /** Puts what was read into the store, in one update however many projects it covers. */
  const showAgents = async (reads: ReadAgents[], firstLoad: boolean) => {
    // Durable agents load as 'sleeping' (below), but their PTY/headless/structured
    // sessions outlive the renderer window. Ask main which are live before the
    // rows appear, so a running agent never shows as asleep first (#4460).
    let runningIds: string[] = [];
    try {
      // Main refuses the whole question over one bad id, and one project's
      // hand-edited record must not cost the others their status.
      const ids = reads.flatMap((read) => read.shown.map((config) => config.id)).filter((id) => typeof id === 'string' && id !== '');
      // Spread here, so an answer that isn't a list fails inside the try.
      runningIds = [...await window.clubhouse.agent.getRunningStatuses(ids)];
      for (const { projectId } of reads) reconciledProjects.add(projectId);
    } catch {
      // telemetry-exempt: status self-corrects on the next poll tick or hook event
    }

    const agents = { ...get().agents };
    for (const { projectId, all, shown } of reads) {
      // Disposed helpers (#2224) and isolated Dispatcher controller helpers (#4749) never appear in regular agent lists, canvas, or command palette.
      for (const config of all) {
        if ((isDisposedAgent(config) || config.controllerHelper) && agents[config.id]?.kind === 'durable') delete agents[config.id];
      }

      for (const config of shown) {
        if (!agents[config.id]) {
          agents[config.id] = durableAgentFromConfig(projectId, config);
        } else {
          // Always update projectId — the same agents.json may be loaded
          // under a different project store ID when a project is re-added
          // or when multiple store entries share the same path. Distinct
          // project directories never share an ID: the main process
          // reassigns a durable ID already loaded by another project.
          // Re-hydrate `model` too: agents.json is the source of truth for it,
          // and a store entry that lost the value (e.g. rebuilt on spawn) would
          // otherwise stay stale for the lifetime of the window.
          // The parent link (#2224) is config-only, so it follows agents.json too.
          agents[config.id] = {
            ...agents[config.id], projectId, model: config.model, lastSleep: agents[config.id].lastSleep ?? config.lastSleep,
            ...parentLinkFields(config),
          };
          // An unfinished creation (#2226) is ground truth for status; a finished
          // one moves an agent still shown as creating or failed to asleep, and
          // drops the failed mark.
          agents[config.id] = refreshCreation(agents[config.id], config);
        }
      }
    }

    // Upgrade 'sleeping' → 'running' for any agent main reports as live
    // (mirrors the remote-agent reconciliation in remoteProjectStore). Upgrade
    // only — downgrades are left to the stale-status tick and hook events.
    for (const id of runningIds) {
      const agent = agents[id];
      if (agent && agent.status === 'sleeping') {
        agents[id] = { ...agent, status: 'running' };
        // Running before this window first read the project: found, not started.
        if (firstLoad) markFoundRunning(agents[id]);
      }
    }

    // The rows and the end of "loading" arrive together.
    const projectIds = reads.map((read) => read.projectId);
    for (const projectId of projectIds) listedProjects.add(projectId);
    set((s) => ({ agents, ...doneLoading(s, projectIds) }));
  };

  // Start-up reads every project at once. Shown one by one, each project redrew the
  // window; first loads that end close together are shown together instead.
  /** First loads still being read. */
  let firstReads = 0;
  let group: { reads: ReadAgents[]; shown: Promise<void>; show: () => void; timer: ReturnType<typeof setTimeout> } | null = null;
  const firstReadEnded = () => {
    firstReads--;
    if (firstReads === 0) group?.show();
  };
  const showWithOtherFirstLoads = (read: ReadAgents): Promise<void> => {
    if (!group) {
      const reads: ReadAgents[] = [];
      let show!: () => void;
      const shown = new Promise<void>((resolve, reject) => {
        show = () => {
          clearTimeout(group?.timer);
          group = null;
          showAgents(reads, true).then(resolve, reject);
        };
      });
      // One slow project, such as a folder on a network drive, doesn't hold up the rest.
      group = { reads, shown, show, timer: setTimeout(show, FIRST_ROWS_WAIT_MS) };
    }
    group.reads.push(read);
    const { shown } = group;
    firstReadEnded();
    return shown;
  };

  const slice: AgentCrudSlice = {
    agents: {},
    loadingAgentLists: {},

    removeAgent: (id) => {
      clearPendingQuickDeleteFallback(id);
      set((s) => removeAgentsFromState(s, [id]));
    },

    renameAgent: async (id, newName, projectPath) => {
      await window.clubhouse.agent.renameDurable(projectPath, id, newName);
      set(patchAgent(id, { name: newName }));
    },

    updateAgent: async (id, updates, projectPath) => {
      await window.clubhouse.agent.updateDurable(projectPath, id, updates);
      set((s) => {
        const agent = s.agents[id];
        if (!agent) return s;
        const patched = { ...agent };
        if (updates.name !== undefined) patched.name = updates.name;
        if (updates.color !== undefined) patched.color = updates.color;
        if (updates.icon !== undefined) {
          patched.icon = updates.icon === null ? undefined : updates.icon;
        }
        if (updates.emoji !== undefined) {
          patched.emoji = updates.emoji === null ? undefined : updates.emoji;
          // Emoji and image icon are mutually exclusive
          if (patched.emoji) {
            patched.icon = undefined;
          }
        }
        return { agents: { ...s.agents, [id]: patched } };
      });
    },

    reorderAgents: async (projectPath, orderedIds) => {
      await window.clubhouse.agent.reorderDurable(projectPath, orderedIds);
      set((s) => {
        const newAgents: Record<string, Agent> = {};
        for (const id of orderedIds) {
          if (s.agents[id]) newAgents[id] = s.agents[id];
        }
        for (const [id, agent] of Object.entries(s.agents)) {
          if (!newAgents[id]) newAgents[id] = agent;
        }
        return { agents: newAgents };
      });
    },

    loadDurableAgents: async (projectId, projectPath) => {
      const firstLoad = !reconciledProjects.has(projectId);
      if (firstLoad) firstReads++;
      let read: ReadAgents;
      try {
        const all: DurableAgentConfig[] = await window.clubhouse.agent.listDurable(projectPath, { briefDisposed: true });
        for (const config of all) {
          if (config.creation?.requestId) set((s) => replaceCreatingPlaceholder(s, projectId, config));
        }
        read = { projectId, all, shown: all.filter((config) => !isDisposedAgent(config) && !config.controllerHelper) };
      } catch (err) {
        if (firstLoad) firstReadEnded();
        throw err;
      }
      await (firstLoad ? showWithOtherFirstLoads(read) : showAgents([read], false));

      // Load icons for agents that have them (in parallel)
      const { agents } = get();
      await Promise.all(
        read.shown
          .filter((config) => config.icon && agents[config.id])
          .map((config) => get().loadAgentIcon(agents[config.id])),
      );
    },

    syncDurableDisplay: async (projectPath) => {
      const configs: DurableAgentConfig[] = await window.clubhouse.agent.listDurable(projectPath, { briefDisposed: true });
      const iconChanged: Agent[] = [];
      set((s) => {
        let agents = s.agents;
        let agentIcons = s.agentIcons;
        for (const config of configs) {
          const agent = s.agents[config.id];
          if (!agent || agent.kind !== 'durable' || isDisposedAgent(config)) continue;
          const refreshed = refreshCreation(agent, config);
          if (refreshed === agent && agent.name === config.name && agent.color === config.color && agent.emoji === config.emoji && agent.icon === config.icon) continue;
          const patched = { ...refreshed, name: config.name, color: config.color, emoji: config.emoji, icon: config.icon };
          if (agents === s.agents) agents = { ...s.agents };
          agents[config.id] = patched;
          if (agent.icon !== config.icon) {
            iconChanged.push(patched);
            if (agentIcons === s.agentIcons) agentIcons = { ...s.agentIcons };
            delete agentIcons[config.id];
          }
        }
        return agents === s.agents ? s : { agents, agentIcons };
      });
      await Promise.all(iconChanged.map((agent) => get().loadAgentIcon(agent)));
    },

    syncDurableMembership: async (projectId, projectPath) => {
      // Only agents already shown before the read can be dropped: one added while
      // it was in flight (an in-app create) may be missing from a stale listing.
      const before = new Set(Object.keys(get().agents));
      const configs: DurableAgentConfig[] = await window.clubhouse.agent.listDurable(projectPath, { briefDisposed: true });
      const live = new Map(configs.filter((config) => !isDisposedAgent(config)).map((config) => [config.id, config]));
      for (const config of live.values()) {
        if (config.creation?.requestId) set((s) => replaceCreatingPlaceholder(s, projectId, config));
      }
      const added: Agent[] = [];
      let removed: string[] = [];
      set((s) => {
        removed = Object.values(s.agents)
          .filter((agent) => agent.kind === 'durable' && agent.projectId === projectId)
          // Only this window's placeholder (under a temporary id) outlives a listing
          // without it: its creation flow removes it. A real id main no longer lists
          // is gone, even one still shown as creating: its creation rolled back (#3246).
          .filter((agent) => before.has(agent.id) && !live.has(agent.id) && !isCreatingPlaceholderId(agent.id))
          .map((agent) => agent.id);
        // A membership change doesn't prove that a quick run exited. In particular,
        // removing only the parent's listing leaves its checkout and quick runs alone.
        const deleted = new Set(removed);
        const detached: Agent[] = [];
        for (const child of Object.values(s.agents)) {
          if (child.kind !== 'quick' || child.projectId !== projectId || !child.parentAgentId || !deleted.has(child.parentAgentId)) continue;
          if (child.status === 'running' || child.status === 'spawning' || child.status === 'waking') detached.push(child);
          else removed.push(child.id);
        }
        const base = removeAgentsFromState(s, removed);
        let agents = base.agents ?? s.agents;
        for (const child of detached) agents[child.id] = { ...child, ...parentLinkFields(undefined) };
        let changed = false;
        for (const config of live.values()) {
          if (agents[config.id]) {
            const refreshed = refreshCreation(agents[config.id], config);
            if (refreshed !== agents[config.id]) {
              agents = { ...agents, [config.id]: refreshed };
              changed = true;
            }
            continue;
          }
          const agent = durableAgentFromConfig(projectId, config);
          added.push(agent);
          agents = { ...agents, [config.id]: agent };
        }
        if (removed.length === 0 && added.length === 0 && !changed) return s;
        return { ...base, agents };
      });
      if (added.length === 0) return;
      // One started right after it was created (e.g. by the Dispatcher) shows as running.
      try {
        const runningIds: string[] = await window.clubhouse.agent.getRunningStatuses(added.map((agent) => agent.id));
        if (runningIds.length > 0) {
          set((s) => {
            const next = { ...s.agents };
            for (const id of runningIds) {
              if (next[id]?.status === 'sleeping') next[id] = { ...next[id], status: 'running' };
            }
            return { agents: next };
          });
        }
      } catch {
        // telemetry-exempt: status self-corrects on the next poll tick or hook event
      }
      await Promise.all(added.filter((agent) => agent.icon).map((agent) => get().loadAgentIcon(agent)));
    },

    whenDurableAgentsLoaded: (projectId, projectPath) => {
      // The caller that starts a load reports its failure; this one only joins it.
      if (!firstLoads.has(projectId)) void get().loadDurableAgents(projectId, projectPath).catch(() => {});
      return firstLoads.get(projectId)?.loaded ?? Promise.resolve();
    },
  };
  const load = slice.loadDurableAgents;
  slice.loadDurableAgents = (projectId, projectPath) => {
    const { settle } = firstLoadOf(projectId);
    if (!listedProjects.has(projectId)) set((s) => ({ loadingAgentLists: { ...s.loadingAgentLists, [projectId]: true } }));
    return load(projectId, projectPath).finally(() => {
      settle();
      // A load that failed before it had rows.
      set((s) => (s.loadingAgentLists[projectId] ? doneLoading(s, [projectId]) : s));
    });
  };
  return slice;
}
