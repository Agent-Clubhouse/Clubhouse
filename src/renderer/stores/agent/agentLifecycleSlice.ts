import { Agent, AgentDeleteResult, HelperCascadeResult, HelperDisposeBlock, HelperInProject } from '../../../shared/types';
import { isLegacyFreeAgent, type AccessLevel } from '../../../shared/agent-access';
import { generateQuickAgentId } from '../../../shared/agent-id';
import { generateQuickName } from '../../../shared/name-generator';
import { expandTemplate, AgentContext } from '../../../shared/template-engine';
import { useHeadlessStore } from '../headlessStore';
import { findLocalProject, isDispatcherAgent } from '../../features/dispatcher/dispatcherStore';
import { AgentLifecycleSlice, GetAgentState, SetAgentState } from './types';
import { creatingPlaceholderId, omitRecordKey } from './agentUtils';
import { parentLinkFields } from './parentLink';
import { clearResumeEntries } from '../../services/resume-entries';
import { isRemoteProjectId } from '../remoteProjectStore';
import { createRunGit } from '../../features/agents/states/run-git';
import { tel } from '../../telemetry';

// Exit completion owns the quick row while its summary/transcript read is pending.
const pendingQuickDeleteFallbacks = new Map<string, ReturnType<typeof setTimeout>>();
const inFlightQuickExits = new Set<string>();

export function clearPendingQuickDeleteFallback(agentId: string): void {
  const timer = pendingQuickDeleteFallbacks.get(agentId);
  if (timer !== undefined) clearTimeout(timer);
  pendingQuickDeleteFallbacks.delete(agentId);
}

export function beginQuickExit(agentId: string): void {
  inFlightQuickExits.add(agentId);
  clearPendingQuickDeleteFallback(agentId);
}

export function endQuickExit(agentId: string): void {
  inFlightQuickExits.delete(agentId);
}

export function isQuickExitInFlight(agentId: string): boolean {
  return inFlightQuickExits.has(agentId);
}

