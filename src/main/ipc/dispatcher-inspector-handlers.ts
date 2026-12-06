/**
 * IPC for the Dispatcher inspector (#3912). Each handler checks Dispatcher
 * debug in main first, from the saved experimental settings, and refuses with
 * `dispatcher_inspector:debug_off` when it is off: the renderer's own idea of
 * the switch is never trusted, and a stable build reads it as off.
 *
 * Read-only and local only (no Annex route). What is read never reaches logs
 * or telemetry: a failure logs the operation and an error code, nothing else,
 * and rejects with that code alone.
 */
import { ipcMain } from 'electron';
import { IPC } from '../../shared/ipc-channels';
import type { DispatcherRole } from '../../shared/dispatcher-behavior';
import type { InspectorRoleSession } from '../../shared/dispatcher-inspector';
import { getAllProviders } from '../orchestrators';
import { appLog } from '../services/log-service';
import { getDispatcherRoleAgent } from '../services/dispatcher/dispatcher-service';
import { agentRegistry } from '../services/agent-registry';
import { listHelpersEverywhere } from '../services/helper-index';
import { isTrackedScribePassHelper } from '../services/scribe/scribe-helper-tracker';
import { getScribeStore } from '../services/scribe/scribe-store';
import { getDispatcherChatPath, getDispatcherMemoryPath, getDispatcherPath } from '../services/dispatcher/dispatcher-paths';
import {
  assertDispatcherDebugOn, inspectHelpers, inspectInstructions, inspectMemoryAccess, inspectMemoryIndex,
  inspectMemoryPage, inspectScribeDetail, inspectSkill, inspectSkills, InspectorError,
  type InspectorContext, type InspectorHelperSourceEntry, type InspectorScribeDataSource,
} from '../services/dispatcher/dispatcher-inspector';

const NS = 'core:dispatcher';

/**
 * A role's CLIs and session start. Saved is what its record names (what the
 * next start writes); running is what the agent registry holds for its live
 * session. The session start is the later of its spawn and its last clear
 * (Clear chat, Start fresh, /clear). Nothing is guessed: a role that isn't
 * running has null for both.
 */
export function roleSession(role: DispatcherRole): InspectorRoleSession {
  const agent = getDispatcherRoleAgent(role);
  if (!agent) return { saved: null, running: null, startedAt: null };
  const registration = agentRegistry.get(agent.agentId);
  return {
    saved: agent.savedProvider,
    running: registration?.orchestrator ?? null,
    startedAt: registration ? agentRegistry.conversationStartedAt(agent.agentId) : null,
  };
}

async function listControllerHelpersForInspector(): Promise<InspectorHelperSourceEntry[]> {
  const controller = getDispatcherRoleAgent('work');
  if (!controller) return [];
  const entries = await listHelpersEverywhere(getDispatcherPath(), controller.agentId, { includeDisposed: true });
  return entries
    .filter((entry) => entry.controllerHelper === true || entry.config.controllerHelper === true)
    .map((entry) => {
      const registration = agentRegistry.get(entry.config.id);
      return {
        config: entry.config,
        controllerHelper: true as const,
        running: !!registration,
        runningProvider: registration?.orchestrator ?? null,
        startedAt: registration ? agentRegistry.conversationStartedAt(entry.config.id) : null,
      };
    });
}

function scribeDataForInspector(): InspectorScribeDataSource {
  const store = getScribeStore();
  return {
    listScribes: () => store.listScribes(),
    getScribe: (scribeId) => store.getScribe(scribeId),
    getCounts: (scribeId) => store.getScribeRecordCounts(scribeId),
    readRecentEpisodes: async (scribeId, limit) => (await store.readEpisodes({ scribeId, limit, order: 'desc' })).items,
    isAgentRunning: (agentId) => !!agentRegistry.get(agentId),
    isTrackedScribePassHelper,
  };
}

export function inspectorContext(): InspectorContext {
  return {
    folders: { work: getDispatcherPath(), chat: getDispatcherChatPath() },
    memoryRoot: getDispatcherMemoryPath(),
    providers: getAllProviders(),
    session: roleSession,
    listControllerHelpers: listControllerHelpersForInspector,
    scribeData: scribeDataForInspector(),
  };
}

/** Gate, then run; a failure is logged and rethrown as its code only. */
async function guarded<T>(op: string, run: (ctx: InspectorContext) => Promise<T>): Promise<T> {
  try {
    assertDispatcherDebugOn();
    return await run(inspectorContext());
  } catch (err) {
    const inspectorError = err instanceof InspectorError ? err : new InspectorError('unreadable');
    // telemetry-exempt: a debug-only read; the code is logged, never the content or the path
    appLog(NS, inspectorError.code === 'debug_off' ? 'info' : 'warn', 'Dispatcher inspector read refused', {
      meta: { op, code: inspectorError.code, ...(!(err instanceof InspectorError) && { errno: (err as NodeJS.ErrnoException)?.code ?? 'unknown' }) },
    });
    throw new Error(inspectorError.message);
  }
}

/** Registered once, by registerDispatcherHandlers. */
export function registerDispatcherInspectorHandlers(): void {
  ipcMain.handle(IPC.DISPATCHER.INSPECT_INSTRUCTIONS, () => guarded('instructions', inspectInstructions));
  ipcMain.handle(IPC.DISPATCHER.INSPECT_SKILLS, () => guarded('skills', inspectSkills));
  // Arguments are checked after the gate (by the service), so an off switch refuses everything alike.
  ipcMain.handle(IPC.DISPATCHER.INSPECT_SKILL, (_event, role: unknown, name: unknown) =>
    guarded('skill', (ctx) => inspectSkill(ctx, role as DispatcherRole, name as string)));
  ipcMain.handle(IPC.DISPATCHER.INSPECT_MEMORY_INDEX, () => guarded('memory_index', inspectMemoryIndex));
  ipcMain.handle(IPC.DISPATCHER.INSPECT_MEMORY_PAGE, (_event, page: unknown) =>
    guarded('memory_page', (ctx) => inspectMemoryPage(ctx, page as string)));
  ipcMain.handle(IPC.DISPATCHER.INSPECT_MEMORY_ACCESS, () => guarded('memory_access', inspectMemoryAccess));
  ipcMain.handle(IPC.DISPATCHER.INSPECT_HELPERS, () => guarded('helpers', inspectHelpers));
  ipcMain.handle(IPC.DISPATCHER.INSPECT_SCRIBE_DETAIL, (_event, scribeId: unknown) =>
    guarded('scribe_detail', (ctx) => inspectScribeDetail(ctx, scribeId as string)));
}

