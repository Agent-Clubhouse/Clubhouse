import { addressFromNamespacedId } from '../../shared/agent-address';
import { isSafeRemoteConfigId, type RemoteDurableConfigPatch } from '../../shared/remote-durable-config';
import { switchDurableAgentRuntime } from '../services/agent-runtime-switch';
import * as runtimeProjects from '../services/project-store';
import type { RuntimeMode } from '../../shared/agent-runtime-switch';
import { DISPATCHER_PROJECT_ID } from '../../shared/dispatcher-types';
import { LogRedactor } from '../../shared/log-redaction';
import { contextWindowOptionsFor } from '../services/context-window';
import { readAgentGrants, resetAgentGrants, setAgentGrant, undoAgentGrantChange } from '../services/agent-grants-service';
import { grantToolMap } from '../services/clubhouse-mcp/tool-registry';
import { listGrantRequests } from '../services/grant-requests';
import { answerGrantRequest } from '../services/grant-request-answers';
import type { GrantChange } from '../../shared/agent-grant-changes';
import * as fsp from 'fs/promises';
import * as path from 'path';
import { ipcMain, dialog, BrowserWindow } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import { ICON_DATA_URL_MAX_LENGTH } from '../../shared/icon-limits';
import { MAX_QUICK_RUN_CHANGES, SpawnAgentParams } from '../../shared/types';
import type { DurableConfigUpdateResult } from '../../shared/durable-config-result';
import { isSessionCapable, type OrchestratorId, type TranscriptReadStats } from '../orchestrators';
import * as agentConfig from '../services/agent-config';
import * as agentSystem from '../services/agent-system';
import { agentRegistry } from '../services/agent-registry';
import * as headlessManager from '../services/headless-manager';
import { buildSummaryInstruction, readQuickSummary } from '../orchestrators/shared';
import { normalizeSessionEvents, buildSessionSummary, paginateEvents, SUMMARY_TRANSCRIPT_MAX_BYTES } from '../services/session-reader';
import { appLog } from '../services/log-service';
import { broadcastSnapshotRefresh } from '../services/annex-server';
import { bindingManager } from '../services/clubhouse-mcp/binding-manager';
import * as orchestrationPolicy from '../services/orchestration-policy';
import * as dispatcher from '../services/dispatcher/dispatcher-service';
import * as projectStore from '../services/project-store';
import { listHelpersEverywhere } from '../services/helper-index';
import * as permissionQueue from '../services/annex-permission-queue';
import { withHostSender, withHostValidatedArgs, stringArg, objectArg, arrayArg, numberArg, booleanArg, type ArgValidator } from './validation';
import { isAccessLevel, type AccessLevel } from '../../shared/agent-access';
import { withSavedAccess } from '../services/free-agent-settings';
import { ATTR } from '../../shared/telemetry/attributes';
import type { AgentDeleteResult, DeleteResult, HelperDeleteChoice, HelperDisposeChecks, HelperInProject, Project, RemoveDisposedManyResult } from '../../shared/types';
import { removeDisposedHelpersOf } from '../services/disposed-helper-cleanup';
import { deleteAgent, isAgentDeleteMode } from '../services/agent-delete';
import { saveLegacyPatchFromPreview } from './legacy-patch-preview-handlers';
import { legacyPlainPatchRefusal } from '../services/legacy-plain-patch';
import { disposeHelperForUser, reportDisposeDecision } from '../services/helper-dispose-decisions';
import { listStartRequests } from '../services/helper-start-requests';
import { approveHelperStart, declineHelperStart } from '../services/clubhouse-mcp/tools/helper-tools';
import { tel, tagError, withErrorType } from '../telemetry/facade';
import { orchestratorAttr } from '../telemetry/spawn-telemetry';
import { assertAgentGitName } from '../../shared/agent-name';
import { briefDisposedAgent, isDisposedAgent } from '../../shared/agent-helpers';
import type { DurableWorktreeOptions } from '../../shared/types';
import type { DurableCreationCopyOptions } from '../services/agent-config';
import { onDurableCreationEvent, parseStartCreationParams, parseWorktreeOptions } from '../services/agent-creation';

export { parseStartCreationParams };
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { applyFinishedQuickAgentChange, hydrateFinishedQuickAgents, onFinishedQuickAgentsChange } from '../services/finished-quick-agents-store';
import { parseFinishedQuickAgentOp } from '../../shared/finished-quick-agents';
import { forgetConnectionAgent } from '../services/connection-grants';

type DeleteMode = Parameters<typeof ATTR.deleteMode>[0];

/** Transcript read stats for the timing log, with durations in whole ms. */
function roundStats(stats: TranscriptReadStats): TranscriptReadStats {
  return {
    ...stats,
    ...(stats.lookupMs !== undefined && { lookupMs: Math.round(stats.lookupMs) }),
    ...(stats.readMs !== undefined && { readMs: Math.round(stats.readMs) }),
  };
}

export { disposeHelperForUser, reportDisposeDecision };

/**
 * Wrap a durable-agent delete in the `clubhouse.agent.delete` flow. A thrown
 * error or a result with `ok: false` is `delete_failed`. (The save-patch
 * dialog's cancel returns before this, so it is not recorded.)
 */
function deleteFlow<T extends DeleteResult | void>(mode: DeleteMode, fn: () => Promise<T>): Promise<T> {
  return tel.flow('clubhouse.agent.delete', { attrs: [ATTR.deleteMode(mode)] }, () => withErrorType('delete_failed', fn), {
    classify: (r) => (!r || r.ok ? 'ok' : { error: 'delete_failed' }),
  });
}

type DurableConfigUpdates = Parameters<typeof agentConfig.updateDurableConfig>[2];


/** A new agent's Access (#2761): a level, or the legacy Free Agent Mode on/off. */
const accessRequestArg: ArgValidator<boolean | AccessLevel | undefined> = (value, argName) => {
  if (value === undefined || value === null) return undefined;
  if (typeof value === 'boolean' || isAccessLevel(value)) return value;
  throw new Error(`${argName} must be an access level or a boolean`);
};

