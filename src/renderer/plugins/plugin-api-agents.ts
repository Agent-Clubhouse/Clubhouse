import type {
  PluginContext,
  PluginManifest,
  AgentsAPI,
  AgentInfo,
  CompletedQuickAgentInfo,
  PluginAgentDetailedStatus,
  PluginOrchestratorInfo,
  ModelOption,
  Disposable,
} from '../../shared/plugin-types';
import { pickFields } from '../../shared/records';
import type { SessionSummary, SessionTranscriptPage } from '../../shared/session-types';
import { ACCESS_LEVELS, isAccessLevel, type AccessLevel } from '../../shared/agent-access';
import { hasPermission, requirePermission } from './plugin-api-shared';
import { rejectRemovedPluginFeature } from './plugin-api-removed';
import { useAgentStore } from '../stores/agentStore';
import { getAgentStatus, onChatStatusChange } from '../features/agents/agent-status-store';
import { useProjectStore } from '../stores/projectStore';
import { useQuickAgentStore } from '../stores/quickAgentStore';
import { useOrchestratorStore } from '../stores/orchestratorStore';
import { useRemoteProjectStore, parseNamespacedId } from '../stores/remoteProjectStore';
import { useAnnexClientStore } from '../stores/annexClientStore';

const storeBacked = new WeakSet<AgentsAPI>();

/**
 * A built-in view can reuse its own project-scoped list across status-only
 * notifications. The public list() still returns a fresh copy on every call.
 * Other implementations can change independently of the two stores.
 */
export function createAgentListReader(api: AgentsAPI): () => readonly AgentInfo[] {
  if (!storeBacked.has(api)) return () => api.list().slice();
  let cached: { local: object; remote: object; list: AgentInfo[] } | undefined;
  return () => {
    const local = useAgentStore.getState().agents;
    const remote = useRemoteProjectStore.getState().remoteAgents;
    if (!cached || cached.local !== local || cached.remote !== remote) {
      cached = { local, remote, list: api.list() };
    }
    return cached.list;
  };
}

