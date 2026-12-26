/** Deferred, conservative cleanup of scratch left by older releases and interrupted disposals. */
import * as fsp from 'fs/promises';
import * as path from 'path';
import { orIfMissing } from '../util/missing-file';
import { isLoadedDurableAgentId, peekDurableConfigsChecked } from './agent-config-queries';
import { isDurableCreationActive } from './agent-durable-creation';
import { agentIdOwners } from './agent-ids';
import { agentRegistry } from './agent-registry';
import { existingScratchDirectory, existingScratchRoot } from './agent-scratch';
import { cleanAgentScratch } from './agent-scratch-cleanup';
import { agentTransitionBusy } from './agent-transition';
import { knownAgents } from './app-event-sources';
import { isDispatcherCoordinatorId, isTrackedDispatcher } from './clubhouse-mcp/dispatcher-gate';
import { isOrchestrationEnabled } from './clubhouse-mcp/orchestration-gate';
import { getDispatcherFolders, getDispatcherHelpersPath } from './dispatcher/dispatcher-paths';
import { wholeFinishedQuickAgentIds } from './finished-quick-agents-store';
import { appLog } from './log-service';
import { logFailure } from './log-failure';
import { peekProjectsChecked, projectRegistryMutationState } from './project-store';

// As for orphan transcripts, accept only Clubhouse-generated folder names.
const AGENT_FOLDER = /^(?:durable|quick)_\d+_[a-z0-9]+$/;
const GRACE_MS = 24 * 60 * 60_000;

/** Read the primary stores without repair. A partial listing cannot prove absence. */
async function knownIds(root: string): Promise<Set<string> | undefined> {
  // Normal discovery treats a missing list as a new install. Scratch from
  // previous runs can also survive a lost or quarantined project registry.
  const primary = await orIfMissing(fsp.lstat(path.join(path.dirname(root), 'projects.json')), null);
  if (!primary?.isFile()) return;
  const registry = await peekProjectsChecked({ strict: true });
  if (!registry.readable) return;
  const folders = new Set(registry.projects.map(project => project.path));
  for (const folder of [...getDispatcherFolders(), getDispatcherHelpersPath()]) {
    const stat = await orIfMissing(fsp.lstat(folder), null);
    if (!stat) continue; // Never configured.
    if (!stat.isDirectory()) return;
    folders.add(folder);
  }
  const ids = new Set<string>();
  // Someone can open a project or run a quick agent inside another agent's scratch.
  const protectLocation = (location?: string) => {
    if (!location) return;
    const [owner] = path.relative(root, location).split(path.sep, 1);
    if (owner) ids.add(owner);
  };
  for (const [id, agent] of knownAgents()) {
    ids.add(id);
    if (agent.parentAgentId) ids.add(agent.parentAgentId);
    protectLocation(agent.worktreePath);
  }
  for (const [id, registration] of agentRegistry.getAllRegistrations()) {
    ids.add(id);
    protectLocation(registration.projectPath);
    protectLocation(registration.cwd);
  }
  for (const folder of folders) {
    protectLocation(folder);
    protectLocation(await orIfMissing(fsp.realpath(folder), undefined));
    // A dangling link can make a registry read look like a project with no agents.
    const settings = path.join(folder, '.clubhouse');
    const meta = await orIfMissing(fsp.lstat(settings), null);
    if (meta && !meta.isDirectory()) return;
    if (meta) {
      for (const name of ['agents.json', 'agents.json.bak']) {
        const file = await orIfMissing(fsp.lstat(path.join(settings, name)), null);
        if (file && !file.isFile()) return;
      }
    }
    const saved = await peekDurableConfigsChecked(folder, { strict: true });
    if (!saved.readable) return;
    for (const agent of saved.agents) {
      ids.add(agent.id);
      protectLocation(agent.worktreePath);
      if (agent.parentAgentId) ids.add(agent.parentAgentId);
    }
  }
  // Also protect a differently cased spelling on case-insensitive volumes.
  return new Set([...ids].map(id => id.toLowerCase()));
}

function protectedAgent(id: string): boolean {
  return !!agentRegistry.get(id) || agentTransitionBusy(id) || isDurableCreationActive(id)
    || isLoadedDurableAgentId(id) || agentIdOwners.has(id) || isOrchestrationEnabled(id)
    || isTrackedDispatcher(id) || isDispatcherCoordinatorId(id);
}

export async function sweepOrphanScratch(options: { now?: number; graceMs?: number } = {}): Promise<void> {
  const before = (options.now ?? Date.now()) - (options.graceMs ?? GRACE_MS);
  if (!Number.isFinite(before) || (options.graceMs ?? GRACE_MS) < 0) return;
  const root = await existingScratchRoot();
  if (!root) return;
  // List first: a new agent created during the registry read won't be a candidate.
  const names = (await fsp.readdir(root, { withFileTypes: true }))
    .filter(entry => entry.isDirectory() && AGENT_FOLDER.test(entry.name)).map(entry => entry.name);
  if (!names.length) return;
  const prior = projectRegistryMutationState();
  const ids = prior.pending ? undefined : await knownIds(root);
  if (!ids) {
    appLog('core:agent-config', 'warn', 'Skipped orphan scratch cleanup because the agent or project list was incomplete');
    return;
  }
  const finished = names.some(id => id.startsWith('quick_')) ? await wholeFinishedQuickAgentIds() : undefined;
  for (const id of names) {
    if (ids.has(id) || (id.startsWith('quick_') && (!finished || finished.has(id)))) continue;
    const stillOrphan = () => {
      const now = projectRegistryMutationState();
      return !now.pending && now.generation === prior.generation && !protectedAgent(id);
    };
    if (!stillOrphan()) continue;
    const scratch = await existingScratchDirectory(id);
    if (scratch) await cleanAgentScratch(scratch, { before, stillOrphan });
  }
}

/** Wait until the stores have loaded and the other startup sweeps have started. */
export function scheduleOrphanScratchSweep(delayMs = 4 * 60_000): void {
  const timer = setTimeout(() => {
    void sweepOrphanScratch().catch((error: unknown) => {
      // telemetry-exempt: logged and retried at next startup.
      logFailure('core:agent-config', 'Orphan scratch cleanup failed', error);
    });
  }, delayMs);
  timer.unref?.();
}
