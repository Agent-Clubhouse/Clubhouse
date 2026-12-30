import * as fsp from 'fs/promises';
import * as path from 'path';
import { isDisposedAgent } from '../../shared/agent-helpers';
import { errorText } from '../../shared/error-text';
import { configCache } from './agent-config-cache';
import { currentDirectory, directoryLocation } from './agent-directory-location';
import { agentRegistry } from './agent-registry';
import { sameScratchDirectory, type ScratchDirectory } from './agent-scratch';
import { hasDeleteReview, noteDeleteReviewEffect, noteDeleteReviewProgress } from './delete-review-guard';
import { appLog } from './log-service';
import { isWithin } from './managed-agents/worktree-paths';

interface SweepChecks {
  before: number;
  stillOrphan: () => boolean;
}

/**
 * Inspect everything before deleting anything. In particular, git worktree list
 * knows nothing about clones or worktrees of *other* repos. Keep those too.
 * Remember only directories, not every file in a potentially huge build cache.
 */
async function inspect(
  dir: string, dev: bigint, directories: Map<string, bigint>, before?: number,
): Promise<boolean> {
  const stat = await fsp.lstat(dir, { bigint: true });
  if (stat.isSymbolicLink() || !stat.isDirectory() || stat.dev !== dev || !stat.ino) return false;
  if (before !== undefined && Number(stat.mtimeMs) >= before) return false;
  directories.set(dir, stat.ino);
  const entries = await fsp.readdir(dir, { withFileTypes: true });
  if (hasGitMetadata(entries.map(entry => entry.name))) return false;
  for (const entry of entries) {
    const child = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!await inspect(child, dev, directories, before)) return false;
    } else if (before !== undefined) {
      const file = await fsp.lstat(child);
      if (!file.isFile() || file.mtimeMs >= before) return false;
    }
  }
  return true;
}

/** Include bare repositories, which can hold the only copy of a commit without a .git entry. */
function hasGitMetadata(names: string[]): boolean {
  return names.some(name => name.toLowerCase() === '.git')
    || (names.includes('HEAD') && names.includes('objects') && names.includes('refs'));
}

/** Before disposal the target row still exists. A different project's copy must never lose its files. */
export function scratchInUse({ agentId, dir }: ScratchDirectory, disposingIn?: string): boolean {
  const owner = agentId.toLowerCase();
  const registeredPaths = new Set<string>();
  for (const [id, run] of agentRegistry.getAllRegistrations()) {
    if (id.toLowerCase() === owner || isWithin(dir, run.projectPath)
      || (run.cwd && isWithin(dir, run.cwd))) return true;
    registeredPaths.add(run.projectPath);
    if (run.cwd) registeredPaths.add(run.cwd);
  }
  for (const [project, entry] of configCache) {
    if (project === disposingIn) continue;
    const agent = entry.agentsById.get(agentId);
    if (agent && !isDisposedAgent(agent)) return true;
  }
  if (!registeredPaths.size) return false;
  const physicalRoot = currentDirectory(dir);
  if (!physicalRoot) return true;
  // Resolve each spelling once per check. A resolved ancestor inside scratch
  // can still put an unavailable registration inside it.
  for (const registeredPath of registeredPaths) {
    const location = directoryLocation(registeredPath);
    if (!location || isWithin(physicalRoot, location.path)) return true;
  }
  return false;
}

/**
 * Only the directory admitted by removeScratchWorktrees or the orphan sweep.
 * Recheck identities after awaits. Never pass a subtree to recursive rm: unlink
 * leaf links themselves, and rmdir only directories that actually became empty.
 * A failure only leaves the rest for later, except that a reviewed delete whose
 * approval no longer covers a removal gets that refusal thrown to it.
 */
export async function cleanAgentScratch(scratch: ScratchDirectory, sweep?: SweepChecks): Promise<void> {
  const { agentId, dir, dev, ino } = scratch;
  const reason = sweep ? 'orphan' : 'disposed';
  let reclaimedBytes = 0;
  const current = () => !scratchInUse(scratch) && (!sweep || sweep.stillOrphan());
  let refused = false;
  /** Call with no `await` between this and the removal. */
  const submit = () => {
    try {
      noteDeleteReviewEffect();
    } catch (error) {
      // telemetry-exempt: logged below with what was reclaimed before it.
      refused = true;
      throw error;
    }
  };
  try {
    if (!await sameScratchDirectory(scratch) || !current()) return;
    const directories = new Map<string, bigint>();
    if (!await inspect(dir, dev, directories, sweep?.before) || directories.get(dir) !== ino) return;

    // Parents before their children in the map, so remove in reverse.
    for (const [folder, identity] of [...directories].reverse()) {
      if (!await sameScratchDirectory(scratch) || !current()) return;
      const sameFolder = async () => {
        const stat = await fsp.lstat(folder, { bigint: true });
        return stat.isDirectory() && stat.dev === dev && stat.ino === identity;
      };
      if (!await sameFolder()) return;
      const names = await fsp.readdir(folder);
      if (hasGitMetadata(names)) return;
      for (const name of names) {
        const file = path.join(folder, name);
        const entry = await fsp.lstat(file);
        if (entry.isDirectory() || (sweep && (!entry.isFile() || entry.mtimeMs >= sweep.before))) return;
        // A directory replaced by a link between entries must not redirect the next unlink.
        if (!await sameFolder() || !current()) return;
        submit();
        await fsp.unlink(file);
        noteDeleteReviewProgress('scratch');
        if (entry.isFile() && entry.nlink === 1) reclaimedBytes += entry.size;
      }
      if (!await sameFolder() || !current()) return;
      submit();
      await fsp.rmdir(folder);
      noteDeleteReviewProgress('scratch');
    }
    appLog('core:agent-config', 'info', 'Removed agent scratch directory', { meta: { agentId, reason, reclaimedBytes } });
  } catch (error) {
    // telemetry-exempt: locked files and concurrent changes leave the rest for a later sweep.
    appLog('core:agent-config', 'warn', 'Could not finish removing agent scratch directory', {
      meta: { agentId, reason, reclaimedBytes, error: hasDeleteReview() && !refused ? 'Cleanup failed' : errorText(error) },
    });
    if (refused && hasDeleteReview()) throw error;
  }
}
