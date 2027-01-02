/** Which project a folder is, and which project owns an agent id. */
import * as fsp from 'fs/promises';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { DurableAgentConfig } from '../../shared/types';
import { logFailure } from './log-failure';
import { appLog } from './log-service';
import { getAgentIconsDir } from './agent-icon-files';

// ---------------------------------------------------------------------------
// Cross-project durable ID ownership
// ---------------------------------------------------------------------------
//
// Durable agent IDs must be unique across every project loaded in this app
// run: the renderer agent store and main-process services (pty-manager,
// structured/headless sessions, ...) are keyed by agent ID alone. Two project
// directories can still hold the same ID — most commonly a `.clubhouse/`
// folder copied from one project into another. Without intervention the
// agent shows up under whichever project loaded last and both projects share
// one live session slot.
//
// The first project to load an ID owns it; a later project loading the same
// ID gets a freshly generated ID persisted through the normal revision-safe
// flush. Ownership is tracked by directory identity (not the path string), so
// the same project reached via a different spelling, a symlink or a re-added
// store entry never collides with itself. Claims outlive cache entries
// because the agents.json watcher clears the cache after every write.

/** agent ID → identity of the project directory that owns it. */
export const agentIdOwners = new Map<string, string>();

/**
 * Stable identity for a project directory: device + inode when available,
 * otherwise the resolved path. Read as bigint because an NTFS file ID can pass
 * 2^53, where neighboring folders would round to one Number (#2628). Held only
 * in memory, so a change of format here needs no migration.
 */
export async function projectIdentity(projectPath: string): Promise<string> {
  try {
    const stats = await fsp.stat(projectPath, { bigint: true });
    if (stats && stats.ino) return `ino:${stats.dev}:${stats.ino}`;
  } catch {
    // telemetry-exempt: expected when the directory does not exist yet; falls back to a path identity
    // Fall through — directory may not exist yet (or stat is unavailable).
  }
  return `path:${path.resolve(projectPath)}`;
}

/**
 * A comparable key for a project directory (#2511): its identity (see
 * projectIdentity), with case folded on Windows where paths are not case
 * sensitive. Two paths with the same key are the same project.
 */
export async function projectKey(projectPath: string): Promise<string> {
  const identity = await projectIdentity(projectPath);
  return process.platform === 'win32' ? identity.toLowerCase() : identity;
}

/** Whether two paths name the same project directory (#2511). */
export async function isSameProject(a: string, b: string): Promise<boolean> {
  if (path.resolve(a) === path.resolve(b)) return true;
  const [ka, kb] = await Promise.all([projectKey(a), projectKey(b)]);
  return ka === kb;
}

export function generateDurableId(): string {
  return `durable_${Date.now()}_${randomBytes(8).toString('hex')}`;
}

/** Record `identity` as the owner of exactly the given agent IDs. */
export function syncAgentIdClaims(identity: string, agents: DurableAgentConfig[]): void {
  const ids = new Set(agents.map((a) => a.id));
  for (const [id, owner] of agentIdOwners) {
    if (owner === identity && !ids.has(id)) agentIdOwners.delete(id);
  }
  for (const id of ids) {
    if (!agentIdOwners.has(id)) agentIdOwners.set(id, identity);
  }
}

/** Give an agent copied under a new ID its own icon file, best-effort. */
async function copyAgentIconForNewId(icon: string, newId: string): Promise<string | undefined> {
  try {
    const iconsDir = await getAgentIconsDir();
    const newIcon = `${newId}${path.extname(icon) || '.png'}`;
    await fsp.copyFile(path.join(iconsDir, icon), path.join(iconsDir, newIcon));
    return newIcon;
  } catch (err) {
    // telemetry-exempt: icon copy is best-effort; undefined means the cloned agent uses the default icon
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      logFailure('core:agent-config', 'Failed to copy agent icon for new ID', err);
    }
    return undefined;
  }
}

/**
 * Regenerate IDs in `agents` that another project already owns. Synchronous
 * so the ownership check and the claim on the new IDs cannot interleave with
 * another project's load. Returns a new array (unchanged agents keep their
 * object identity) plus the reassignments, or null when nothing collided.
 */
export function reassignForeignAgentIds(
  projectPath: string,
  identity: string,
  agents: DurableAgentConfig[],
): { agents: DurableAgentConfig[]; reassigned: Array<{ agent: DurableAgentConfig; oldId: string }> } | null {
  const isForeign = (id: string) => {
    const owner = agentIdOwners.get(id);
    return owner !== undefined && owner !== identity;
  };
  if (!agents.some((a) => isForeign(a.id))) return null;

  const taken = new Set(agents.map((a) => a.id));
  const reassigned: Array<{ agent: DurableAgentConfig; oldId: string }> = [];
  const result = agents.map((agent) => {
    if (!isForeign(agent.id)) return agent;
    let newId = generateDurableId();
    while (taken.has(newId) || agentIdOwners.has(newId)) newId = generateDurableId();
    taken.add(newId);
    agentIdOwners.set(newId, identity);
    const copy: DurableAgentConfig = { ...agent, id: newId };
    reassigned.push({ agent: copy, oldId: agent.id });
    return copy;
  });
  // Helpers (#2224) follow their parent to its new ID. A helper whose parent
  // is in another project (#2511) is not linked to anything here.
  const newIdFor = new Map(reassigned.map(({ agent, oldId }) => [oldId, agent.id]));
  const reassignedByAgent = new Map(reassigned.map((item) => [item.agent, item]));
  for (let i = 0; i < result.length; i++) {
    if (result[i].parentProjectPath) continue;
    const parentId = result[i].parentAgentId;
    const newParentId = parentId ? newIdFor.get(parentId) : undefined;
    if (newParentId) {
      const updated = { ...result[i], parentAgentId: newParentId };
      // Keep reassigned[] pointing at the live result entry so icon copies mutate it (#6823).
      const item = reassignedByAgent.get(result[i]);
      if (item) item.agent = updated;
      result[i] = updated;
    }
  }

  appLog('core:agent-config', 'warn', `Reassigned ${reassigned.length} durable agent ID(s) already used by another project`, {
    meta: {
      projectPath,
      reassigned: reassigned.map(({ agent, oldId }) => ({
        oldId, newId: agent.id, name: agent.name, ownerIdentity: agentIdOwners.get(oldId),
      })),
    },
  });
  return { agents: result, reassigned };
}

/**
 * Give reassigned agents their own icon files so deleting or replacing the
 * original agent's icon cannot strip the copy's. Mutates the agents in place;
 * returns whether any icon field changed.
 */
export async function copyIconsForReassignedAgents(reassigned: Array<{ agent: DurableAgentConfig }>): Promise<boolean> {
  let changed = false;
  for (const { agent } of reassigned) {
    if (!agent.icon) continue;
    const newIcon = await copyAgentIconForNewId(agent.icon, agent.id);
    if (newIcon) {
      agent.icon = newIcon;
      changed = true;
    }
  }
  return changed;
}
