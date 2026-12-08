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
import { withHostSender } from './validation';
import type { DispatcherRole } from '../../shared/dispatcher-behavior';
import type { InspectorRoleSession } from '../../shared/dispatcher-inspector';
import type { DispatcherHelperSummary } from '../../shared/helper-ownership';
import { helperOwnershipStatus, helperTask } from '../services/helper-ownership/helper-tap-watcher';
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
  MAX_PASS_HELPERS_LISTED, RECENT_DISPOSED_HELPER_WINDOW_MS,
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

const SCRIBE_PASS_PREFIX_RE = /^scribe-(.+)-p\d+$/;

function createdTimeMs(iso: string | undefined): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

async function listControllerHelpersForInspector(): Promise<InspectorHelperSourceEntry[]> {
  const controller = getDispatcherRoleAgent('work');
  if (!controller) return [];
  const entries = await listHelpersEverywhere(getDispatcherPath(), controller.agentId, { includeDisposed: true });
  const nowMs = Date.now();
  const mapped: InspectorHelperSourceEntry[] = entries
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

  // Sort newest first (live before disposed) and cap accumulated disposed pass helpers per scribe
  // plus prune stale disposed generic helpers early so long-running sessions stay bounded.
  mapped.sort((a, b) =>
    Number(b.running) - Number(a.running)
    || Number(!b.config.disposedAt) - Number(!a.config.disposedAt)
    || createdTimeMs(b.config.createdAt) - createdTimeMs(a.config.createdAt)
    || a.config.id.localeCompare(b.config.id));

  const disposedPassesPerScribe = new Map<string, number>();
  const bounded: InspectorHelperSourceEntry[] = [];
  for (const entry of mapped) {
    if (entry.running || !entry.config.disposedAt) {
      bounded.push(entry);
      continue;
    }
    const passMatch = SCRIBE_PASS_PREFIX_RE.exec(entry.config.name);
    if (entry.config.scribe === true || passMatch) {
      const key = passMatch?.[1] ?? '__other_scribe__';
      const seen = disposedPassesPerScribe.get(key) ?? 0;
      // Keep one extra entry over MAX_PASS_HELPERS_LISTED so inspectScribeDetail accurately reports truncation.
      if (seen > MAX_PASS_HELPERS_LISTED) continue;
      disposedPassesPerScribe.set(key, seen + 1);
      bounded.push(entry);
      continue;
    }
    const disposedMs = createdTimeMs(entry.config.disposedAt);
    if (disposedMs > 0 && nowMs - disposedMs <= RECENT_DISPOSED_HELPER_WINDOW_MS) {
      bounded.push(entry);
    }
  }
  return bounded;
}

function scribeDataForInspector(): InspectorScribeDataSource {
  const store = getScribeStore();
  return {
    listScribes: () => store.listScribes(),
    getScribe: (scribeId) => store.getScribe(scribeId),
    getOpenFindingsCount: (scribeId) => store.getOpenFindingsCount(scribeId),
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

/**
 * The Dispatcher's live controller helpers for the sidebar's Helpers row
 * (helper ownership): each one's name, task, state and time in that state,
 * and taps waiting for its owner. Scribes and disposed helpers are left out.
 * Not debug-gated: it is the normal sidebar's, and shows no content.
 */
export async function listDispatcherHelperSummaries(): Promise<DispatcherHelperSummary[]> {
  const entries = await listControllerHelpersForInspector();
  return entries
    .filter((e) => !e.config.disposedAt && e.config.scribe !== true && !SCRIBE_PASS_PREFIX_RE.test(e.config.name) && !isTrackedScribePassHelper(e.config.id))
    .map((e) => ({
      agentId: e.config.id,
      name: e.config.name,
      task: helperTask(e.config.id) ?? (e.config.pendingTask ? e.config.pendingTask.replace(/\s+/g, ' ').trim().slice(0, 160) : null),
      status: helperOwnershipStatus(e.config.id, e.running),
    }));
}

/** Registered once, by registerDispatcherHandlers. */
export function registerDispatcherInspectorHandlers(): void {
  ipcMain.handle(IPC.DISPATCHER.HELPER_SUMMARIES, withHostSender(async () => {
    try {
      return await listDispatcherHelperSummaries();
    } catch (err) {
      // telemetry-exempt: the row shows nothing until the next read
      appLog(NS, 'warn', 'Could not list the Dispatcher helpers', { meta: { errno: (err as NodeJS.ErrnoException)?.code ?? 'unknown' } });
      return [];
    }
  }, IPC.DISPATCHER.HELPER_SUMMARIES));
  ipcMain.handle(IPC.DISPATCHER.INSPECT_INSTRUCTIONS, withHostSender(() => guarded('instructions', inspectInstructions), IPC.DISPATCHER.INSPECT_INSTRUCTIONS));
  ipcMain.handle(IPC.DISPATCHER.INSPECT_SKILLS, withHostSender(() => guarded('skills', inspectSkills), IPC.DISPATCHER.INSPECT_SKILLS));
  // Arguments are checked after the gate (by the service), so an off switch refuses everything alike.
  ipcMain.handle(IPC.DISPATCHER.INSPECT_SKILL, withHostSender((_event, role: unknown, name: unknown) =>
    guarded('skill', (ctx) => inspectSkill(ctx, role as DispatcherRole, name as string)), IPC.DISPATCHER.INSPECT_SKILL));
  ipcMain.handle(IPC.DISPATCHER.INSPECT_MEMORY_INDEX, withHostSender(() => guarded('memory_index', inspectMemoryIndex), IPC.DISPATCHER.INSPECT_MEMORY_INDEX));
  ipcMain.handle(IPC.DISPATCHER.INSPECT_MEMORY_PAGE, withHostSender((_event, page: unknown) =>
    guarded('memory_page', (ctx) => inspectMemoryPage(ctx, page as string)), IPC.DISPATCHER.INSPECT_MEMORY_PAGE));
  ipcMain.handle(IPC.DISPATCHER.INSPECT_MEMORY_ACCESS, withHostSender(() => guarded('memory_access', inspectMemoryAccess), IPC.DISPATCHER.INSPECT_MEMORY_ACCESS));
  ipcMain.handle(IPC.DISPATCHER.INSPECT_HELPERS, withHostSender(() => guarded('helpers', inspectHelpers), IPC.DISPATCHER.INSPECT_HELPERS));
  ipcMain.handle(IPC.DISPATCHER.INSPECT_SCRIBE_DETAIL, withHostSender((_event, scribeId: unknown) =>
    guarded('scribe_detail', (ctx) => inspectScribeDetail(ctx, scribeId as string)), IPC.DISPATCHER.INSPECT_SCRIBE_DETAIL));
}