async function createDurableAgent(
  projectPath: string,
  name: string,
  color: string,
  model: string | undefined,
  useWorktree: boolean | undefined,
  orchestrator: string | undefined,
  access: boolean | AccessLevel | undefined,
  mcpIds: string[] | undefined,
  mcpConfigs: Record<string, Record<string, string>> | undefined,
  worktreeOptions: DurableWorktreeOptions | undefined,
  copyOptions: DurableCreationCopyOptions = {},
) {
  // The name becomes a folder and a git branch; refuse a bad one up front (#2221).
  if (useWorktree !== false && worktreeOptions?.folderName === undefined) {
    try {
      assertAgentGitName(name, 'folder');
    } catch (err) {
      throw tagError(err, 'validation');
    }
  }

  let config: Awaited<ReturnType<typeof agentConfig.createDurable>>;
  try {
    config = await agentConfig.createDurable(projectPath, name, color, model, useWorktree, orchestrator as OrchestratorId | undefined, access, mcpIds, mcpConfigs, worktreeOptions, copyOptions);
  } catch (err) {
    // worktree_failed and validation are tagged at their throw sites; anything else is a write failure.
    throw tagError(err, 'write_failed');
  }

  broadcastSnapshotRefresh();
  return config;
}

let creationEventsForwarded = false;

/** Send every creation stage to the windows, and refresh remote snapshots when one ends (#2226). */
function forwardCreationEvents(): void {
  if (creationEventsForwarded) return;
  creationEventsForwarded = true;
  onDurableCreationEvent((event) => {
    broadcastToAllWindows(IPC.AGENT.DURABLE_CREATION_EVENT, event);
    if (event.stage === 'config_created' || event.stage === 'ready' || event.stage === 'failed' || event.stage === 'cancelled') {
      broadcastSnapshotRefresh();
    }
  });
}

/** How long config changes for one project are gathered into one renderer event. */
export const CONFIG_CHANGE_DEBOUNCE_MS = 150;
let configChangesForwarded = false;

const lastDisplay = new Map<string, string>();

/**
 * Phones draw avatars from the Annex snapshot, so a new name, color, emoji or
 * image anywhere (Settings, update_agent, the CLI, agents.json) refreshes it.
 * Most config writes change none of these and rebuilding it is not cheap.
 */
async function refreshSnapshotOnDisplayChange(projectPath: string): Promise<void> {
  try {
    const agents = await agentConfig.listDurable(projectPath);
    const display = JSON.stringify(agents.map((a) => [a.id, a.name, a.color, a.emoji, a.icon]));
    if (lastDisplay.get(projectPath) === display) return;
    lastDisplay.set(projectPath, display);
    broadcastSnapshotRefresh();
  } catch (err) {
    // telemetry-exempt: logged; phones catch up at the next snapshot
    appLog('core:annex', 'warn', 'Snapshot refresh after an agent config change failed', {
      meta: { projectPath, error: err instanceof Error ? err.message : String(err) },
    });
  }
}

/**
 * Tell the windows when a project's agent configs change (any in-app write,
 * or an external edit to agents.json), so views built on them, such as the
 * Helpers card, re-read. Bursts of writes become one event per project.
 */
function forwardConfigChanges(): void {
  if (configChangesForwarded) return;
  configChangesForwarded = true;
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  agentConfig.onAgentConfigChanged((projectPath) => {
    if (timers.has(projectPath)) return;
    timers.set(projectPath, setTimeout(() => {
      timers.delete(projectPath);
      broadcastToAllWindows(IPC.AGENT.CONFIGS_CHANGED, projectPath);
      void refreshSnapshotOnDisplayChange(projectPath);
    }, CONFIG_CHANGE_DEBOUNCE_MS));
  });
}

// --- Dispatcher singleton guards (#2535) ---

function isDispatcherAgent(projectPath: string, agentId: string): boolean {
  // Either of its folders, either of its two agents (#3036).
  return dispatcher.isDispatcherPath(projectPath) || dispatcher.isDispatcherIdentityAgentId(agentId);
}

/** The Dispatcher can't be deleted or given orchestration settings. */
function assertNotDispatcher(projectPath: string, agentId: string, what: string): void {
  if (isDispatcherAgent(projectPath, agentId)) {
    throw tagError(new Error(`The Dispatcher can't be ${what}.`), 'validation');
  }
}

/**
 * Nothing is created in the Dispatcher's folder (no duplicates). The
 * Dispatcher is known by its folder and agent id (isDispatcherAgent above),
 * never by a persona (#2901).
 */
function assertCreatable(projectPath: string): void {
  if (dispatcher.isDispatcherPath(projectPath)) {
    throw tagError(new Error("The Dispatcher can't be duplicated."), 'validation');
  }
  if (dispatcher.isDispatcherHelpersPath?.(projectPath)) {
    throw tagError(new Error('Controller helpers cannot be created from regular project UIs.'), 'validation');
  }
}

/** A remote agent's run (`remote||machine||agentId`), or null for a local one. Malformed remote ids are refused, never read locally. */
function remoteRunTarget(agentId: string): { machine: string; agentId: string } | null {
  if (!agentId.startsWith('remote||')) return null;
  const target = addressFromNamespacedId(agentId);
  if (!target?.machine || !target.agentId || target.machine.length > 256 || target.agentId.length > 256) throw new Error('Invalid remote run');
  return { machine: target.machine, agentId: target.agentId };
}

/** A remote durable agent (`remote||machine||projectId`, `remote||machine||agentId`), or null when both are local. */
function remoteDurableTarget(projectRef: string, agentId: string): { machine: string; projectId: string; agentId: string } | null {
  const projectRemote = projectRef.startsWith('remote||');
  const agentRemote = agentId.startsWith('remote||');
  if (!projectRemote && !agentRemote) return null;
  if (!projectRemote || !agentRemote) throw new Error('Invalid remote agent');
  const project = addressFromNamespacedId(projectRef);
  const agent = addressFromNamespacedId(agentId);
  if (
    !project?.machine || !agent?.machine
    || project.machine !== agent.machine
    || project.machine.length > 256
    || !isSafeRemoteConfigId(project.agentId)
    || !isSafeRemoteConfigId(agent.agentId)
  ) {
    throw new Error('Invalid remote agent');
  }
  return { machine: project.machine, projectId: project.agentId, agentId: agent.agentId };
}

