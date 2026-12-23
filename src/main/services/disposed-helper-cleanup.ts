/**
 * What happens to disposed helpers after a while. A disposed helper's row is
 * kept for its orchestrator's Helpers card, and nothing else reads it. So a
 * week after the disposal it moves out of agents.json to the project's archive
 * (disposed-helper-archive.ts), once a day.
 *
 * Once the orchestrator is deleted (#3186) the row only fills the "Disposed
 * helpers without an orchestrator" list in Settings. So when an orchestrator is
 * deleted its disposed helpers are archived at once, in every project, and a
 * one-time pass archives the ones left behind before this.
 *
 * All only act on what they can see. A project that can't be read, or a
 * parent project that isn't registered, counts as still holding the
 * orchestrator, and those rows stay for Settings' Remove and Clear all. So does
 * a row that a helper still in use names as its orchestrator.
 *
 * A disposed helper keeps no connection either (#4598): its links end with the
 * disposal, as a deleted agent's do, and a pass after each start ends the ones
 * an earlier version, a crash or a failed write left on.
 */

import * as fsp from 'fs/promises';
import * as path from 'path';
import { app } from 'electron';
import { isDisposedAgent } from '../../shared/agent-helpers';
import { activeAgentLinks } from '../../shared/connection-grants';
import { errorText } from '../../shared/error-text';
import type { DurableAgentConfig } from '../../shared/types';
import * as agentConfig from './agent-config';
import { retainArchivedChats } from './agent-runtime/chat-transcript-retention';
import { onAppEvent } from './app-event-bus';
import { forgetConnectionAgent, forgetConnectionAgents } from './connection-grants';
import { listAllConnectionDirections } from './connection-grants-store';
import { getDispatcherHelpersPath } from './dispatcher/dispatcher-paths';
import { archivableHelpers, archiveHelpers, neededByLiveAgents, readHelperArchive } from './disposed-helper-archive';
import { pathExists } from './fs-utils';
import { appLog } from './log-service';
import * as projectStore from './project-store';

/** Records that the one-time pass finished, so it doesn't run again. */
const DONE_FILE = 'disposed-helpers-cleaned.json';

interface ProjectRows {
  projectPath: string;
  key: string;
  /** Every agent of the project is in `agents`: not so for one read from its backup, or with a row that can't be used. */
  complete: boolean;
  agents: readonly DurableAgentConfig[];
}

/** `listFailed`: the project list couldn't be read, so only `extra` was. */
async function readProjects(extra: string[] = []): Promise<{ rows: ProjectRows[]; listFailed: boolean }> {
  let registered: string[] = [];
  let listFailed = false;
  try {
    registered = (await projectStore.list()).map((p) => p.path);
  } catch (err) {
    listFailed = true;
    // telemetry-exempt: logged; only the projects already named are read.
    appLog('core:agent-config', 'warn', 'Disposed helper cleanup could not list projects', {
      meta: { error: err instanceof Error ? err.message : String(err) },
    });
  }
  const seen = new Set<string>();
  const rows: ProjectRows[] = [];
  for (const projectPath of [...extra, ...registered]) {
    const key = await agentConfig.projectKey(projectPath);
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({ projectPath, key, ...await agentConfig.peekDurableConfigsComplete(projectPath) });
  }
  return { rows, listFailed };
}

/** Every project, and the store of the Dispatcher's own helpers once there is one. */
async function readStores(): ReturnType<typeof readProjects> {
  const dispatcherHelpers = getDispatcherHelpersPath();
  return readProjects(await pathExists(dispatcherHelpers) ? [dispatcherHelpers] : []);
}

/** The key of the project a helper's parent is in. */
async function parentKey(row: ProjectRows, config: DurableAgentConfig): Promise<string> {
  return config.parentProjectPath ? agentConfig.projectKey(config.parentProjectPath) : row.key;
}

/** Archive these disposed helpers of a project; returns the ones that went. */
async function archive(projectPath: string, ids: readonly string[], why: string): Promise<string[]> {
  if (!ids.length) return [];
  try {
    return await archiveHelpers(projectPath, ids);
  } catch (err) {
    // telemetry-exempt: logged; the rows stay, for the next pass and for Settings' Remove.
    appLog('core:agent-config', 'warn', 'Could not archive deleted helpers', { meta: { projectPath, count: ids.length, why, error: errorText(err) } });
    return [];
  }
}

/**
 * Archive the disposed helpers of `orchestratorId`, an agent of `projectPath`
 * that is gone, and theirs in turn. Does nothing while the orchestrator's row
 * is still there (a disposed orchestrator keeps its card) or its project can't
 * be read. Returns how many went.
 */
export async function removeDisposedHelpersOf(projectPath: string, orchestratorId: string): Promise<number> {
  try {
    return await removeDisposedHelpersOfInner(projectPath, orchestratorId);
  } catch (err) {
    // telemetry-exempt: logged; the rows stay in Settings for Remove and Clear all.
    appLog('core:agent-config', 'warn', 'Disposed helper cleanup failed', { meta: { projectPath, orchestratorId, error: err instanceof Error ? err.message : String(err) } });
    return 0;
  }
}

