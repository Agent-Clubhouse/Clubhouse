/**
 * What happens to disposed helpers after a while. A disposed helper's row is
 * kept for its orchestrator's Helpers card, and nothing else reads it. So a
 * week after the disposal, whether or not that orchestrator is still there, it
 * moves out of agents.json to the project's archive (disposed-helper-archive.ts).
 *
 * A disposed helper keeps no connection either (#4598): its links end with the
 * disposal, as a deleted agent's do, and a pass after each start ends the ones
 * an earlier version, a crash or a failed write left on.
 */

import { isDisposedAgent } from '../../shared/agent-helpers';
import { activeAgentLinks } from '../../shared/connection-grants';
import { errorText } from '../../shared/error-text';
import type { DurableAgentConfig } from '../../shared/types';
import * as agentConfig from './agent-config';
import { retainArchivedChats } from './agent-runtime/chat-transcript-retention';
import { forgetConnectionAgent, forgetConnectionAgents } from './connection-grants';
import { listAllConnectionDirections } from './connection-grants-store';
import { getDispatcherHelpersPath } from './dispatcher/dispatcher-paths';
import { archivableHelpers, archiveHelpers, readHelperArchive } from './disposed-helper-archive';
import { pathExists } from './fs-utils';
import { logFailure } from './log-failure';
import { appLog } from './log-service';
import * as projectStore from './project-store';

interface ProjectRows {
  projectPath: string;
  /** Every agent of the project is in `agents`: not so for one read from its backup, or with a row that can't be used. */
  complete: boolean;
  agents: readonly DurableAgentConfig[];
}

/**
 * Every project, and the store of the Dispatcher's own helpers once there is one.
 * `listFailed`: the project list couldn't be read, so only that store was.
 */
async function readStores(): Promise<{ rows: ProjectRows[]; listFailed: boolean }> {
  const dispatcherHelpers = getDispatcherHelpersPath();
  const extra = await pathExists(dispatcherHelpers) ? [dispatcherHelpers] : [];
  let registered: string[] = [];
  let listFailed = false;
  try {
    registered = (await projectStore.list()).map((p) => p.path);
  } catch (err) {
    listFailed = true;
    // telemetry-exempt: logged; `listFailed` tells the caller.
    logFailure('core:agent-config', 'Disposed helper cleanup could not list projects', err);
  }
  const seen = new Set<string>();
  const rows: ProjectRows[] = [];
  for (const projectPath of [...extra, ...registered]) {
    const key = await agentConfig.projectKey(projectPath);
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push({ projectPath, ...await agentConfig.peekDurableConfigsComplete(projectPath) });
  }
  return { rows, listFailed };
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
    try {
      archived += (await archiveHelpers(projectPath, ids)).length;
    } catch (err) {
      // telemetry-exempt: logged; the rows stay, for the next pass.
      appLog('core:agent-config', 'warn', 'Could not archive deleted helpers', { meta: { projectPath, count: ids.length, error: errorText(err) } });
    }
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

/** Run the daily pass over disposed helpers from here on. */
export function startDisposedHelperCleanup(): () => void {
  if (stop) return stop;
  let timer: NodeJS.Timeout;
  const passIn = (delay: number) => {
    timer = setTimeout(() => {
      passIn(PASS_INTERVAL_MS);
      const stopped = (err: unknown) => {
        // telemetry-exempt: logged; the next pass tries again.
        appLog('core:agent-config', 'warn', 'The daily pass over deleted helpers stopped', { meta: { error: errorText(err) } });
      };
      void endDisposedHelperConnections().then(() => archiveOldDisposedHelpers()).catch(stopped)
        .then(retainDisposedHelperChats).catch(stopped);
    }, delay);
    timer.unref();
  };
  passIn(FIRST_PASS_DELAY_MS);
  stop = () => { clearTimeout(timer); stop = null; };
  return stop;
}