export function registerAgentHandlers(): void {
  forwardConfigChanges();
  ipcMain.handle(IPC.AGENT.LIST_DURABLE, withHostValidatedArgs(
    [stringArg(), booleanArg({ optional: true })],
    async (_event, projectPath, briefDisposed) => {
      // Controller helpers live in an isolated store and never appear in regular agent/project UIs (#4749).
      if (dispatcher.isDispatcherHelpersPath?.(projectPath)) return [];
      // Access (#2761) filled in for agents saved before it, so the renderer shows the real level.
      return (await agentConfig.listDurable(projectPath))
        .filter((c) => !c.controllerHelper)
        .map((c) => (briefDisposed && isDisposedAgent(c) ? briefDisposedAgent(c) : withSavedAccess(c, projectPath)));
    },
    IPC.AGENT.LIST_DURABLE,
  ));

  // Returns the subset of the given agent IDs that currently have a live
  // session (PTY / headless) in the main process. The renderer
  // calls this after (re)loading durable agents to reconcile status, so a
  // reopened window shows running agents as 'running' immediately instead of
  // waiting for the next poll tick or hook event.
  ipcMain.handle(IPC.AGENT.GET_RUNNING_STATUSES, withHostValidatedArgs(
    [arrayArg(stringArg())],
    async (_event, agentIds) => {
      return agentSystem.getRunningAgentIds(agentIds);
    },
    IPC.AGENT.GET_RUNNING_STATUSES,
  ));

  ipcMain.handle(
    IPC.AGENT.CREATE_DURABLE,
    withHostValidatedArgs(
      [stringArg(), stringArg(), stringArg(), stringArg({ optional: true }), booleanArg({ optional: true }), stringArg({ optional: true }), accessRequestArg, arrayArg(stringArg(), { optional: true }), objectArg({ optional: true }), objectArg<Record<string, unknown>>({ optional: true }), objectArg<Record<string, unknown>>({ optional: true })],
      async (_event, projectPath, name, color, model, useWorktree, orchestrator, access, mcpIds, mcpConfigs, worktreeOptions, creationOptions) => tel.flow(
        'clubhouse.agent.create',
        { attrs: [ATTR.usesWorktree(useWorktree !== false), ATTR.orchestrator(orchestratorAttr(orchestrator))] },
        () => {
          assertCreatable(projectPath);
          return createDurableAgent(
            projectPath, name, color, model, useWorktree, orchestrator, access, mcpIds,
            mcpConfigs as Record<string, Record<string, string>> | undefined,
            worktreeOptions ? parseWorktreeOptions(worktreeOptions) : undefined,
            // Only the New agent page asks, and only with an explicit true (#3245).
            {
              ...(creationOptions?.copyLegacyDefaults === true && { copyLegacyDefaults: true }),
              ...(creationOptions?.creationRequestId !== undefined && { creationRequestId: stringArg({ maxLength: 128 })(creationOptions.creationRequestId, 'creationRequestId') }),
            },
          );
        },
      ),
      IPC.AGENT.CREATE_DURABLE,
    ),
  );

  // Asynchronous create (#2226): the id comes back at once, in the 'creating'
  // state; stages, including ready or failed, arrive on DURABLE_CREATION_EVENT.
  forwardCreationEvents();
  ipcMain.handle(IPC.AGENT.DELETE_DURABLE, withHostValidatedArgs(
    [stringArg(), stringArg()],
    async (_event, projectPath, agentId) => {
      assertNotDispatcher(projectPath, agentId, 'deleted');
      const result = await deleteFlow('standard', () => agentConfig.deleteDurable(projectPath, agentId));
      bindingManager.unbindAgent(agentId);
      bindingManager.unbindTarget(agentId);
      // Its connection permissions and the user's links go too (D129).
      void forgetConnectionAgent(agentId);
      broadcastSnapshotRefresh();
      return result;
    },
    IPC.AGENT.DELETE_DURABLE,
  ));

  ipcMain.handle(IPC.AGENT.RENAME_DURABLE, withHostValidatedArgs(
    [stringArg(), stringArg(), stringArg()],
    async (_event, projectPath, agentId, newName) => {
      return agentConfig.renameDurable(projectPath, agentId, newName);
    },
    IPC.AGENT.RENAME_DURABLE,
  ));

  ipcMain.handle(
    IPC.AGENT.UPDATE_DURABLE,
    withHostValidatedArgs(
      [stringArg(), stringArg(), objectArg<{ name?: string; color?: string; icon?: string | null; emoji?: string | null }>()],
      async (_event, projectPath, agentId, updates) => {
        return agentConfig.updateDurable(projectPath, agentId, updates);
      },
      IPC.AGENT.UPDATE_DURABLE,
    ),
  );

  ipcMain.handle(IPC.AGENT.PICK_ICON, withHostSender(async () => {
    const win = BrowserWindow.getFocusedWindow();
    if (!win) return null;
    const result = await dialog.showOpenDialog(win, {
      properties: ['openFile'],
      title: 'Choose Agent Icon',
      filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg'] }],
    });
    if (result.canceled || result.filePaths.length === 0) return null;
    // Read the file and return as data URL for crop preview
    const filePath = result.filePaths[0];
    const ext = path.extname(filePath).toLowerCase();
    const mimeMap: Record<string, string> = {
      '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
      '.gif': 'image/gif', '.webp': 'image/webp', '.svg': 'image/svg+xml',
    };
    const mime = mimeMap[ext] || 'image/png';
    const data = await fsp.readFile(filePath);
    return `data:${mime};base64,${data.toString('base64')}`;
  }, IPC.AGENT.PICK_ICON));

  ipcMain.handle(IPC.AGENT.SAVE_ICON, withHostValidatedArgs(
    [stringArg(), stringArg(), stringArg({ maxLength: ICON_DATA_URL_MAX_LENGTH })],
    async (_event, projectPath, agentId, dataUrl) => {
      const filename = await agentConfig.saveAgentIcon(projectPath, agentId, dataUrl);
      // The same file name as the image it replaces, so the display check can't see it.
      broadcastSnapshotRefresh();
      return filename;
    },
    IPC.AGENT.SAVE_ICON,
  ));

  ipcMain.handle(IPC.AGENT.READ_ICON, withHostValidatedArgs(
    [stringArg()],
    async (_event, filename) => {
      return agentConfig.readAgentIconData(filename);
    },
    IPC.AGENT.READ_ICON,
  ));

  ipcMain.handle(IPC.AGENT.REMOVE_ICON, withHostValidatedArgs(
    [stringArg(), stringArg()],
    async (_event, projectPath, agentId) => {
      return agentConfig.removeAgentIcon(projectPath, agentId);
    },
    IPC.AGENT.REMOVE_ICON,
  ));

  // Clubhouse permissions (#2971): the user's own surface, so no grant check applies.
  ipcMain.handle(IPC.AGENT.GET_GRANT_TOOLS, withHostSender(() => grantToolMap(), IPC.AGENT.GET_GRANT_TOOLS));
  ipcMain.handle(IPC.AGENT.GET_GRANTS, withHostValidatedArgs([stringArg(), stringArg()],
    async (_event, projectPath, agentId) => readAgentGrants(projectPath, agentId), IPC.AGENT.GET_GRANTS));
  ipcMain.handle(IPC.AGENT.SET_GRANT, withHostValidatedArgs([stringArg(), stringArg(), objectArg<Omit<GrantChange, 'by' | 'at'>>()],
    async (_event, projectPath, agentId, change) => setAgentGrant(projectPath, agentId, change), IPC.AGENT.SET_GRANT));
  ipcMain.handle(IPC.AGENT.RESET_GRANTS, withHostValidatedArgs([stringArg(), stringArg()],
    async (_event, projectPath, agentId) => resetAgentGrants(projectPath, agentId), IPC.AGENT.RESET_GRANTS));
  ipcMain.handle(IPC.AGENT.UNDO_GRANT_CHANGE, withHostValidatedArgs([stringArg(), stringArg(), stringArg({ maxLength: 128 })],
    async (_event, projectPath, agentId, historyEntryId) => undoAgentGrantChange(projectPath, agentId, historyEntryId), IPC.AGENT.UNDO_GRANT_CHANGE));
  // Permission requests in Needs you (#2970).
  ipcMain.handle(IPC.AGENT.LIST_GRANT_REQUESTS, withHostSender(() => listGrantRequests(), IPC.AGENT.LIST_GRANT_REQUESTS));
  ipcMain.handle(IPC.AGENT.ANSWER_GRANT_REQUEST, withHostValidatedArgs([stringArg({ maxLength: 200 }), booleanArg(), stringArg({ optional: true }), stringArg({ optional: true, maxLength: 64 })],
    async (_event, requestId, allow, updateMode, reviewedDigest) => {
      if (updateMode !== undefined && updateMode !== 'now' && updateMode !== 'when_idle') throw new Error('Invalid update restart choice');
      return answerGrantRequest(requestId, allow, updateMode === 'now' ? 'now' : updateMode === 'when_idle' ? 'when_idle' : undefined, undefined, reviewedDigest);
    }, IPC.AGENT.ANSWER_GRANT_REQUEST));

  ipcMain.handle(IPC.AGENT.GET_DURABLE_CONFIG, withHostValidatedArgs(
    [stringArg(), stringArg(), booleanArg({ optional: true })],
    async (_event, projectPath, agentId, forLaunch) => {
      const remote = remoteDurableTarget(projectPath, agentId);
      if (remote) {
        return (await import('../services/annex-client')).remoteDurableConfig.get(remote.machine, remote.projectId, remote.agentId, forLaunch === true);
      }
      const config = await agentConfig.getDurableConfig(projectPath, agentId, ...(forLaunch ? [{ forLaunch: true }] : []));
      return config ? withSavedAccess(config, projectPath) : config;
    },
    IPC.AGENT.GET_DURABLE_CONFIG,
  ));

  // `typed` (#5335): resolve with a DurableConfigUpdateResult for every outcome. Without it,
  // exactly as before: resolve with nothing, or reject with the original error.
  ipcMain.handle(IPC.AGENT.UPDATE_DURABLE_CONFIG, withHostValidatedArgs(
    [stringArg(), stringArg(), objectArg<DurableConfigUpdates>(), booleanArg({ optional: true })],
    async (_event, projectPath, agentId, updates, typed) => {
      if (typed !== true) {
        const remote = remoteDurableTarget(projectPath, agentId);
        if (remote) {
          await (await import('../services/annex-client')).remoteDurableConfig.update(remote.machine, remote.projectId, remote.agentId, updates as RemoteDurableConfigPatch);
          return;
        }
        return agentConfig.updateDurableConfig(projectPath, agentId, updates);
      }
      const save = async (): Promise<DurableConfigUpdateResult> => {
        const remote = remoteDurableTarget(projectPath, agentId);
        if (!remote) return agentConfig.updateDurableConfigResult(projectPath, agentId, updates);
        await (await import('../services/annex-client')).remoteDurableConfig.update(remote.machine, remote.projectId, remote.agentId, updates as RemoteDurableConfigPatch);
        // The paired host's reply says nothing about its disk.
        return { ok: true, persistence: 'unknown' };
      };
      // Returned to the caller, not swallowed. Remote and target failures carry no classification of their own.
      return save().catch((error: unknown): DurableConfigUpdateResult =>
        ({ ok: false, kind: 'unclassified', message: error instanceof Error ? error.message : String(error) }));
    },
    IPC.AGENT.UPDATE_DURABLE_CONFIG,
  ));

  ipcMain.handle(IPC.AGENT.REORDER_DURABLE, withHostValidatedArgs(
    [stringArg(), arrayArg(stringArg())],
    async (_event, projectPath, orderedIds) => {
      const result = await agentConfig.reorderDurable(projectPath, orderedIds);
      broadcastSnapshotRefresh();
      return result;
    },
    IPC.AGENT.REORDER_DURABLE,
  ));

  ipcMain.handle(IPC.AGENT.GET_WORKTREE_STATUS, withHostValidatedArgs(
    [stringArg(), stringArg()],
    async (_event, projectPath, agentId) => {
      return agentConfig.getWorktreeStatus(projectPath, agentId);
    },
    IPC.AGENT.GET_WORKTREE_STATUS,
  ));

  // One delete for every mode (#3182): main settles the helpers, stops the
  // agent and deletes it, so a dispose choice can't be lost between steps.
  ipcMain.handle(IPC.AGENT.DELETE_AGENT, withHostValidatedArgs(
    [stringArg(), stringArg(), stringArg(), stringArg({ optional: true }), stringArg({ optional: true })],
    async (_event, projectPath, agentId, mode, helperChoice, previewReference): Promise<AgentDeleteResult> => {
      assertNotDispatcher(projectPath, agentId, 'deleted');
      if (!isAgentDeleteMode(mode)) throw tagError(new Error(`Unknown delete mode: ${mode}`), 'validation');
      if (helperChoice !== undefined && helperChoice !== 'dispose' && helperChoice !== 'keep') {
        throw tagError(new Error(`Unknown helper choice: ${helperChoice}`), 'validation');
      }
      if (previewReference !== undefined) {
        if (mode !== 'save-patch') throw tagError(new Error('Unexpected export preview'), 'validation');
        let dispatched = false;
        try {
          const result = await saveLegacyPatchFromPreview(_event, projectPath, agentId, previewReference, savePath => {
            dispatched = true; return deleteAgent(projectPath, agentId, { mode, savePath, helpers: helperChoice as HelperDeleteChoice | undefined }); });
          if (result?.ok || (result?.helpers?.helperIds?.length ?? 0) > 0) broadcastSnapshotRefresh();
          return result ?? { ok: false, message: 'cancelled' };
        } catch (error) { return { ok: false, message: `${legacyPlainPatchRefusal(error).message} ${dispatched ? 'Deletion did not finish; its effects must be reconciled.' : 'Nothing was stopped or deleted.'}` }; }
      }
      if (mode === 'save-patch') return { ok: false, message: 'Refresh the original export preview before saving. Nothing was stopped or deleted.' };
      // The service records the clubhouse.agent.delete flow, as for a delete over MCP.
      const result = await deleteAgent(projectPath, agentId, { mode, savePath: undefined, helpers: helperChoice as HelperDeleteChoice | undefined });
      // Disposed helpers leave every window even when the agent itself stayed.
      if (result.ok || (result.helpers?.helperIds?.length ?? 0) > 0) broadcastSnapshotRefresh();
      return result;
    },
    IPC.AGENT.DELETE_AGENT,
  ));

  // --- Helpers (#2224) ---

  // Helpers in every registered project (#2514), each with the project its row is in.
  ipcMain.handle(IPC.AGENT.LIST_HELPERS, withHostValidatedArgs(
    [stringArg(), stringArg(), booleanArg({ optional: true }), booleanArg({ optional: true })],
    async (_event, projectPath, agentId, recursive, includeDisposed): Promise<HelperInProject[]> => {
      const entries = (await listHelpersEverywhere(projectPath, agentId, { recursive, includeDisposed }))
        .filter((e) => !e.controllerHelper && !e.config.controllerHelper);
      if (entries.length === 0) return [];
      // telemetry-exempt: without the project list the rows carry their paths only.
      const projects = await projectStore.list().catch((): Project[] => []);
      const key = (p: string) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
      const ids = new Map(projects.map((p) => [key(p.path), p.id] as const));
      return entries.map((e) => ({ projectId: ids.get(key(e.projectPath)), projectPath: e.projectPath, config: e.config }));
    },
    IPC.AGENT.LIST_HELPERS,
  ));

  ipcMain.handle(IPC.AGENT.RESOLVE_HELPERS_FOR_DELETE, withHostValidatedArgs(
    [stringArg(), stringArg(), stringArg(), booleanArg({ optional: true })],
    async (_event, projectPath, agentId, choice, dryRun) => {
      if (choice !== 'dispose' && choice !== 'keep') {
        throw new Error(`Unknown helper choice: ${choice}`);
      }
      const result = await agentConfig.resolveHelpersForDelete(projectPath, agentId, choice, { dryRun });
      if (!dryRun && result.ok && (result.helperIds?.length ?? 0) > 0) broadcastSnapshotRefresh();
      return result;
    },
    IPC.AGENT.RESOLVE_HELPERS_FOR_DELETE,
  ));

  // --- Disposing helpers from the UI (#2232) ---

  ipcMain.handle(IPC.AGENT.GET_DISPOSE_CHECKS, withHostValidatedArgs(
    [stringArg(), stringArg()],
    async (_event, projectPath, agentId) => agentConfig.getDisposeChecks(projectPath, agentId),
    IPC.AGENT.GET_DISPOSE_CHECKS,
  ));

  ipcMain.handle(IPC.AGENT.DISPOSE_HELPER, withHostValidatedArgs(
    [stringArg(), stringArg(), booleanArg({ optional: true }), objectArg<HelperDisposeChecks>({
      optional: true,
      validate: (v, name) => {
        if (!Number.isInteger(v.dirty) || !Number.isInteger(v.unpushed)) throw new Error(`${name} must have whole-number dirty and unpushed counts`);
      },
    })],
    async (_event, projectPath, agentId, force, seen) => {
      const result = await disposeHelperForUser(projectPath, agentId, { force: force === true, seen });
      if (result.ok) broadcastSnapshotRefresh();
      return result;
    },
    IPC.AGENT.DISPOSE_HELPER,
  ));

  ipcMain.handle(IPC.AGENT.REPORT_DISPOSE_DECISION, withHostValidatedArgs(
    [stringArg(), stringArg(), stringArg()],
    async (_event, projectPath, helperId, decision) => {
      if (decision !== 'disposed' && decision !== 'declined') throw new Error(`Unknown decision: ${decision}`);
      return reportDisposeDecision(projectPath, helperId, decision);
    },
    IPC.AGENT.REPORT_DISPOSE_DECISION,
  ));

  // --- Helper starts waiting on the user (#2234) ---

  ipcMain.handle(IPC.AGENT.LIST_HELPER_START_REQUESTS, withHostSender(() => listStartRequests(), IPC.AGENT.LIST_HELPER_START_REQUESTS));

  // Main looks the request up by id within the project and uses it up once;
  // nothing but the two ids comes from the renderer.
  ipcMain.handle(IPC.AGENT.APPROVE_HELPER_START, withHostValidatedArgs(
    [stringArg({ maxLength: 4096 }), stringArg({ maxLength: 200 })],
    async (_event, projectPath, requestId) => {
      const result = await approveHelperStart(projectPath, requestId);
      if (result.ok) broadcastSnapshotRefresh();
      return result;
    },
    IPC.AGENT.APPROVE_HELPER_START,
  ));

  ipcMain.handle(IPC.AGENT.DECLINE_HELPER_START, withHostValidatedArgs(
    [stringArg({ maxLength: 4096 }), stringArg({ maxLength: 200 })],
    async (_event, projectPath, requestId) => declineHelperStart(projectPath, requestId),
    IPC.AGENT.DECLINE_HELPER_START,
  ));


  ipcMain.handle(IPC.AGENT.REMOVE_DISPOSED, withHostValidatedArgs(
    [stringArg(), stringArg()],
    async (_event, projectPath, agentId) => {
      const config = await agentConfig.getDurableConfig(projectPath, agentId);
      if (!config) return { ok: true, message: 'Already removed' };
      if (!isDisposedAgent(config)) return { ok: false, message: `${config.name} isn't deleted` };
      const result = await agentConfig.deleteUnregister(projectPath, agentId);
      // Its own disposed helpers (a helper that orchestrated) have no card left either (#3186).
      if (result.ok) await removeDisposedHelpersOf(projectPath, agentId);
      if (result.ok) broadcastSnapshotRefresh();
      return result;
    },
    IPC.AGENT.REMOVE_DISPOSED,
  ));

  ipcMain.handle(IPC.AGENT.REMOVE_DISPOSED_MANY, withHostValidatedArgs(
    [arrayArg(objectArg<{ projectPath: string; agentId: string }>({
      validate: (v, name) => {
        if (typeof v.projectPath !== 'string' || typeof v.agentId !== 'string' || !v.projectPath || !v.agentId) {
          throw new Error(`${name} needs a projectPath and an agentId`);
        }
      },
    }), { maxLength: 5000 })],
    async (_event, entries): Promise<RemoveDisposedManyResult> => {
      let removed = 0;
      const failed: RemoveDisposedManyResult['failed'] = [];
      for (const { projectPath, agentId } of entries) {
        const config = await agentConfig.getDurableConfig(projectPath, agentId);
        if (!config) continue;
        if (!isDisposedAgent(config)) { failed.push({ agentId, message: `${config.name} isn't deleted` }); continue; }
        const result = await agentConfig.deleteUnregister(projectPath, agentId);
        if (!result.ok) { failed.push({ agentId, message: result.message }); continue; }
        removed++;
        await removeDisposedHelpersOf(projectPath, agentId);
      }
      if (removed > 0) broadcastSnapshotRefresh();
      return { removed, failed };
    },
    IPC.AGENT.REMOVE_DISPOSED_MANY,
  ));

  // --- Orchestration policy (#2228) ---

  ipcMain.handle(IPC.AGENT.GET_ORCHESTRATION_POLICY, withHostValidatedArgs(
    [stringArg(), stringArg()],
    async (_event, projectPath, agentId) => orchestrationPolicy.getOrchestrationPolicy(projectPath, agentId),
    IPC.AGENT.GET_ORCHESTRATION_POLICY,
  ));

  ipcMain.handle(IPC.AGENT.SET_ORCHESTRATION_POLICY, withHostValidatedArgs(
    [stringArg(), stringArg(), objectArg<Record<string, unknown>>()],
    async (_event, projectPath, agentId, patch) => {
      assertNotDispatcher(projectPath, agentId, 'given orchestration settings');
      const result = await orchestrationPolicy.setOrchestrationPolicy(projectPath, agentId, patch);
      if (result.ok) broadcastSnapshotRefresh();
      return result;
    },
    IPC.AGENT.SET_ORCHESTRATION_POLICY,
  ));

  ipcMain.handle(IPC.AGENT.TURN_OFF_ORCHESTRATION, withHostValidatedArgs(
    [stringArg(), stringArg(), stringArg(), booleanArg({ optional: true })],
    async (_event, projectPath, agentId, choice, force) => {
      assertNotDispatcher(projectPath, agentId, 'given orchestration settings');
      if (choice !== 'keep' && choice !== 'dispose' && choice !== 'cancel') {
        throw new Error(`Unknown choice: ${choice}`);
      }
      const result = await orchestrationPolicy.turnOffOrchestration(projectPath, agentId, choice, { force });
      if (result.ok && !result.cancelled) broadcastSnapshotRefresh();
      return result;
    },
    IPC.AGENT.TURN_OFF_ORCHESTRATION,
  ));

  ipcMain.handle(IPC.AGENT.RESOLVE_HELPER_ACCESS, withHostValidatedArgs(
    [stringArg(), stringArg(), stringArg({ optional: true })],
    async (_event, projectPath, agentId, helperProvider) =>
      orchestrationPolicy.resolveHelperLaunchSettings(projectPath, agentId, { helperProvider }),
    IPC.AGENT.RESOLVE_HELPER_ACCESS,
  ));

  // --- Orchestrator-based handlers ---

  ipcMain.handle(IPC.AGENT.SPAWN_AGENT, withHostValidatedArgs(
    [objectArg<SpawnAgentParams>({
      validate: (v, name) => {
        if (typeof v.agentId !== 'string' || !v.agentId) throw new Error(`${name}.agentId must be a non-empty string`);
        if (typeof v.projectPath !== 'string' || !v.projectPath) throw new Error(`${name}.projectPath must be a non-empty string`);
        if (typeof v.cwd !== 'string' || !v.cwd) throw new Error(`${name}.cwd must be a non-empty string`);
        if (typeof v.kind !== 'string' || !v.kind) throw new Error(`${name}.kind must be a non-empty string`);
        if (v.name !== undefined && (typeof v.name !== 'string' || !v.name.trim() || v.name.length > 200)) throw new Error(`${name}.name must be a name up to 200 characters`);
        if (v.parentAgentId !== undefined && (typeof v.parentAgentId !== 'string' || !v.parentAgentId || v.parentAgentId.length > 200)) throw new Error(`${name}.parentAgentId must be an agent id`);
        if (v.access !== undefined && !isAccessLevel(v.access)) throw new Error(`${name}.access must be an access level`);
        if (v.managedTemplate !== undefined) {
          const t = v.managedTemplate as { id?: unknown; agentName?: unknown; addParts?: unknown; removeParts?: unknown } | null;
          if (!t || typeof t.id !== 'string' || !t.id || t.id.length > 128 || typeof t.agentName !== 'string' || t.agentName.length > 200) {
            throw new Error(`${name}.managedTemplate must be { id, agentName }`);
          }
          // One launch's part changes (#2928): part ids, a bounded few. Main checks each against the library.
          for (const key of ['addParts', 'removeParts'] as const) {
            const ids = t[key];
            if (ids === undefined) continue;
            if (!Array.isArray(ids) || ids.length > MAX_QUICK_RUN_CHANGES || ids.some((id) => typeof id !== 'string' || !id || id.length > 128)) {
              throw new Error(`${name}.managedTemplate.${key} must be at most ${MAX_QUICK_RUN_CHANGES} part ids`);
            }
          }
          if (v.kind !== 'quick') throw new Error(`${name}.managedTemplate is for quick agents`);
        }
      },
    })],
    async (_event, params) => {
      try {
        // Provenance is main-owned. A desktop start is the person even when
        // it uses a durable agent's worktree and quick-agent defaults.
        // A helper someone starts here shows them its prompts.
        await agentSystem.spawnAgent({ ...params, unattended: false, ...(params.kind === 'quick' && { quickOwner: { kind: 'user' }, chain: [] }) });
      } catch (err) {
        const logRedactor = new LogRedactor();
        logRedactor.remember(params);
        appLog('core:ipc', 'error', 'Agent spawn failed', {
          meta: {
            agentId: params.agentId,
            kind: params.kind,
            orchestrator: params.orchestrator,
            error: logRedactor.text(err instanceof Error ? err.message : String(err)),
            stack: err instanceof Error && err.stack ? logRedactor.text(err.stack) : undefined,
          },
        });
        throw err;
      }
    },
    IPC.AGENT.SPAWN_AGENT,
  ));

  ipcMain.handle(IPC.AGENT.SWITCH_RUNTIME, withHostValidatedArgs(
    [stringArg(), stringArg(), stringArg()],
    async (_event, projectId, agentId, mode) => {
      const version = runtimeProjects.projectRegistryMutationState();
      const dispatcherProject = projectId === DISPATCHER_PROJECT_ID;
      const project = dispatcherProject
        ? dispatcher.isDispatcherEnabled() ? { id: DISPATCHER_PROJECT_ID, name: 'Dispatcher', path: dispatcher.getDispatcherChatPath() } : undefined
        : (await runtimeProjects.list()).find((entry) => entry.id === projectId);
      if (!project) throw new Error('Project not found');
      const assertCurrent = () => {
        const now = runtimeProjects.projectRegistryMutationState();
        if (now.pending || now.generation !== version.generation) throw new Error('Project changed. Refresh before switching runtime.');
        if (dispatcherProject && (!dispatcher.isDispatcherEnabled() || dispatcher.getDispatcherChatPath() !== project.path)) throw new Error('The Dispatcher changed. Refresh before switching runtime.');
      };
      assertCurrent();
      const result = await switchDurableAgentRuntime(project, agentId, mode as RuntimeMode, assertCurrent);
      broadcastSnapshotRefresh();
      return result;
    },
    IPC.AGENT.SWITCH_RUNTIME,
  ));

  ipcMain.handle(IPC.AGENT.KILL_AGENT, withHostValidatedArgs(
    [stringArg(), stringArg(), booleanArg({ optional: true }), booleanArg({ optional: true })],
    async (_event, agentId, projectPath, waitForExit, quickAutoExit) => {
      await agentSystem.killAgent(agentId, projectPath, undefined, 'user', { waitForExit, ...(quickAutoExit && { quickAutoExit: true }) });
    },
    IPC.AGENT.KILL_AGENT,
  ));

  ipcMain.handle(IPC.AGENT.READ_QUICK_SUMMARY, withHostValidatedArgs(
    [stringArg()],
    async (_event, agentId) => {
      return readQuickSummary(agentId);
    },
    IPC.AGENT.READ_QUICK_SUMMARY,
  ));

  // Finished quick agents (#2467). Every window, and Annex, hears each change.
  onFinishedQuickAgentsChange((change) => broadcastToAllWindows(IPC.AGENT.FINISHED_QUICK_CHANGED, change));

  ipcMain.handle(IPC.AGENT.FINISHED_QUICK_HYDRATE, withHostValidatedArgs([objectArg()], (_event, legacy: unknown) =>
    hydrateFinishedQuickAgents(legacy),
  IPC.AGENT.FINISHED_QUICK_HYDRATE,
  ));

  ipcMain.handle(IPC.AGENT.FINISHED_QUICK_APPLY, withHostValidatedArgs(
    [stringArg({ maxLength: 128 }), numberArg({ integer: true, min: 1 }), objectArg()],
    (_event, clientId: string, seq: number, rawOp: unknown) => {
      const op = parseFinishedQuickAgentOp(rawOp);
      if (!op) throw new Error('Invalid finished quick agent op');
      applyFinishedQuickAgentChange(op, { clientId, seq });
    },
    IPC.AGENT.FINISHED_QUICK_APPLY,
  ));

  ipcMain.handle(IPC.AGENT.GET_MODEL_OPTIONS, withHostValidatedArgs(
    [stringArg(), stringArg({ optional: true })],
    async (_event, projectPath, orchestrator) => {
      const provider = await agentSystem.resolveOrchestrator(projectPath, orchestrator);
      return provider.getModelOptions();
    },
    IPC.AGENT.GET_MODEL_OPTIONS,
  ));

  ipcMain.handle(IPC.AGENT.GET_CONTEXT_WINDOW_OPTIONS, withHostValidatedArgs(
    [stringArg({ minLength: 0 }), stringArg({ optional: true }), stringArg({ optional: true })],
    async (_event, projectPath, orchestrator, model) => contextWindowOptionsFor(projectPath, orchestrator, model),
    IPC.AGENT.GET_CONTEXT_WINDOW_OPTIONS,
  ));

  ipcMain.handle(IPC.AGENT.CHECK_ORCHESTRATOR, withHostValidatedArgs(
    [stringArg({ optional: true }), stringArg({ optional: true })],
    async (_event, projectPath, orchestrator) => {
      return agentSystem.checkAvailability(projectPath, orchestrator);
    },
    IPC.AGENT.CHECK_ORCHESTRATOR,
  ));

  ipcMain.handle(IPC.AGENT.GET_ORCHESTRATORS, withHostSender(async () => {
    return agentSystem.getAvailableOrchestrators();
  }, IPC.AGENT.GET_ORCHESTRATORS));

  ipcMain.handle(IPC.AGENT.GET_SUMMARY_INSTRUCTION, withHostValidatedArgs(
    [stringArg()],
    async (_event, agentId) => {
      return buildSummaryInstruction(agentId);
    },
    IPC.AGENT.GET_SUMMARY_INSTRUCTION,
  ));

  // A remote run (#4668) is read from the host's run records over the pinned connection.
  ipcMain.handle(IPC.AGENT.READ_TRANSCRIPT, withHostValidatedArgs(
    [stringArg()],
    async (_event, agentId) => {
      const remote = remoteRunTarget(agentId);
      if (remote) return (await import('../services/annex-client')).remoteRunTranscript.full(remote.machine, remote.agentId);
      return headlessManager.readTranscript(agentId);
    },
    IPC.AGENT.READ_TRANSCRIPT,
  ));

  ipcMain.handle(IPC.AGENT.GET_TRANSCRIPT_INFO, withHostValidatedArgs(
    [stringArg()],
    async (_event, agentId) => {
      const remote = remoteRunTarget(agentId);
      if (remote) return (await import('../services/annex-client')).remoteRunTranscript.info(remote.machine, remote.agentId);
      return headlessManager.getTranscriptInfo(agentId);
    },
    IPC.AGENT.GET_TRANSCRIPT_INFO,
  ));

  ipcMain.handle(IPC.AGENT.READ_TRANSCRIPT_PAGE, withHostValidatedArgs(
    [stringArg(), numberArg({ integer: true, min: 0 }), numberArg({ integer: true, min: 1 })],
    async (_event, agentId, offset, limit) => {
      const remote = remoteRunTarget(agentId);
      if (remote) return (await import('../services/annex-client')).remoteRunTranscript.page(remote.machine, remote.agentId, offset, limit);
      return headlessManager.readTranscriptPage(agentId, offset, limit);
    },
    IPC.AGENT.READ_TRANSCRIPT_PAGE,
  ));

  ipcMain.handle(IPC.AGENT.READ_TRANSCRIPT_FROM, withHostValidatedArgs(
    [stringArg(), numberArg({ integer: true, min: 0 })],
    async (_event, agentId, cursor) => {
      const remote = remoteRunTarget(agentId);
      if (remote) return (await import('../services/annex-client')).remoteRunTranscript.from(remote.machine, remote.agentId, cursor);
      return headlessManager.readTranscriptFrom(agentId, cursor);
    },
    IPC.AGENT.READ_TRANSCRIPT_FROM,
  ));

  // --- Session management handlers ---

  ipcMain.handle(
    IPC.AGENT.LIST_SESSIONS,
    withHostValidatedArgs(
      [stringArg(), stringArg(), stringArg({ optional: true })],
      async (_event, projectPath, agentId, orchestrator) => {
        return agentSystem.listSessions(projectPath, agentId, orchestrator);
      },
      IPC.AGENT.LIST_SESSIONS,
    ),
  );

  ipcMain.handle(
    IPC.AGENT.UPDATE_SESSION_NAME,
    withHostValidatedArgs(
      [stringArg(), stringArg(), stringArg(), stringArg({ optional: true })],
      async (_event, projectPath, agentId, sessionId, friendlyName) => {
        return agentConfig.updateSessionName(projectPath, agentId, sessionId, friendlyName ?? null);
      },
      IPC.AGENT.UPDATE_SESSION_NAME,
    ),
  );

  // --- Session transcript handlers ---

  ipcMain.handle(
    IPC.AGENT.READ_SESSION_TRANSCRIPT,
    withHostValidatedArgs(
      [stringArg(), stringArg(), stringArg(), numberArg({ integer: true, min: 0 }), numberArg({ integer: true, min: 1 }), stringArg({ optional: true })],
      async (_event, projectPath, agentId, sessionId, offset, limit, orchestrator) => {
        try {
          const config = await agentConfig.getDurableConfig(projectPath, agentId);
          const provider = await agentSystem.resolveOrchestrator(projectPath, orchestrator || config?.orchestrator);
          if (!isSessionCapable(provider)) return null;
          const cwd = config?.worktreePath || projectPath;
          const rawEvents = await provider.readSessionTranscript(sessionId, cwd);
          if (!rawEvents) return null;
          const events = normalizeSessionEvents(rawEvents);
          return paginateEvents(events, offset, limit);
        } catch (err) {
          appLog('core:ipc', 'warn', 'Failed to read session transcript', {
            meta: { agentId, sessionId, error: err instanceof Error ? err.message : String(err) },
          });
          return null;
        }
      },
      IPC.AGENT.READ_SESSION_TRANSCRIPT,
    ),
  );

  ipcMain.handle(
    IPC.AGENT.GET_SESSION_SUMMARY,
    withHostValidatedArgs(
      [stringArg(), stringArg(), stringArg(), stringArg({ optional: true })],
      async (_event, projectPath, agentId, sessionId, orchestrator) => {
        // Local per-stage timing (#2277): counts and durations only, never content or paths
        const timing: Record<string, unknown> = {};
        const start = performance.now();
        let mark = start;
        const lap = () => { const now = performance.now(); const ms = Math.round(now - mark); mark = now; return ms; };
        try {
          const config = await agentConfig.getDurableConfig(projectPath, agentId);
          const provider = await agentSystem.resolveOrchestrator(projectPath, orchestrator || config?.orchestrator);
          timing.provider = provider?.id;
          if (!isSessionCapable(provider)) return null;
          const cwd = config?.worktreePath || projectPath;
          timing.resolveMs = lap();
          const stats: TranscriptReadStats = {};
          const rawEvents = await provider.readSessionTranscript(sessionId, cwd, { maxBytes: SUMMARY_TRANSCRIPT_MAX_BYTES, stats });
          timing.transcriptMs = lap();
          Object.assign(timing, roundStats(stats));
          if (!rawEvents) return null;
          timing.rawEvents = rawEvents.length;
          const events = normalizeSessionEvents(rawEvents);
          const summary = buildSessionSummary(events, provider.id);
          timing.summarizeMs = lap();
          return summary;
        } catch (err) {
          timing.failed = true;
          appLog('core:ipc', 'warn', 'Failed to get session summary', {
            meta: { agentId, sessionId, error: err instanceof Error ? err.message : String(err) },
          });
          return null;
        } finally {
          timing.totalMs = Math.round(performance.now() - start);
          appLog('core:ipc', 'debug', 'Session summary timing', { meta: timing });
        }
      },
      IPC.AGENT.GET_SESSION_SUMMARY,
    ),
  );

  // ── Durable (PTY) agent permission queue ───────────────────────────
  // Desktop-local approve/deny for hook-driven permission requests. Before
  // this existed the queue could only be resolved by a connected Annex/iOS
  // client, so durable agents stalled for the full queue timeout and then
  // re-prompted forever (issue #1553).

  ipcMain.handle(IPC.AGENT.LIST_PENDING_PERMISSIONS, withHostValidatedArgs(
    [stringArg({ optional: true })],
    async (_event, agentId) => (
      agentId === undefined
        ? permissionQueue.listPending()
        : permissionQueue.listPendingForAgent(agentId)
    ),
    IPC.AGENT.LIST_PENDING_PERMISSIONS,
  ));

  ipcMain.handle(IPC.AGENT.RESOLVE_PENDING_PERMISSION, withHostValidatedArgs(
    [stringArg(), stringArg(), stringArg()],
    async (_event, agentId, requestId, decision) => {
      // `decision` is validated as a non-empty string by withValidatedArgs;
      // narrow it to the two legal values before it reaches the queue.
      if (decision !== 'allow' && decision !== 'deny') {
        appLog('core:ipc', 'warn', 'Rejected permission decision (invalid value)', {
          meta: { agentId, requestId, decision },
        });
        return { status: 'rejected' as const, reason: 'invalid_decision' as const };
      }

      // The agent must still be registered with a live hook session. A
      // requestId for an agent this app no longer owns is not resolvable.
      if (!agentRegistry.get(agentId)) {
        appLog('core:ipc', 'warn', 'Rejected permission decision (unknown agent)', {
          meta: { agentId, requestId, decision },
        });
        return { status: 'rejected' as const, reason: 'unknown_agent' as const };
      }

      // expectedAgentId binds the requestId to the claimed agent, so a stray
      // or guessed requestId can't approve a different agent's tool call.
      return permissionQueue.resolvePermissionDetailed(requestId, decision, {
        expectedAgentId: agentId,
        source: 'desktop',
      });
    },
    IPC.AGENT.RESOLVE_PENDING_PERMISSION,
  ));

  // ── Backup & recovery ──────────────────────────────────────────────

  ipcMain.handle(IPC.AGENT.GET_BACKUP_INFO, withHostValidatedArgs(
    [stringArg()],
    async (_event, projectPath) => {
      return agentConfig.getBackupInfo(projectPath);
    },
    IPC.AGENT.GET_BACKUP_INFO,
  ));

  ipcMain.handle(IPC.AGENT.RESTORE_FROM_BACKUP, withHostValidatedArgs(
    [stringArg()],
    async (_event, projectPath) => {
      const result = await agentConfig.restoreFromBackup(projectPath);
      if (result.restoredCount > 0) broadcastSnapshotRefresh();
      return result;
    },
    IPC.AGENT.RESTORE_FROM_BACKUP,
  ));
}
