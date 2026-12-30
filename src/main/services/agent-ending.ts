/**
 * What else changes when an agent's record goes: its helpers are let go, in this project and in others, and
 * what other parts of the app keep about it is cleaned up. Import these from `agent-config.ts`.
 */
import { DurableAgentConfig } from '../../shared/types';
import { isDisposedAgent } from '../../shared/agent-helpers';
import { appLog } from './log-service';
import { logFailure } from './log-failure';
import { forgetAutoHelper } from './helper-auto-state';
import { projectKey } from './agent-ids';
import { clearHelperLink, readAgents, writeAgents } from './agent-config-store';
import { assertDeleteReview, assertDeleteReviewRecords, hasDeleteReview, noteDeleteReviewEffect, noteDeleteReviewProgress } from './delete-review-guard';

/**
 * Release the live helpers of a deleted agent so none is left pointing at a
 * parent that no longer exists. Callers that want the helpers disposed do that
 * first through resolveHelpersForDelete; this is the safe fallback for every
 * other delete path (remote, plugins). Returns `agents` with copies where
 * something changed.
 */
export function releaseHelpersOf(agents: DurableAgentConfig[], deletedId: string, released?: string[]): DurableAgentConfig[] {
  return releaseHelpers(agents, deletedId, (agent) => isLocalHelperOf(agent, deletedId), released);
}

/** A live helper of `parentId` whose parent is in the same project. */
export function isLocalHelperOf(agent: DurableAgentConfig, parentId: string): boolean {
  return agent.parentAgentId === parentId && !agent.parentProjectPath;
}

/** `released` collects the ids let go, for {@link helpersEnded} once the result is written. */
function releaseHelpers(
  agents: DurableAgentConfig[],
  deletedId: string,
  isHelper: (agent: DurableAgentConfig) => boolean,
  released: string[] = [],
): DurableAgentConfig[] {
  const result = agents.map((agent) => {
    if (!isHelper(agent) || isDisposedAgent(agent)) return agent;
    released.push(agent.id);
    const copy = { ...agent };
    clearHelperLink(copy);
    return copy;
  });
  if (released.length > 0) {
    appLog('core:agent-config', 'info', `Kept ${released.length} helper(s) of a deleted agent as ordinary agents`, {
      meta: { deletedId, released },
    });
  }
  return released.length > 0 ? result : agents;
}

/**
 * The cross-project half of releaseHelpersOf (#2511): release the live direct
 * helpers of a deleted agent that live in other projects. Best-effort: a
 * project that can't be written is logged and left as it is. In a reviewed
 * delete each helper is checked first, and a refusal is thrown: nothing more
 * is released.
 */
export async function releaseForeignHelpersOf(projectPath: string, deletedId: string): Promise<void> {
  const { listHelpersEverywhere } = await import('./helper-index');
  const homeKey = await projectKey(projectPath);
  const byProject = new Map<string, Set<string>>();
  for (const { projectPath: helperPath, config } of await listHelpersEverywhere(projectPath, deletedId)) {
    if (await projectKey(helperPath) === homeKey) continue;
    const ids = byProject.get(helperPath) ?? new Set<string>();
    ids.add(config.id);
    byProject.set(helperPath, ids);
  }
  const reviewed = hasDeleteReview();
  for (const [helperPath, ids] of byProject) {
    // A helper left behind stays linked to a parent that is gone and can be released by hand.
    const failed = (err: unknown) => logFailure('core:agent-config', 'Failed to release helpers in another project', err, { deletedId, helperProject: helperPath });
    // The review checks stay outside the catches, so a refusal ends the delete.
    if (reviewed) for (const id of ids) await assertDeleteReview(helperPath, id);
    let agents: DurableAgentConfig[];
    try {
      agents = await readAgents(helperPath);
    } catch (err) {
      // telemetry-exempt: logged by `failed`.
      failed(err);
      continue;
    }
    // Approval can lapse during the read. Nothing is awaited between this and the write.
    if (reviewed) {
      assertDeleteReviewRecords(helperPath, agents, { release: [...ids] });
      noteDeleteReviewEffect();
    }
    try {
      const released: string[] = [];
      await writeAgents(helperPath, releaseHelpers(agents, deletedId, (agent) => ids.has(agent.id), released));
      if (released.length) noteDeleteReviewProgress('released');
      helpersEnded(released);
    } catch (err) {
      // telemetry-exempt: logged by `failed`.
      failed(err);
    }
  }
}

/**
 * Rows no longer live helpers: disposed, deleted, removed from the list or
 * released to ordinary agents. Auto stops holding a provider for them (#2887).
 * Called once writeAgents has accepted the change into the config cache, which
 * every reader sees from then on; the disk flush is scheduled, not awaited, so a
 * crash before it can bring the row back on launch. That is safe here: the
 * reservation was in memory and is gone after a restart too. Only these changes
 * release: a row missing from a listing proves nothing.
 */
export function helpersEnded(ids: readonly string[]): void {
  for (const id of ids) forgetAutoHelper(id);
}

let deletionCleanup: ((agentId: string) => Promise<void>) | undefined;

/** What else ends with an agent that is deleted, or a helper that is disposed, before that is reported as done. Returns the undo. */
export function setDeletionCleanup(cleanup: (agentId: string) => Promise<void>): () => void {
  deletionCleanup = cleanup;
  return () => { if (deletionCleanup === cleanup) deletionCleanup = undefined; };
}

export async function afterDeletion(agentId: string): Promise<void> {
  try {
    await deletionCleanup?.(agentId);
  } catch (err) {
    // telemetry-exempt: logged; the agent is gone either way, and disposed-helper-cleanup tries again for a helper after the next start.
    logFailure('core:agent-config', 'Could not finish cleaning up after a deleted agent', err, { agentId });
  }
}
