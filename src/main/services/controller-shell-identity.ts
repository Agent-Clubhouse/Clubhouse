/**
 * Whether a controller's chosen shell id could name an agent. A remote shell runs
 * under the id its controller picks, and agent lookups find live terminals by id,
 * so a shell may never take an id that is, or could be, an agent's. Anything that
 * can't be read completely counts as possibly an agent's.
 */

import * as agentConfig from './agent-config';
import { agentRegistry } from './agent-registry';
import { hasChatRuntime } from './agent-runtime';
import { knownAgent } from './app-event-sources';
import { archivedHelperIds } from './disposed-helper-archive';
import { getDispatcherAgentId, getDispatcherChatAgentId } from './dispatcher/dispatcher-service';
import { getDispatcherChatPath, getDispatcherPath } from './dispatcher/dispatcher-paths';
import { appLog } from './log-service';
import * as mobileDispatcherHelpers from './mobile-dispatcher-helpers';
import * as projectStore from './project-store';
import * as fsp from 'fs/promises';

/**
 * From what is in memory now, synchronously: a live or registered agent, a chat
 * runtime, the Dispatcher and its chat, a known helper, a recent quick run, or a
 * loaded project's agent. Used again just before a shell starts.
 */
export function shellIdNamesKnownAgent(id: string): boolean {
  return !!agentRegistry.get(id) || hasChatRuntime(id) || !!knownAgent(id)
    || getDispatcherAgentId() === id || getDispatcherChatAgentId() === id
    || mobileDispatcherHelpers.isKnownHelperId(id) || agentConfig.isLoadedDurableAgentId(id);
}

/**
 * True unless every place an agent's id can come from was read completely and
 * none has it: all registered projects with their archived helpers, the
 * Dispatcher's two stores and its helpers. An unreadable project list, project or store, or a project list that
 * changed while it was read, answers true. A project or store folder that is
 * missing (ENOENT on the folder itself) has no agents.
 */
export async function shellIdMayNameAgent(id: string): Promise<boolean> {
  if (shellIdNamesKnownAgent(id)) return true;
  try {
    const before = projectStore.projectRegistryMutationState();
    if (before.pending) return true;
    const { projects, readable } = await projectStore.peekProjectsChecked({ strict: true });
    if (!readable) return true;
    for (const project of projects) {
      const { agents, complete } = await agentConfig.peekDurableConfigsComplete(project.path);
      if (agents.some((agent) => agent.id === id)) return true;
      // A project folder that isn't there (unmounted, deleted) has no agents that can start; its live and
      // last-known ids are still caught from memory above. Any other failure, or a file that can't be read, refuses.
      if (!complete && !await folderMissing(project.path)) return true;
      if ((await archivedHelperIds(project.path)).ids.has(id)) return true;
    }
    for (const store of [getDispatcherPath(), getDispatcherChatPath()]) {
      const { agents, complete } = await agentConfig.peekDurableConfigsComplete(store);
      if (agents.some((agent) => agent.id === id)) return true;
      if (!complete && !await folderMissing(store)) return true;
    }
    if ((await mobileDispatcherHelpers.dispatcherHelperIdentity()).ids.has(id)) return true;
    const after = projectStore.projectRegistryMutationState();
    return after.pending || after.generation !== before.generation || shellIdNamesKnownAgent(id);
  } catch (err) {
    // telemetry-exempt: the shell is refused as if the id were an agent's.
    appLog('core:annex', 'warn', 'Agent inventory unreadable for a shell id check', {
      meta: { errorName: err instanceof Error && /^[A-Za-z0-9_.-]{1,64}$/.test(err.name) ? err.name : 'Error' },
    });
    return true;
  }
}

/** Only a missing folder means the store was never created; any other failure stays unreadable. */
async function folderMissing(dir: string): Promise<boolean> {
  try {
    await fsp.stat(dir);
    return false;
  } catch (err) {
    // telemetry-exempt: the caller refuses unless the folder is missing.
    return (err as NodeJS.ErrnoException)?.code === 'ENOENT';
  }
}