async function removeDisposedHelpersOfInner(projectPath: string, orchestratorId: string): Promise<number> {
  const home = await agentConfig.peekDurableConfigsComplete(projectPath);
  if (!home.complete || home.agents.some((a) => a.id === orchestratorId)) return 0;
  await endDisposedHelperConnections();
  let removed = 0;
  const queue: Array<{ key: string; id: string }> = [{ key: await agentConfig.projectKey(projectPath), id: orchestratorId }];
  const seen = new Set<string>();
  while (queue.length > 0) {
    const parent = queue.shift()!;
    const tag = `${parent.key}\0${parent.id}`;
    if (seen.has(tag)) continue;
    seen.add(tag);
    const { rows, listFailed } = await readProjects([projectPath]);
    const needed = neededByLiveAgents(rows.flatMap((row) => row.agents), !listFailed && rows.every((row) => row.complete));
    for (const row of rows) {
      if (!row.complete) continue;
      const ids: string[] = [];
      for (const config of row.agents) {
        if (isDisposedAgent(config) && !needed.has(config) && config.parentAgentId === parent.id && await parentKey(row, config) === parent.key) ids.push(config.id);
      }
      for (const id of await archive(row.projectPath, ids, 'orchestrator_deleted')) {
        removed++;
        queue.push({ key: row.key, id });
      }
    }
  }
  if (removed > 0) appLog('core:agent-config', 'info', 'Archived disposed helpers of a deleted orchestrator', { meta: { projectPath, orchestratorId, removed } });
  return removed;
}

/**
 * Archive every disposed helper whose orchestrator is gone, as far as can be
 * told: no parent at all, or a parent missing from its registered project,
 * read completely. Repeats until none is left, for helpers of a removed helper.
 * `complete` is false when the project list or a project couldn't be read.
 */
export async function removeOrphanedDisposedHelpers(): Promise<{ removed: number; complete: boolean }> {
  let removed = 0;
  await endDisposedHelperConnections();
  for (;;) {
    const { rows, listFailed } = await readProjects();
    // No project list is no projects seen, not a clean install.
    const complete = !listFailed && rows.every((r) => r.complete);
    const byKey = new Map(rows.map((r) => [r.key, r]));
    const needed = neededByLiveAgents(rows.flatMap((r) => r.agents), complete);
    let removedThisPass = 0;
    for (const row of rows) {
      if (!row.complete) continue;
      const ids: string[] = [];
      for (const config of row.agents) {
        if (!isDisposedAgent(config) || needed.has(config)) continue;
        if (config.parentAgentId) {
          const parentProject = byKey.get(await parentKey(row, config));
          if (!parentProject || !parentProject.complete) continue;
          if (parentProject.agents.some((a) => a.id === config.parentAgentId)) continue;
        }
        ids.push(config.id);
      }
      removedThisPass += (await archive(row.projectPath, ids, 'orphaned')).length;
    }
    if (removedThisPass === 0) return { removed, complete };
    removed += removedThisPass;
  }
}

/** Once per install: the pass above, recorded only when every project could be read. */
export async function removeOrphanedDisposedHelpersOnce(): Promise<void> {
  const done = path.join(app.getPath('userData'), DONE_FILE);
  try {
    await fsp.access(done);
    return;
  } catch {
    // telemetry-exempt: no record means the pass hasn't run.
  }
  const { removed, complete } = await removeOrphanedDisposedHelpers();
  appLog('core:agent-config', 'info', 'Cleaned up disposed helpers without an orchestrator', { meta: { removed, complete } });
  if (complete) await fsp.writeFile(done, JSON.stringify({ cleanedAt: new Date().toISOString() }), 'utf-8');
}

/** Connections are saved by agent id alone, and a copy of a project's folder can hold the same agent, not deleted there. */
async function savedAgentIds(): Promise<{ live: Set<string>; disposed: Set<string> }> {
  const live = new Set<string>();
  const disposed = new Set<string>();
  for (const row of (await readStores()).rows) for (const config of row.agents) (isDisposedAgent(config) ? disposed : live).add(config.id);
  return { live, disposed };
}

/** What `setDeletionCleanup` runs for each agent that is deleted or disposed; src/main/index.ts sets it before the first window. */
export async function endConnectionsOf(agentId: string): Promise<void> {
  if (!(await savedAgentIds()).live.has(agentId)) await forgetConnectionAgent(agentId);
}

/**
 * End the connections disposed helpers still have, so no other computer keeps a
 * way to them, and drop what is saved for them here. Returns how many helpers had any.
 */
export async function endDisposedHelperConnections(): Promise<number> {
  try {
    return await endDisposedHelperConnectionsInner();
  } catch (err) {
    // telemetry-exempt: logged; the next pass tries again.
    appLog('core:agent-config', 'warn', 'Could not end the connections of deleted helpers', { meta: { error: errorText(err) } });
    return 0;
  }
}