export function createLifecycleSlice(set: SetAgentState, get: GetAgentState): AgentLifecycleSlice {
  return {
    cancelledAgentIds: {},

    resumingAgents: {},
    resumeAgentNames: {},
    resumeErrors: {},

    setResumeStatus: (agentId, status, name, error) => {
      set((s) => ({
        resumingAgents: { ...s.resumingAgents, [agentId]: status },
        ...(name ? { resumeAgentNames: { ...s.resumeAgentNames, [agentId]: name } } : {}),
        // A new status replaces the last failure's message.
        resumeErrors: error
          ? { ...s.resumeErrors, [agentId]: error }
          : omitRecordKey(s.resumeErrors, agentId),
      }));
    },

    clearResumingAgents: () => {
      clearResumeEntries();
      set({ resumingAgents: {}, resumeAgentNames: {}, resumeErrors: {} });
    },

    spawnQuickAgent: async (projectId, projectPath, mission, model, parentAgentId, orchestrator, accessRequest, pluginMetadata, cwdOverride, options) => {
      const agentId = generateQuickAgentId();
      const name = generateQuickName();

      // Resolve CWD: an explicit override (retry in the same worktree) wins,
      // else the parent durable's worktree, else the project root.
      let cwd = projectPath;
      if (cwdOverride) {
        cwd = cwdOverride;
      } else if (parentAgentId) {
        const parent = get().agents[parentAgentId];
        if (parent?.worktreePath) {
          cwd = parent.worktreePath;
        }
      }

      // Best-effort base commit so the run's diff can be measured later.
      // Started now, before the agent can commit; never blocks or fails the spawn.
      let baseShaPromise: Promise<string | null | undefined>;
      try {
        // A remote project's folder is on its host: ask there, never this computer's git.
        baseShaPromise = Promise.resolve(isRemoteProjectId(projectId)
          ? createRunGit(cwd, projectId, parentAgentId).headSha()
          : window.clubhouse.git?.headSha?.(cwd)).catch((): undefined => undefined);
      } catch {
        baseShaPromise = Promise.resolve(undefined);
      }

      // Fetch quick agent defaults from parent durable agent
      let quickDefaults:
        | { systemPrompt?: string; allowedTools?: string[]; defaultModel?: string; freeAgentMode?: boolean; access?: AccessLevel }
        | undefined;
      if (parentAgentId) {
        try {
          const parentConfig = await window.clubhouse.agent.getDurableConfig(projectPath, parentAgentId);
          quickDefaults = parentConfig?.quickAgentDefaults;
        } catch {
          // Ignore — proceed without defaults
        }
      }

      // Resolve model: explicit spawn model > parent's defaultModel > original
      let resolvedModel = model;
      if ((!resolvedModel || resolvedModel === 'default') && quickDefaults?.defaultModel) {
        resolvedModel = quickDefaults.defaultModel;
      }

      // Explicit orchestrator > inherit from parent
      const resolvedOrchestrator =
        orchestrator || (parentAgentId ? get().agents[parentAgentId]?.orchestrator : undefined);

      const isHeadless = useHeadlessStore.getState().getProjectMode(projectPath) === 'headless';

      // Access (#2761): an explicit level or legacy on/off > the parent's quick agent defaults
      // > the caller's fallback (a form's Default access). A legacy on/off is sent as is, for
      // main to map with the old mode.
      const defaultsSetAccess = quickDefaults?.access !== undefined || quickDefaults?.freeAgentMode !== undefined;
      const resolvedAccess: AccessLevel | undefined = typeof accessRequest === 'string' ? accessRequest
        : accessRequest !== undefined ? undefined
          : quickDefaults?.access ?? (defaultsSetAccess ? undefined : options?.fallbackAccess);
      const resolvedFreeAgentMode = resolvedAccess !== undefined ? isLegacyFreeAgent(resolvedAccess)
        : typeof accessRequest === 'boolean' ? accessRequest : quickDefaults?.freeAgentMode;

      // This launch's part changes from its template (#2928): kept on the agent for Details and Retry, never saved.
      const quickChanges = options?.managedTemplateId && (options.addParts?.length || options.removeParts?.length)
        ? { added: [...(options.addParts ?? [])], removed: [...(options.removeParts ?? [])] }
        : undefined;
      const agent: Agent = {
        id: agentId,
        projectId,
        name,
        kind: 'quick',
        status: 'spawning',
        color: 'gray',
        mission,
        model: resolvedModel,
        parentAgentId,
        orchestrator: resolvedOrchestrator,
        headless: isHeadless || undefined,
        freeAgentMode: resolvedFreeAgentMode || undefined,
        ...(resolvedAccess && { access: resolvedAccess }),
        pluginMetadata,
        runCwd: cwd,
        ...(options?.managedTemplateId && { managedTemplateId: options.managedTemplateId }),
        ...(quickChanges && { managedQuickChanges: quickChanges }),
      };

      set((s) => ({
        agents: { ...s.agents, [agentId]: agent },
        activeAgentId: agentId,
        agentSpawnedAt: { ...s.agentSpawnedAt, [agentId]: Date.now() },
        agentLaunchFailure: omitRecordKey(s.agentLaunchFailure, agentId),
        projectActiveAgent: { ...s.projectActiveAgent, [projectId]: agentId },
      }));

      void baseShaPromise.then((sha) => {
        if (typeof sha !== 'string' || !sha) return;
        set((s) => {
          const current = s.agents[agentId];
          if (!current) return s;
          return { agents: { ...s.agents, [agentId]: { ...current, runBaseSha: sha } } };
        });
      });

      try {
        // Get summary instruction from the orchestrator provider
        const summaryInstruction = await window.clubhouse.agent.getSummaryInstruction(agentId, projectPath);

        // Build system prompt: per-agent systemPrompt from quickDefaults, then summary
        const systemParts: string[] = [];
        const quickContext: AgentContext = {
          agentName: name,
          agentType: 'quick',
          worktreePath: cwd,
          branch: '',
          projectPath,
        };
        if (quickDefaults?.systemPrompt) {
          systemParts.push(expandTemplate(quickDefaults.systemPrompt, quickContext));
        }
        systemParts.push(summaryInstruction);
        const systemPrompt = systemParts.join('\n\n');

        // Spawn via the new orchestrator-aware API
        await window.clubhouse.agent.spawnAgent({
          agentId,
          projectPath,
          cwd,
          kind: 'quick',
          name,
          ...(parentAgentId && { parentAgentId }),
          model: resolvedModel,
          mission,
          systemPrompt,
          allowedTools: quickDefaults?.allowedTools,
          orchestrator: resolvedOrchestrator,
          freeAgentMode: resolvedFreeAgentMode,
          ...(resolvedAccess && { access: resolvedAccess }),
          ...(options?.managedTemplateId && {
            managedTemplate: {
              id: options.managedTemplateId, agentName: name,
              ...(quickChanges?.added.length && { addParts: quickChanges.added }),
              ...(quickChanges?.removed.length && { removeParts: quickChanges.removed }),
            },
          }),
        });

        set((s) => {
          if (!s.agents[agentId]) return s;
          return {
            agents: { ...s.agents, [agentId]: { ...s.agents[agentId], status: 'running' } },
          };
        });
      } catch (err) {
        const errorMessage = err instanceof Error ? err.message : 'Failed to launch agent';
        set((s) => {
          if (!s.agents[agentId]) return s;
          return {
            agents: { ...s.agents, [agentId]: { ...s.agents[agentId], status: 'error', errorMessage } },
          };
        });
        throw err;
      }

      return agentId;
    },

    spawnDurableAgent: async (projectId, projectPath, config, resume, mission?) => {
      const agentId = config.id;
      // A disposed helper (#2224) keeps its row but has no worktree to run in.
      if (config.disposedAt) throw new Error(`${config.name} was deleted and can't be started`);

      const agent: Agent = {
        id: agentId,
        projectId,
        name: config.name,
        kind: 'durable',
        status: 'spawning',
        color: config.color,
        icon: config.icon,
        emoji: config.emoji,
        worktreePath: config.worktreePath,
        branch: config.branch,
        exitCode: undefined,
        mission,
        // Carry the durable config's model through — this object REPLACES the
        // store entry, so omitting it wipes the agent's configured model on
        // every wake (settings + list badge fall back to "Default").
        model: config.model,
        orchestrator: config.orchestrator,
        freeAgentMode: config.freeAgentMode || undefined,
        access: config.access,
        mcpIds: config.mcpIds,
        resuming: resume || undefined,
        // Also config-only, and replaced with the rest: a helper keeps its
        // parent (#2224) so the sidebar keeps it nested after a wake (#2231).
        ...parentLinkFields(config),
        creationFailed: config.creation?.state === 'failed' || undefined,
      };

      set((s) => ({
        agents: { ...s.agents, [agentId]: agent },
        // The Dispatcher has its own view (#2563): it doesn't take the active
        // project's agent, which closing its view goes back to.
        activeAgentId: isDispatcherAgent({ id: agentId, projectId }) ? s.activeAgentId : agentId,
        agentSpawnedAt: { ...s.agentSpawnedAt, [agentId]: Date.now() },
        agentLaunchFailure: omitRecordKey(s.agentLaunchFailure, agentId),
        projectActiveAgent: { ...s.projectActiveAgent, [projectId]: agentId },
      }));

      try {
        const cwd = config.worktreePath || projectPath;

        await window.clubhouse.agent.spawnAgent({
          agentId,
          projectPath,
          cwd,
          kind: 'durable',
          model: config.model,
          mission,
          orchestrator: config.orchestrator,
          // Main starts it at its saved Access (#2761); a level filled in for display isn't sent.
          freeAgentMode: config.freeAgentMode,
          resume,
          sessionId: resume ? config.lastSessionId : undefined,
        });

        set((s) => {
          const current = s.agents[agentId];
          // Only a start still in progress becomes running here. One that was
          // killed while main was starting it (a chat start cancelled mid-load)
          // has already exited and been marked sleeping; keep it that way (#2087).
          if (!current || (current.status !== 'spawning' && current.status !== 'waking')) return s;
          return {
            agents: { ...s.agents, [agentId]: { ...current, status: 'running' } },
          };
        });
      } catch (err) {
        const errorMessage = err instanceof Error ? err.message : 'Failed to launch agent';
        set((s) => {
          if (!s.agents[agentId]) return s;
          return {
            agents: { ...s.agents, [agentId]: { ...s.agents[agentId], status: 'error', errorMessage } },
          };
        });
        throw err;
      }

      return agentId;
    },

    killAgent: async (id, projectPath, opts) => {
      const agent = get().agents[id];
      if (!agent) return;

      // Mark as user-cancelled so exit handler can distinguish from natural completion
      if (agent.kind === 'quick') {
        set((s) => ({ cancelledAgentIds: { ...s.cancelledAgentIds, [id]: true as const } }));
      }

      // Resolve projectPath from agent if not provided
      const resolvedPath =
        projectPath ||
        (() => {
          return findLocalProject(agent.projectId)?.path;
        })();

      if (resolvedPath) {
        await window.clubhouse.agent.killAgent(id, resolvedPath, opts?.waitForExit);
      } else {
        // Last resort fallback
        await window.clubhouse.pty.kill(id);
      }

      const newStatus = 'sleeping' as const;
      set((s) => {
        // Removed while main stopped it (deleted, or a failed creation rolled
        // back): it stays gone rather than come back as a sleeping row (#3246).
        if (!s.agents[id]) return s;
        const { [id]: _, ...restStatus } = s.agentDetailedStatus;
        const agentTerminalAt =
          agent.kind === 'quick' && !(id in s.agentTerminalAt)
            ? { ...s.agentTerminalAt, [id]: Date.now() }
            : s.agentTerminalAt;

        return {
          agents: { ...s.agents, [id]: { ...s.agents[id], status: newStatus } },
          agentDetailedStatus: restStatus,
          agentTerminalAt,
        };
      });
    },

    deleteDurableAgent: async (id, projectPath) => {
      const agent = get().agents[id];
      if (agent?.status === 'running') {
        await window.clubhouse.agent.killAgent(id, projectPath);
      }
      await window.clubhouse.agent.deleteDurable(projectPath, id);
      get().removeAgent(id);
    },

    registerCreatingAgent: (projectId, name, color, orchestrator, access) => {
      const tempId = creatingPlaceholderId();
      const agent: Agent = {
        id: tempId,
        projectId,
        name,
        kind: 'durable',
        status: 'creating',
        color,
        orchestrator: orchestrator || undefined,
        ...(access && { access, freeAgentMode: isLegacyFreeAgent(access) || undefined }),
      };
      set((s) => ({
        agents: { ...s.agents, [tempId]: agent },
        activeAgentId: tempId,
        projectActiveAgent: { ...s.projectActiveAgent, [projectId]: tempId },
      }));
      return tempId;
    },

    clearResuming: (id) => {
      set((s) => {
        const agent = s.agents[id];
        if (!agent || !agent.resuming) return s;
        return { agents: { ...s.agents, [id]: { ...agent, resuming: undefined } } };
      });
    },

    executeDelete: async (agentId, mode, projectPath, helperChoice, previewReference) => {
      const agent = get().agents[agentId];

      if (agent?.kind === 'durable') {
        // Settle helpers first so none is left pointing at a deleted parent (#2224).
        const helpers = await listLiveHelpers(projectPath, agentId);
        if (helpers.length > 0 && !helperChoice) {
          return { ok: false, message: `Choose what happens to ${agent.name}'s helpers` };
        }
        if (helpers.length > 0 && helperChoice === 'dispose') {
          // Checked before its quick agents stop. Main checks again before it removes anything.
          const preview: HelperCascadeResult = await window.clubhouse.agent.resolveHelpersForDelete(projectPath, agentId, helperChoice, true);
          if (!preview.ok) return { ok: false, message: describeHelperBlock(preview) };
        }
      }

      // Main disposes or keeps the helpers (stopping running ones in every
      // project), stops the agent and deletes it, in one call (#3182).
      const result: AgentDeleteResult = await window.clubhouse.agent.deleteAgent(projectPath, agentId, mode, helperChoice, ...(previewReference === undefined ? [] : [previewReference]));
      // A disposed helper keeps its config row but leaves the rail, even
      // when another helper's disposal failed.
      if (helperChoice === 'dispose') {
        for (const helperId of result.helpers?.helperIds ?? []) get().removeAgent(helperId);
      }

      if (!result.ok) {
        // The orchestrator stays unless every helper was settled.
        if (result.helpers && !result.helpers.ok) return { ok: false, message: describeHelperBlock(result.helpers) };
        return { ok: false, message: result.message };
      }
      const failedStops: string[] = [];
      if (agent?.kind === 'durable') {
        // Main already stops quick runs inside the worktree. Only after it
        // accepts deletion do we clean up parent-linked runs elsewhere too.
        const children = Object.values(get().agents).filter(
          (child) => child.kind === 'quick' && child.parentAgentId === agentId,
        );
        for (const child of children) {
          const active = child.status === 'running' || child.status === 'spawning' || child.status === 'waking';
          if (active) {
            try {
              await get().killAgent(child.id, projectPath, { waitForExit: true });
            } catch (err) {
              tel.exception(err, { handled: true });
              failedStops.push(child.name);
              // Main already deleted the parent. Keep a potentially live child
              // visible, but continue reconciling the remaining children.
              continue;
            }
          }
          if (!active || !(child.mission || child.headless)) {
            get().removeAgent(child.id);
          } else if (get().agents[child.id] && !isQuickExitInFlight(child.id)) {
            // onExit captures the row before awaiting summary/transcript reads.
            // Give a queued renderer exit a short grace period after main's
            // waitForExit. Main can also resolve without emitting an exit, so
            // don't rely on stale cleanup (which retains protected rows).
            const spawnedAt = get().agentSpawnedAt[child.id];
            // This one-shot belongs to the store, not the delete dialog: it
            // expires even after the dialog unmounts and never reschedules.
            clearPendingQuickDeleteFallback(child.id);
            const timer = setTimeout(() => {
              pendingQuickDeleteFallbacks.delete(child.id);
              if (isQuickExitInFlight(child.id)) return;
              const state = get();
              const current = state.agents[child.id];
              if (current?.kind === 'quick' && current.status === 'sleeping'
                && current.parentAgentId === agentId && state.agentSpawnedAt[child.id] === spawnedAt) {
                state.removeAgent(child.id);
              }
            }, 1_000);
            pendingQuickDeleteFallbacks.set(child.id, timer);
          }
        }
      }
      get().removeAgent(agentId);
      const stopWarning = failedStops.length > 0
        ? `Could not stop ${plural(failedStops.length, 'quick agent', 'quick agents')}: ${joinNames(failedStops)}. Their rows were kept so you can try stopping them again.`
        : '';
      return { ok: true, message: [result.message, stopWarning].filter(Boolean).join(' ') };
    },
  };
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** Past this, an exact count says nothing more (a branch with its whole history unpushed). */
const MAX_LISTED_COMMITS = 99;

function describeBlock(block: HelperDisposeBlock): string {
  const parts: string[] = [];
  if (block.checks.error) parts.push(block.checks.error);
  if (block.checks.dirty > 0) parts.push(plural(block.checks.dirty, 'uncommitted file', 'uncommitted files'));
  if (block.checks.unpushed > MAX_LISTED_COMMITS) parts.push(`more than ${MAX_LISTED_COMMITS} unpushed commits`);
  else if (block.checks.unpushed > 0) parts.push(plural(block.checks.unpushed, 'unpushed commit', 'unpushed commits'));
  if (block.checks.scratch) parts.push(`in ${block.checks.scratch.map((entry) => entry.path).join(', ')}`);
  return `${block.name} (${parts.join(', ')})`;
}

function joinNames(names: string[]): string {
  return names.length === 1 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** The delete error when helpers blocked the dispose, or some failed part way. */
export function describeHelperBlock(result: HelperCascadeResult): string {
  if (result.failed && result.failed.length > 0) {
    const done = result.helperIds?.length ?? 0;
    const failed = joinNames(result.failed.map((f) => `${f.name} (${f.reason})`));
    return `Deleted ${plural(done, 'helper', 'helpers')}, but couldn't delete ${failed}, so the orchestrator was not deleted.`;
  }
  if (!result.blocked || result.blocked.length === 0) return result.message;
  const list = joinNames(result.blocked.map(describeBlock));
  return `Nothing was deleted. Deleting would lose work in ${list}. Keep the helpers, or commit and push their work first.`;
}

/**
 * The live helpers of a durable agent (#2224) in every project (#2514), each
 * with the project it is in: every one below it, or only its direct helpers
 * with `recursive` false. A failed lookup reads as none: main then keeps any
 * helpers as ordinary agents when the parent goes.
 */
export async function listLiveHelpers(projectPath: string, agentId: string, recursive = true): Promise<HelperInProject[]> {
  try {
    const helpers = await window.clubhouse.agent.listHelpers(projectPath, agentId, recursive);
    return Array.isArray(helpers) ? helpers : [];
  } catch {
    // telemetry-exempt: main keeps helpers as ordinary agents when this lookup fails
    return [];
  }
}
