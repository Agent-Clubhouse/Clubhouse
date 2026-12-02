import { groupProjectHost } from './group-project-host';
import { createGroupProjectDeletionService } from './group-project-deletion';
import { readGroupProjectDeletionInventory } from './group-project-delete-inventory';
import { readGroupProjectCanvasInventory, removeGroupProjectFromCanvasInventory } from './group-project-canvas-inventory';
import { withCanvasWriteBarrier } from './canvas-write-barrier';
import { writeKeyWithinCanvasBarrier } from './plugin-storage';
import { purgeGroupProjectGuidance } from './connection-guidance';
import { purgeGroupProjectRoles } from './group-project-roles';
import { appLog } from './log-service';
import { tel } from '../telemetry/facade';
import type { GroupProjectDeletionInventory } from './group-project-deletion';

export type GroupProjectDeleteStage = 'tombstone' | 'canvases' | 'guidance' | 'roles' | 'bindings' | 'actions' | 'stores';
/** Main-owned hooks for an already reviewed execution; never accepted from an IPC or wire body. */
export interface ReviewedGroupProjectDeleteExecution {
  check(): void;
  started(stage: GroupProjectDeleteStage): void;
  completed(stage: GroupProjectDeleteStage): void;
}

const journal = groupProjectHost;

/**
 * Remove a group project from every saved Canvas (cards and wires) and its
 * connection guidance, tolerating unreadable canvases as the delete cascade
 * does. Used when this computer's copy of a network group project goes (#3363).
 */
export async function purgeGroupProjectViews(id: string): Promise<void> {
  await withCanvasWriteBarrier(async () => {
    const canvas = await readGroupProjectCanvasInventory(id);
    await removeGroupProjectFromCanvasInventory(canvas, id, writeKeyWithinCanvasBarrier);
  });
  await purgeGroupProjectGuidance(id);
}

/** Build the local cascade; release is supplied by the durable membership source. */
export function createLocalGroupProjectDeleteService(releaseBindings: (id: string) => void) {
  const stage = async (execution: ReviewedGroupProjectDeleteExecution | undefined, name: GroupProjectDeleteStage, run: () => void | Promise<unknown>) => {
    execution?.check(); execution?.started(name);
    await run();
    execution?.completed(name);
  };
  const cleanup = async (id: string, execution?: ReviewedGroupProjectDeleteExecution) => {
    const canvas = await readGroupProjectCanvasInventory(id);
    if (execution) {
      await stage(execution, 'canvases', () => removeGroupProjectFromCanvasInventory(canvas, id, writeKeyWithinCanvasBarrier));
      await stage(execution, 'guidance', () => purgeGroupProjectGuidance(id));
    } else {
      await removeGroupProjectFromCanvasInventory(canvas, id, writeKeyWithinCanvasBarrier);
      await purgeGroupProjectGuidance(id);
    }
    // Lead and admin grants on it (#3360): the agent grants store, not a host write; safe to rerun.
    if (execution) {
      await stage(execution, 'roles', () => purgeGroupProjectRoles(id));
      await stage(execution, 'bindings', () => releaseBindings(id));
    } else {
      await purgeGroupProjectRoles(id);
      releaseBindings(id);
    }
    const { purgeGroupProjectActions } = await import('./actions');
    if (execution) {
      await stage(execution, 'actions', () => purgeGroupProjectActions(id));
      await stage(execution, 'stores', () => journal.finishDelete(id, { withinExclusive: true }));
    } else {
      await purgeGroupProjectActions(id);
      await journal.finishDelete(id, { withinExclusive: true });
    }
  };
  const execute = async (id: string, expected: GroupProjectDeletionInventory, execution?: ReviewedGroupProjectDeleteExecution) => withCanvasWriteBarrier(() => groupProjectHost.exclusive(id, async ({ seq }) => {
    execution?.check();
    if (expected.groupProjectId !== id || String(seq) !== expected.revisions[0]) throw new Error('The group project changed. Refresh the impact check before deleting.');
    const current = await readGroupProjectDeletionInventory(id);
    if (JSON.stringify(current) !== JSON.stringify(expected)) throw new Error('The impact changed. Refresh the impact check before deleting.');
    const canvas = await readGroupProjectCanvasInventory(id);
    if (canvas.revision !== expected.revisions[1]) throw new Error('The canvases changed. Refresh the impact check before deleting.');
    if (execution) await stage(execution, 'tombstone', () => journal.beginDelete(id, { expectedSeq: seq, withinExclusive: true }));
    else await journal.beginDelete(id, { expectedSeq: seq, withinExclusive: true });
    try { tel.event('clubhouse.group_project.deleted', []); }
    catch { /* telemetry-exempt: telemetry must not interrupt the confirmed cascade. */ }
    await cleanup(id, execution);
  }));
  const service = createGroupProjectDeletionService({ inventory: readGroupProjectDeletionInventory, cascade: execute });
  const recoverPending = async () => {
      const errors: unknown[] = [];
      for (const tombstone of await journal.listPendingDeletes()) {
        try {
          await withCanvasWriteBarrier(() => journal.exclusivePending(tombstone.groupProjectId, () => cleanup(tombstone.groupProjectId)));
        } catch (error) { errors.push(error); }
      }
      if (errors.length) throw new Error(`${errors.length} group project deletion(s) could not be completed.`);
  };
  return {
    ...service,
    recoverPending,
    /** Host-operation admission supplies the exact private inventory. No token minting,
     * network retry or automatic recovery here: the caller retains partial evidence. */
    executeReviewed(id: string, expected: GroupProjectDeletionInventory, execution: ReviewedGroupProjectDeleteExecution) {
      return execute(id, expected, execution);
    },
    async confirm(id: string, caller: number | string, token: string) {
      try { await service.confirm(id, caller, token); }
      catch (error) {
        // The journal may already be pending. Retry outside both locks, without
        // hiding the original failure from the person who confirmed.
        void recoverPending().catch((retryError) => appLog('core:group-project', 'warn', 'Group project deletion recovery failed', {
          meta: { error: retryError instanceof Error ? retryError.message : String(retryError) },
        }));
        throw error;
      }
    },
  };
}