async function endDisposedHelperConnectionsInner(): Promise<number> {
  const connected = new Set<string>();
  for (const d of listAllConnectionDirections()) {
    // One with another computer stays saved once it is off, so that computer hears of it.
    if ((d.from.machineId || d.to.machineId) && !d.link && !d.cardLink && !activeAgentLinks(d).length) continue;
    for (const end of [d.from, d.to]) if (!end.machineId) connected.add(end.agentId);
  }
  if (!connected.size) return 0;
  const { live, disposed } = await savedAgentIds();
  const ended = [...disposed].filter((id) => connected.has(id) && !live.has(id));
  if (!ended.length) return 0;
  await forgetConnectionAgents(ended);
  appLog('core:agent-config', 'info', 'Ended the connections of deleted helpers', { meta: { helpers: ended.length } });
  return ended.length;
}

/** Archive the helpers disposed a week ago or earlier, in every project. Returns how many went. */
export async function archiveOldDisposedHelpers(now = Date.now()): Promise<number> {
  const { rows, listFailed } = await readStores();
  if (listFailed) return 0;
  let archived = 0;
  for (const [projectPath, ids] of archivableHelpers(rows, rows.every((row) => row.complete), now)) {
    archived += (await archive(projectPath, ids, 'old')).length;
  }
  return archived;
}

/** Every agent id any project or the Dispatcher lists, or what can't be read completely. */
async function everyListedId(): Promise<{ ids: Set<string>; projectPaths: string[] } | { unreadable: string[] }> {
  const { rows, listFailed } = await readStores();
  if (listFailed) return { unreadable: ['the project list'] };
  const unreadable = rows.filter((row) => !row.complete).map((row) => row.projectPath);
  if (unreadable.length) return { unreadable };
  return { ids: new Set(rows.flatMap((row) => row.agents.map((agent) => agent.id))), projectPaths: rows.map((row) => row.projectPath) };
}

/**
 * Compress the chats of archived helpers after a month and delete them after
 * three (chat-transcript-retention.ts). An id that is in an agents.json again,
 * as after a restored backup, is left out. Chats are saved by agent id alone,
 * and a copy of a project's folder can hold the same agent, not deleted there.
 * So nothing happens unless every project and archive can be read completely.
 */
export async function retainDisposedHelperChats(): Promise<void> {
  const skip = (reason: string, meta: Record<string, unknown> = {}) => appLog('core:agent-config', 'info', 'Left the chats of deleted helpers as they are for now', { meta: { reason, ...meta } });
  const listed = await everyListedId();
  if ('unreadable' in listed) return skip('a project can’t be read', { unreadable: listed.unreadable });
  const helpers = new Map<string, number>();
  for (const projectPath of listed.projectPaths) {
    const { entries, whole } = await readHelperArchive(projectPath);
    if (!whole) return skip('an archive of deleted helpers is damaged', { projectPath });
    // Archived twice (again after a restored backup): the later deletion counts, and an unreadable one is never due.
    for (const { agent } of entries) if (!listed.ids.has(agent.id)) helpers.set(agent.id, Math.max(helpers.get(agent.id) ?? 0, Date.parse(agent.disposedAt ?? '')));
  }
  await retainArchivedChats(helpers, async (agentId) => {
    const now = await everyListedId();
    return 'ids' in now && !now.ids.has(agentId);
  });
}

/** Long enough for startup to settle and the connection store to be loaded. */
const FIRST_PASS_DELAY_MS = 2 * 60_000;
const PASS_INTERVAL_MS = 24 * 60 * 60_000;

let stop: (() => void) | null = null;

/** Archive a deleted orchestrator's disposed helpers and those disposed a week ago, from here on. `agent.deleted` also fires for a helper being disposed; its row is still there, so nothing happens. */
export function startDisposedHelperCleanup(): () => void {
  if (stop) return stop;
  // One at a time, so two of these can't take the same row at once.
  let chain: Promise<unknown> = Promise.resolve();
  const unsubscribe = onAppEvent((event) => {
    if (event.type !== 'agent.deleted') return;
    chain = chain.then(() => removeDisposedHelpersOf(event.projectPath, event.agentId));
  });
  let timer: NodeJS.Timeout;
  const passIn = (delay: number) => {
    timer = setTimeout(() => {
      passIn(PASS_INTERVAL_MS);
      const stopped = (err: unknown) => {
        // telemetry-exempt: logged; the next pass tries again.
        appLog('core:agent-config', 'warn', 'The daily pass over deleted helpers stopped', { meta: { error: errorText(err) } });
      };
      chain = chain.then(async () => {
        await endDisposedHelperConnections();
        await archiveOldDisposedHelpers();
      }).catch(stopped);
      // Beside the chain: a first run takes minutes, and a deletion shouldn't wait for it.
      void chain.then(retainDisposedHelperChats).catch(stopped);
    }, delay);
    timer.unref();
  };
  passIn(FIRST_PASS_DELAY_MS);
  stop = () => { unsubscribe(); clearTimeout(timer); stop = null; };
  return stop;
}
