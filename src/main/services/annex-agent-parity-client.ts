/** Another computer's agents: sessions, helpers, access and saved copies (#4666). */
import type { AgentGrantsView, GrantChange, GrantToolMap } from '../../shared/agent-grant-changes';
import type { HelperAccessResolution, OrchestrationOffChoice, TurnOffOrchestrationResult } from '../../shared/orchestration-policy';
import * as agents from '../../shared/remote-agent-parity';
import type { DeleteResult, DurableAgentConfig, HelperCascadeResult, HelperDeleteChoice, HelperDisposeChecks, HelperInProject, RemoveDisposedManyResult } from '../../shared/types';
import { hostCalls, need, type HostSend } from './annex-host-call';

const needProject = (projectId: string) => need(agents.isValidParityId(projectId), 'projectId');
function needIds(projectId: string, agentId: string): void {
  needProject(projectId);
  need(agents.isValidParityId(agentId), 'agentId');
}

const sessionPath = (agentId: string, sessionId: string, read: string, projectId: string, page: Record<string, string>, orchestrator?: string) => (
  `/api/v1/agents/${encodeURIComponent(agentId)}/sessions/${encodeURIComponent(sessionId)}/${read}?${new URLSearchParams({ projectId, ...page, ...(orchestrator && { orchestrator }) })}`
);

export function agentParityCalls(send: HostSend) {
  const host = hostCalls(send);
  return {
    async requestSessionTranscript(machine: string, agentId: string, sessionId: string, projectId: string, offset: number, limit: number, orchestrator?: string): Promise<unknown> {
      return host.get(machine, sessionPath(agentId, sessionId, 'transcript', projectId, { offset: String(offset), limit: String(limit) }, orchestrator));
    },
    async requestSessionSummary(machine: string, agentId: string, sessionId: string, projectId: string, orchestrator?: string): Promise<unknown> {
      return host.get(machine, sessionPath(agentId, sessionId, 'summary', projectId, {}, orchestrator));
    },
    async requestUpdateSessionName(machine: string, projectId: string, agentId: string, sessionId: string, friendlyName: string | null): Promise<void> {
      needIds(projectId, agentId);
      need(agents.isValidParitySessionId(sessionId), 'sessionId');
      need(agents.isValidFriendlySessionName(friendlyName), 'friendlyName');
      await host.post(machine, agents.agentSessionNamePath(agentId, sessionId), { projectId, friendlyName });
    },

    async requestCreateDurable(machine: string, projectId: string, params: {
      name: string; color: string; model?: string; useWorktree?: boolean; orchestrator?: string; freeAgentMode?: boolean; mcpIds?: string[];
    }): Promise<unknown> {
      return host.post(machine, `/api/v1/projects/${encodeURIComponent(projectId)}/agents/durable`, params);
    },
    async requestWorktreeStatus(machine: string, projectId: string, agentId: string): Promise<unknown> {
      return host.get(machine, `/api/v1/projects/${encodeURIComponent(projectId)}/agents/${encodeURIComponent(agentId)}/worktree-status`);
    },
    async requestAgentBackupInfo(machine: string, projectId: string): Promise<{ backupAgents: DurableAgentConfig[]; currentCount: number; recoveryRequired?: boolean } | null> {
      needProject(projectId);
      return host.get(machine, agents.agentBackupPath(projectId));
    },
    async requestRestoreFromBackup(machine: string, projectId: string): Promise<{ restoredCount: number; agents: DurableAgentConfig[] }> {
      needProject(projectId);
      return host.post(machine, agents.agentBackupRestorePath(projectId), {});
    },

    async requestAgentHelpers(machine: string, projectId: string, agentId: string, options?: { recursive?: boolean; includeDisposed?: boolean }): Promise<HelperInProject[]> {
      needIds(projectId, agentId);
      return host.get(machine, agents.agentHelpersPath(projectId, agentId, options));
    },
    async requestAgentDisposeChecks(machine: string, projectId: string, agentId: string): Promise<HelperDisposeChecks> {
      needIds(projectId, agentId);
      return host.get(machine, agents.agentDisposeChecksPath(projectId, agentId));
    },
    async requestAgentDeleteHelpersPreview(machine: string, projectId: string, agentId: string, choice: HelperDeleteChoice): Promise<HelperCascadeResult> {
      needIds(projectId, agentId);
      need(choice === 'dispose' || choice === 'keep', 'helper delete choice');
      return host.get(machine, agents.agentDeleteHelpersPreviewPath(projectId, agentId, choice));
    },
    async requestAgentHelperAccess(machine: string, projectId: string, agentId: string, helperProvider?: string): Promise<HelperAccessResolution> {
      needIds(projectId, agentId);
      need(helperProvider === undefined || agents.isValidHelperProvider(helperProvider), 'helperProvider');
      return host.get(machine, agents.agentHelperAccessPath(projectId, agentId, helperProvider));
    },
    async requestRemoveDisposed(machine: string, projectId: string, agentId: string): Promise<DeleteResult> {
      needIds(projectId, agentId);
      return host.post(machine, agents.agentRemoveDisposedPath(projectId, agentId), {});
    },
    async requestRemoveDisposedMany(machine: string, entries: Array<{ projectId: string; agentId: string }>): Promise<RemoveDisposedManyResult> {
      for (const { projectId, agentId } of entries) needIds(projectId, agentId);
      return host.post(machine, agents.REMOVE_DISPOSED_MANY_PATH, { entries });
    },
    async requestTurnOffOrchestration(machine: string, projectId: string, agentId: string, choice: OrchestrationOffChoice, force?: boolean): Promise<TurnOffOrchestrationResult> {
      needIds(projectId, agentId);
      need(choice === 'keep' || choice === 'dispose' || choice === 'cancel', 'choice');
      return host.post(machine, agents.agentTurnOffOrchestrationPath(projectId, agentId), { choice, ...(force !== undefined && { force }) });
    },

    async requestAgentGrants(machine: string, projectId: string, agentId: string): Promise<AgentGrantsView> {
      needIds(projectId, agentId);
      return host.get(machine, agents.agentGrantsPath(projectId, agentId));
    },
    async requestAgentGrantTools(machine: string): Promise<GrantToolMap> {
      return host.get(machine, agents.GRANT_TOOLS_PATH);
    },
    async requestSetAgentGrant(machine: string, projectId: string, agentId: string, { action, target, mode }: Omit<GrantChange, 'by' | 'at'>): Promise<AgentGrantsView> {
      needIds(projectId, agentId);
      return host.post(machine, agents.agentGrantsPath(projectId, agentId), { action, target, mode });
    },
    async requestResetAgentGrants(machine: string, projectId: string, agentId: string): Promise<AgentGrantsView> {
      needIds(projectId, agentId);
      return host.post(machine, agents.agentGrantsResetPath(projectId, agentId), {});
    },
    async requestUndoAgentGrantChange(machine: string, projectId: string, agentId: string, historyEntryId: string): Promise<AgentGrantsView> {
      needIds(projectId, agentId);
      need(agents.isValidGrantHistoryEntryId(historyEntryId), 'permission change id');
      return host.post(machine, agents.agentGrantsUndoPath(projectId, agentId), { historyEntryId });
    },
  };
}