export function createAgentsAPI(ctx: PluginContext, manifest?: PluginManifest): AgentsAPI {
  // A local agent's sessions live under its own project. App-scope plugins
  // (such as Canvas) have no ctx.projectPath, so fall back to that project.
  const sessionProjectPath = (agentId: string): string | undefined => {
    if (ctx.projectPath) return ctx.projectPath;
    const projectId = useAgentStore.getState().agents[agentId]?.projectId;
    return projectId ? useProjectStore.getState().projects.find((p) => p.id === projectId)?.path : undefined;
  };

  /**
   * Reads an agent's sessions from the paired computer it runs on, or from its
   * project here. Answers `none` when it has no project or the read fails.
   */
  async function readSessions<T>(
    agentId: string,
    none: T,
    readRemote: (satelliteId: string, hostAgentId: string, hostProjectId: string, orchestrator?: string) => Promise<unknown>,
    readLocal: (projectPath: string, orchestrator?: string) => Promise<unknown>,
  ): Promise<T> {
    const remoteParts = parseNamespacedId(agentId);
    try {
      if (remoteParts) {
        const agent = useRemoteProjectStore.getState().remoteAgents[agentId];
        const hostProjectId = agent?.projectId ? parseNamespacedId(agent.projectId)?.agentId || '' : '';
        return await readRemote(remoteParts.satelliteId, remoteParts.agentId, hostProjectId, agent?.orchestrator) as T;
      }
      const projectPath = sessionProjectPath(agentId);
      if (!projectPath) return none;
      return await readLocal(projectPath, useAgentStore.getState().agents[agentId]?.orchestrator) as T;
    } catch { // telemetry-exempt: optional plugin API read; the plugin gets the empty value.
      return none;
    }
  }

  /** The project a new agent starts in: the one asked for, or the plugin's own. */
  function startProject(method: string, requestedId: string | undefined): { projectId: string; projectPath: string } {
    if (requestedId) {
      const project = useProjectStore.getState().projects.find((p) => p.id === requestedId);
      if (!project) throw new Error(`Project not found: ${requestedId}`);
      if (project.id && project.path) return { projectId: project.id, projectPath: project.path };
    } else if (ctx.projectId && ctx.projectPath) {
      return { projectId: ctx.projectId, projectPath: ctx.projectPath };
    }
    throw new Error(`${method} requires a project context`);
  }

  const requireFreeAgent = (purpose: string) => requirePermission(ctx.pluginId, manifest, 'agents.free-agent-mode', purpose);

  /** Every agent, here and on paired computers. */
  const allAgents = () => ({ ...useAgentStore.getState().agents, ...useRemoteProjectStore.getState().remoteAgents });

  const api: AgentsAPI = {
    list(): AgentInfo[] {
      return Object.values(allAgents())
        .filter((a) => !ctx.projectId || a.projectId === ctx.projectId)
        .map((a) => pickFields(a, [
          'id', 'name', 'kind', 'status', 'color', 'icon', 'exitCode', 'mission', 'projectId', 'branch', 'worktreePath',
          'model', 'parentAgentId', 'orchestrator', 'freeAgentMode', 'pluginMetadata', 'mcpIds',
        ]));
    },

    async createDurable(options: {
      projectId?: string;
      name: string;
      color: string;
      model?: string;
      useWorktree?: boolean;
      orchestrator?: string;
      freeAgentMode?: boolean;
      access?: AccessLevel;
      mcpIds?: string[];
      /** @deprecated Structured mode was removed; ignored. */
      structuredMode?: boolean;
      /** @deprecated Personas were retired; ignored. */
      persona?: string;
    }): Promise<string> {
      if (options.access !== undefined && !isAccessLevel(options.access)) {
        throw new Error(`agents.createDurable: access must be one of ${ACCESS_LEVELS.join(', ')}`);
      }
      if (options.freeAgentMode) requireFreeAgent(' to use freeAgentMode');
      const elevated = hasPermission(manifest, 'agents.free-agent-mode');
      if (options.access !== undefined && ACCESS_LEVELS.indexOf(options.access) > ACCESS_LEVELS.indexOf('ask')) {
        requireFreeAgent(` to start an agent at ${options.access}`);
      }
      if (options.structuredMode !== undefined) {
        console.warn(`[plugin:${ctx.pluginId}] agents.createDurable: 'structuredMode' is deprecated and ignored (structured mode was removed).`);
      }
      if (options.persona !== undefined) {
        console.warn(`[plugin:${ctx.pluginId}] agents.createDurable: 'persona' is deprecated and ignored (personas were retired).`);
      }

      const { projectId, projectPath } = startProject('createDurable', options.projectId);

      // Without the permission a plugin's agent never starts above Ask first, whatever the Default access (#2761).
      const access: AccessLevel | boolean | undefined = options.access ?? (elevated ? options.freeAgentMode : 'ask');
      const model = options.model && options.model !== 'default' ? options.model : undefined;
      const config = await window.clubhouse.agent.createDurable(
        projectPath, options.name, options.color, model, options.useWorktree ?? false, options.orchestrator,
        access, options.mcpIds,
      );
      const agentId = await useAgentStore.getState().spawnDurableAgent(projectId, projectPath, config, false);
      // The pop-out owns a follower store. Refresh the leader after local creation
      // so its next canvas broadcast includes the newly created durable agent.
      if (window.clubhouse.window.isPopout?.()) {
        window.clubhouse.window.requestDurableReload(projectId);
      }
      return agentId;
    },

    async runQuick(mission: string, options?: { model?: string; systemPrompt?: string; projectId?: string; orchestrator?: string; freeAgentMode?: boolean; metadata?: Record<string, string> }): Promise<string> {
      if (options?.freeAgentMode) requireFreeAgent(' to use freeAgentMode');
      const { projectId, projectPath } = startProject('runQuick', options?.projectId);
      return useAgentStore.getState().spawnQuickAgent(
        projectId,
        projectPath,
        mission,
        options?.model,
        undefined, // parentAgentId
        options?.orchestrator,
        options?.freeAgentMode,
        options?.metadata,
      );
    },

    async kill(agentId: string): Promise<void> {
      const remoteParts = parseNamespacedId(agentId);
      if (remoteParts) {
        await useAnnexClientStore.getState().sendAgentKill(remoteParts.satelliteId, remoteParts.agentId);
        return;
      }
      const agent = useAgentStore.getState().agents[agentId];
      if (!agent) return;
      const project = useProjectStore.getState().projects.find((p) => p.id === agent.projectId);
      await useAgentStore.getState().killAgent(agentId, project?.path);
    },

    async resume(agentId: string, options?: { mission?: string }): Promise<void> {
      // Check remote agents first
      const remoteParts = parseNamespacedId(agentId);
      if (remoteParts) {
        await useAnnexClientStore.getState().sendAgentWake(
          remoteParts.satelliteId,
          remoteParts.agentId,
          options?.mission ? { mission: options.mission } : undefined,
        );
        return;
      }

      const agent = useAgentStore.getState().agents[agentId];
      if (!agent || agent.kind !== 'durable') {
        throw new Error('Can only resume durable agents');
      }
      const project = useProjectStore.getState().projects.find((p) => p.id === agent.projectId);
      if (!project) throw new Error('Project not found for agent');
      const config = await window.clubhouse.agent.getDurableConfig(project.path, agentId, true);
      if (!config) throw new Error('Durable config not found for agent');
      await useAgentStore.getState().spawnDurableAgent(project.id, project.path, config, false, options?.mission);
    },

    listCompleted(projectId?: string): CompletedQuickAgentInfo[] {
      const pid = projectId || ctx.projectId;
      if (!pid) return [];
      const records = useQuickAgentStore.getState().completedAgents[pid] || [];
      return records.map((record) => pickFields(record, [
        'id', 'projectId', 'name', 'mission', 'summary', 'filesModified', 'exitCode', 'completedAt', 'parentAgentId', 'pluginMetadata',
      ]));
    },

    dismissCompleted(projectId: string, agentId: string): void {
      useQuickAgentStore.getState().dismissCompleted(projectId, agentId);
    },

    getDetailedStatus(agentId: string): PluginAgentDetailedStatus | null {
      // Chat agents report their chat session's state, as the chat header does (#2208).
      const status = getAgentStatus(agentId)
        || useRemoteProjectStore.getState().remoteAgentDetailedStatus[agentId];
      return status ? pickFields(status, ['state', 'message', 'toolName']) : null;
    },

    async getModelOptions(projectId?: string, orchestrator?: string): Promise<ModelOption[]> {
      const DEFAULT_OPTIONS: ModelOption[] = [
        { id: 'default', label: 'Default' },
        { id: 'opus', label: 'Opus' },
        { id: 'sonnet', label: 'Sonnet' },
        { id: 'haiku', label: 'Haiku' },
      ];
      const pid = projectId || ctx.projectId;
      if (!pid) return DEFAULT_OPTIONS;
      const project = useProjectStore.getState().projects.find((p) => p.id === pid);
      if (!project) return DEFAULT_OPTIONS;
      try {
        const result = await window.clubhouse.agent.getModelOptions(project.path, orchestrator);
        return Array.isArray(result) && result.length > 0 ? result : DEFAULT_OPTIONS;
      } catch { // telemetry-exempt: optional plugin API probe; the plugin gets the default model options.
        return DEFAULT_OPTIONS;
      }
    },

    listOrchestrators(): PluginOrchestratorInfo[] {
      const orchestrators = useOrchestratorStore.getState().allOrchestrators;
      return orchestrators.map((o) => ({
        ...pickFields(o, ['id', 'displayName', 'shortName', 'badge']),
        capabilities: pickFields(o.capabilities, ['headless', 'hooks', 'sessionResume', 'permissions']),
      }));
    },

    async checkOrchestratorAvailability(orchestratorId: string): Promise<{ available: boolean; error?: string }> {
      try {
        const result = await window.clubhouse.agent.checkOrchestrator(ctx.projectPath, orchestratorId);
        return { available: !!result?.available, error: result?.error };
      } catch (err) { // telemetry-exempt: the failure is returned to the plugin as the availability result.
        return { available: false, error: err instanceof Error ? err.message : String(err) };
      }
    },

    onStatusChange(callback: (agentId: string, status: string, prevStatus: string) => void): Disposable {
      const statuses = () => Object.fromEntries(Object.entries(allAgents()).map(([id, agent]) => [id, agent.status]));
      let previous: Record<string, string> = statuses();

      function checkChanges() {
        const current = statuses();
        for (const [id, status] of Object.entries(current)) {
          const prev = previous[id];
          if (prev && prev !== status) callback(id, status, prev);
        }
        previous = current;
      }

      const unsub1 = useAgentStore.subscribe(checkChanges);
      const unsub2 = useRemoteProjectStore.subscribe(checkChanges);

      return { dispose: () => { unsub1(); unsub2(); } };
    },

    onAnyChange(callback: () => void): Disposable {
      const unsub1 = useAgentStore.subscribe(callback);
      const unsub2 = useRemoteProjectStore.subscribe(callback);
      // A chat turn starting or ending changes getDetailedStatus too.
      const unsub3 = onChatStatusChange(callback);
      return { dispose: () => { unsub1(); unsub2(); unsub3(); } };
    },

    listSessions(agentId: string) {
      return readSessions<Awaited<ReturnType<AgentsAPI['listSessions']>>>(
        agentId, [],
        (host, hostAgentId, hostProjectId, orchestrator) =>
          window.clubhouse.annexClient.sessionList(host, hostAgentId, hostProjectId, orchestrator),
        (projectPath, orchestrator) => window.clubhouse.agent.listSessions(projectPath, agentId, orchestrator),
      );
    },

    readSessionTranscript(agentId: string, sessionId: string, offset: number, limit: number) {
      return readSessions<SessionTranscriptPage | null>(
        agentId, null,
        (host, hostAgentId, hostProjectId, orchestrator) =>
          window.clubhouse.annexClient.sessionTranscript(host, hostAgentId, sessionId, hostProjectId, offset, limit, orchestrator),
        (projectPath, orchestrator) =>
          window.clubhouse.agent.readSessionTranscript(projectPath, agentId, sessionId, offset, limit, orchestrator),
      );
    },

    getSessionSummary(agentId: string, sessionId: string) {
      return readSessions<SessionSummary | null>(
        agentId, null,
        (host, hostAgentId, hostProjectId, orchestrator) =>
          window.clubhouse.annexClient.sessionSummary(host, hostAgentId, sessionId, hostProjectId, orchestrator),
        (projectPath, orchestrator) => window.clubhouse.agent.getSessionSummary(projectPath, agentId, sessionId, orchestrator),
      );
    },

    // Companion agents were removed in Clubhouse 1.0.
    spawnCompanion: () => rejectRemovedPluginFeature(ctx.pluginId, 'companion agents', 'agents.spawnCompanion'),
    getCompanionStatus: () => rejectRemovedPluginFeature(ctx.pluginId, 'companion agents', 'agents.getCompanionStatus'),
    getCompanionWorkspace: () => rejectRemovedPluginFeature(ctx.pluginId, 'companion agents', 'agents.getCompanionWorkspace'),
  };
  storeBacked.add(api);
  return api;
}
