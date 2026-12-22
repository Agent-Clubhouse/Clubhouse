import { assertRemoteManagementAuthority } from './remote-management-authority';
/**
 * Deleting a durable agent with its helpers (#3182). The delete dialog and the
 * delete_agent MCP tool both come here, so an orchestrator's helpers are
 * settled the same way whichever started it:
 *
 * 1. With live helpers (in any project, helpers of helpers too) the caller
 *    must say what happens to them. Without a choice nothing changes and the
 *    result lists them.
 * 2. A caller with no dialog (`checkWorktree`) has the agent's own worktree
 *    checked before anything changes: unsaved work refuses a delete that
 *    removes it unless `forceWorktree`, and a check that couldn't run always
 *    refuses one.
 * 3. Helpers are disposed (stopped first, each in its own project, with the
 *    dispose checks; work at risk stops it unless `forceHelpers`) or kept.
 *    Its orchestration gate is closed meanwhile, so it can't start another;
 *    one whose start was already under way is settled too. If any helper is
 *    left, the agent is not deleted and the gate opens again.
 * 4. Quick agents running in its worktree are stopped, as the dialog stops
 *    its quick agents, so none is left working in a folder that is going.
 * 5. The agent is stopped. With `checkWorktree`, its worktree is checked
 *    again now nothing runs in it: work written since the first check
 *    refuses the delete (unless `forceWorktree`), with the helpers settled
 *    and the agent stopped but nothing lost.
 * 6. It is deleted in the chosen mode.
 *
 * It runs under the agent's lock, so a dispose_helper or orchestration change
 * for the same agent can't run in the middle. Nothing here asks the user.
 * Each call is one `clubhouse.agent.delete` flow: a refusal is `skipped`.
 */

import * as path from 'path';
import { assertDeleteReview, hasDeleteReview, noteDeleteReviewEffect } from './delete-review-guard';
import * as agentConfig from './agent-config';
import { agentRegistry } from './agent-registry';
import { isAgentRunning, killAgent } from './agent-system';
import { listHelpersEverywhere } from './helper-index';
import { settleHelpers, withAgentLock } from './orchestration-policy';
import * as dispatcher from './dispatcher/dispatcher-service';
import { appLog } from './log-service';
import { isCrossProjectEnabled, isOrchestrationEnabled, orchestrationControl, setOrchestrationEnabled } from './clubhouse-mcp/orchestration-gate';
import { tel, withErrorType } from '../telemetry/facade';
import { ATTR } from '../../shared/telemetry/attributes';
import type { AgentDeleteMode, AgentDeleteResult, DeleteResult, HelperCascadeResult, HelperDeleteChoice, WorktreeStatus } from '../../shared/types';
import { AsyncLocalStorage } from 'node:async_hooks';
import { withDeleteReview } from './delete-review-guard';
import { onOrchestrationGateChange } from './clubhouse-mcp/orchestration-gate';
import type { RetainedPatchLifecycleInput, RetainedPatchNativePort } from './delete-patch-host-commands';
import type { DeletePatchLifecycleOutcome } from '../../shared/delete-patch-command';
import { LegacyPlainPatchError, legacyPlainPatchRefusal } from './legacy-plain-patch';

export type { AgentDeleteMode, AgentDeleteResult };

export const AGENT_DELETE_MODES: readonly AgentDeleteMode[] = ['commit-push', 'cleanup-branch', 'save-patch', 'force', 'unregister'];

export function isAgentDeleteMode(value: unknown): value is AgentDeleteMode {
  return (AGENT_DELETE_MODES as readonly unknown[]).includes(value);
}

export interface AgentDeleteRequest {
  mode: AgentDeleteMode;
  /** Where save-patch writes the patch. Required for that mode. */
  savePath?: string;
  /** What happens to the agent's helpers. Required when it has any. */
  helpers?: HelperDeleteChoice;
  /** Dispose helpers whose work is at risk anyway. Never overrides a check that couldn't run. */
  forceHelpers?: boolean;
  /** Check the agent's own worktree before anything changes (callers with no dialog). */
  checkWorktree?: boolean;
  /** With `checkWorktree`: delete a worktree with unsaved work anyway. A failed check still refuses. */
  forceWorktree?: boolean;
}

/** Whether `child` is `root` or a folder inside it. */
function isWithin(root: string, child: string): boolean {
  const norm = (p: string) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  const rel = path.relative(norm(root), norm(child));
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Running quick agents working in the agent's worktree: the quick agents
 * started from it (they run in its worktree), and any other quick run
 * pointed inside it. Main knows no parent link for a quick agent, only where
 * it runs.
 */
function runningQuickAgentsIn(worktreePath: string | undefined): Array<{ id: string; projectPath: string }> {
  if (!worktreePath) return [];
  const out: Array<{ id: string; projectPath: string }> = [];
  for (const [id, registration] of agentRegistry.getAllRegistrations()) {
    if (!id.startsWith('quick_') || !registration.cwd || !isAgentRunning(id)) continue;
    if (isWithin(worktreePath, registration.cwd)) out.push({ id, projectPath: registration.projectPath });
  }
  return out;
}

const MODE_ATTR: Record<AgentDeleteMode, Parameters<typeof ATTR.deleteMode>[0]> = {
  'commit-push': 'commit_push',
  'cleanup-branch': 'cleanup_branch',
  'save-patch': 'save_patch',
  force: 'force',
  unregister: 'unregister',
};

/**
 * A delete that was refused rather than failed: nothing was lost and the
 * caller can choose again (helpers to choose for, work at risk, a worktree
 * with unsaved work). A helper that failed part way is a failure.
 */
export function isDeleteRefusal(result: AgentDeleteResult): boolean {
  if (result.ok || result.stopFailed) return false;
  if (result.needsHelperChoice || result.worktree) return true;
  return !!result.helpers && !result.helpers.ok && !result.helpers.failed?.length;
}

/** Modes that remove the worktree with whatever is in it. */
function losesWorktree(mode: AgentDeleteMode): boolean {
  return mode === 'force';
}

function worktreeHasWork(status: WorktreeStatus): boolean {
  return status.uncommittedFiles.length > 0 || status.unpushedCommits.length > 0;
}

export async function deleteAgent(projectPath: string, agentId: string, request: AgentDeleteRequest): Promise<AgentDeleteResult> {
  if (!isAgentDeleteMode(request.mode)) return { ok: false, message: `Unknown delete mode: ${String(request.mode)}` };
  if (request.mode === 'save-patch' && !request.savePath) return { ok: false, message: 'save-patch needs a file to save to' };
  if (dispatcher.isDispatcherPath(projectPath) || dispatcher.isDispatcherIdentityAgentId(agentId)) {
    return { ok: false, message: 'The Dispatcher can\'t be deleted.' };
  }
  return tel.flow('clubhouse.agent.delete', { attrs: [ATTR.deleteMode(MODE_ATTR[request.mode])] },
    () => withErrorType('delete_failed', () => withAgentLock(projectPath, agentId, () => deleteLocked(projectPath, agentId, request))),
    { classify: (r) => (r.ok ? 'ok' : isDeleteRefusal(r) ? { outcome: 'skipped' } : { error: 'delete_failed' }) });
}

/** Its orchestration gate as it is, to close while helpers settle and open again if the agent stays. */
function closeGate(agentId: string): () => void {
  assertRemoteManagementAuthority();
  if (!isOrchestrationEnabled(agentId)) return () => {};
  const crossProject = isCrossProjectEnabled(agentId);
  const control = orchestrationControl(agentId);
  setOrchestrationEnabled(agentId, false);
  return () => setOrchestrationEnabled(agentId, true, { crossProject, ...(control !== undefined && { control }) });
}

async function deleteLocked(projectPath: string, agentId: string, request: AgentDeleteRequest): Promise<AgentDeleteResult> {
  // The local destination picker does not supply a reviewed agent-tool intent.
  // Refuse this unsupported composition before loading/recovering agent state.
  if (request.mode === 'save-patch' && hasDeleteReview()) {
    const refused = legacyPlainPatchRefusal(new LegacyPlainPatchError('legacy_patch_guarded_context_unsupported'));
    return { ok: false, message: `${refused.message} Nothing was stopped or deleted.` };
  }
  await assertDeleteReview(projectPath, agentId);
  const agent = await agentConfig.getDurableConfig(projectPath, agentId);
  // Already gone (a failed creation rolled back, or another window deleted it):
  // there is nothing left to delete, so the row a window still shows can go (#3246).
  if (!agent) return { ok: true, deleted: true, message: 'It was already removed.' };
  const patchOriginal = request.mode === 'save-patch' ? structuredClone(agent) : undefined;

  const helpers = await listHelpersEverywhere(projectPath, agentId, { recursive: true });
  if (helpers.length > 0 && !request.helpers) {
    return {
      ok: false,
      message: `${agent.name} has ${helpers.length === 1 ? '1 helper' : `${helpers.length} helpers`}. Choose whether to delete or keep ${helpers.length === 1 ? 'it' : 'them'}.`,
      needsHelperChoice: { helpers: helpers.map(({ config }) => ({ id: config.id, name: config.name })) },
    };
  }

  let patch: Awaited<ReturnType<typeof agentConfig.prepareLegacySaveAsPatch>> | undefined;
  if (request.mode === 'save-patch') {
    if (helpers.length) return { ok: false, message: 'A plain patch cannot preserve these helpers. Keep the agent and handle its helpers separately. Nothing was changed.' };
    if (request.checkWorktree && !request.forceWorktree) return { ok: false, message: 'Deleting after a nonempty patch needs an explicit worktree force choice for this caller. Nothing was changed.' };
    try { patch = await agentConfig.prepareLegacySaveAsPatch(projectPath, agentId, request.savePath!, patchOriginal); patch.current(); }
    catch (error) {
      const refused = legacyPlainPatchRefusal(error);
      appLog('core:agent-config', 'info', 'Plain patch deletion refused', { meta: { agentId, reason: refused.code } });
      return { ok: false, message: `${refused.message} Nothing was stopped or deleted; any partial output was kept.` };
    }
  }

  // Save-patch uses protected replay instead of status/diff that may refresh the live index.
  const checksWorktree = request.mode !== 'save-patch' && !!request.checkWorktree && losesWorktree(request.mode) && !!agent.worktreePath;
  // Checked before the helpers are touched, so a refusal changes nothing.
  if (checksWorktree) {
    const refused = worktreeRefusal(agent.name, await agentConfig.getWorktreeStatus(projectPath, agentId), request, 'Nothing was changed.');
    if (refused) return refused;
  }

  patch?.current();
  const reopenGate = closeGate(agentId);
  let deleted = false;
  try {
    let cascade: HelperCascadeResult | undefined;
    if (helpers.length > 0 && request.helpers) {
      cascade = await settleHelpers(projectPath, agentId, request.helpers, request.forceHelpers);
      // A start already under way when the gate closed can still land: settle it the same way.
      if (cascade.ok && (await listHelpersEverywhere(projectPath, agentId, { recursive: true })).length > 0) {
        const again = await settleHelpers(projectPath, agentId, request.helpers, request.forceHelpers);
        cascade = {
          ...again,
          helperIds: [...(cascade.helperIds ?? []), ...(again.helperIds ?? [])],
          ...((cascade.disposedAgents || again.disposedAgents) && { disposedAgents: [...(cascade.disposedAgents ?? []), ...(again.disposedAgents ?? [])] }),
        };
      }
      if (!cascade.ok) {
        appLog('core:agent-config', 'info', 'Agent delete stopped by its helpers', {
          meta: { agentId, choice: request.helpers, blocked: cascade.blocked?.length ?? 0, failed: cascade.failed?.length ?? 0 },
        });
        return { ok: false, message: cascade.message, helpers: cascade };
      }
    }

    // Waits for each to exit, so none holds the worktree open (EBUSY on Windows).
    const quickAgents = runningQuickAgentsIn(agent.worktreePath);
    for (const quick of quickAgents) {
      noteDeleteReviewEffect();
      await killAgent(quick.id, quick.projectPath, undefined, 'user', { waitForExit: true });
    }

    const stopped = { ...(cascade && { helpers: cascade }), ...(quickAgents.length > 0 && { stoppedQuickAgents: quickAgents.map((q) => q.id) }) };
    // A stop that fails, or leaves it running, refuses the delete: the worktree
    // isn't removed under a running agent. Settled helpers are still reported (#3199).
    if (isAgentRunning(agentId)) {
      let stopError: string | undefined;
      try {
        noteDeleteReviewEffect();
        await killAgent(agentId, projectPath, undefined, 'user', { waitForExit: true, throwOnFailure: true });
      } catch (err) {
        // telemetry-exempt: the result carries the failure; the delete flow records it as delete_failed.
        stopError = err instanceof Error ? err.message : String(err);
      }
      if (stopError !== undefined || isAgentRunning(agentId)) {
        const settled = cascade ? 'Its helpers were settled, but it' : 'It';
        appLog('core:agent-config', 'warn', 'Agent delete stopped: the agent did not stop', { meta: { agentId, error: stopError ?? 'agent_still_running' } });
        return {
          ok: false,
          message: `${agent.name} couldn't be stopped${stopError ? ` (${stopError})` : ''}. ${settled} was not deleted.`,
          stopFailed: stopError !== undefined ? 'stop_failed' : 'agent_still_running',
          ...stopped,
        };
      }
    }

    // Again now nothing runs in it: work written while helpers settled and agents stopped isn't lost.
    if (checksWorktree) {
      const refused = worktreeRefusal(agent.name, await agentConfig.getWorktreeStatus(projectPath, agentId), request,
        `${cascade ? 'Its helpers were settled and it' : 'It'} was stopped, but nothing was deleted.`);
      if (refused) return { ...refused, ...stopped };
    }

    try {
      await assertDeleteReview(projectPath, agentId);
    } catch (err) {
      // telemetry-exempt: returned with every helper/stop consequence already incurred.
      return { ok: false, message: err instanceof Error ? err.message : String(err), ...stopped };
    }
    let result: DeleteResult;
    try {
      result = await deleteInMode(projectPath, agentId, request, patch);
    } catch (err) {
      if (patch) return { ...patch.failure(err), ...stopped };
      // Batch receipts must retain already-settled helpers even if a late guard or write throws.
      // telemetry-exempt: the receipt carries the failure and consequences.
      if (!hasDeleteReview()) throw err;
      return { ok: false, message: err instanceof Error ? err.message : String(err), ...stopped };
    }
    deleted = result.ok;
    return { ...result, ...(result.ok && { deleted: true }), ...stopped };
  } finally {
    if (!deleted) reopenGate();
  }
}

/** Unsaved work in the worktree, or a check that couldn't run, refuses a delete that would remove it. */
function worktreeRefusal(name: string, status: WorktreeStatus, request: AgentDeleteRequest, changed: string): AgentDeleteResult | null {
  if (status.checkError) {
    return {
      ok: false,
      message: `${name}'s worktree couldn't be checked for unsaved work (${status.checkError}), so it can't be deleted, even with force. Keeping its files on disk still works. ${changed}`,
      worktree: status,
    };
  }
  if (worktreeHasWork(status) && !request.forceWorktree) {
    return { ok: false, message: `${name}'s worktree has unsaved work that deleting it would lose. ${changed}`, worktree: status };
  }
  return null;
}

async function deleteInMode(projectPath: string, agentId: string, request: AgentDeleteRequest, patch?: Awaited<ReturnType<typeof agentConfig.prepareLegacySaveAsPatch>>): Promise<DeleteResult> {
  let result: DeleteResult;
  switch (request.mode) {
    case 'commit-push': result = await agentConfig.deleteCommitAndPush(projectPath, agentId); break;
    case 'cleanup-branch': result = await agentConfig.deleteWithCleanupBranch(projectPath, agentId); break;
    case 'save-patch': result = patch ? await patch.run(() => agentConfig.deleteSaveAsPatch(projectPath, agentId, request.savePath!))
      : await agentConfig.deleteSaveAsPatch(projectPath, agentId, request.savePath!); break;
    case 'force': result = await agentConfig.deleteForce(projectPath, agentId); break;
    case 'unregister': result = await agentConfig.deleteUnregister(projectPath, agentId); break;
  }
  return result;
}

type RetainedRuntime = {
  id: string; projectPath: string; kind: 'root' | 'helper' | 'quick';
  registration: ReturnType<typeof agentRegistry.get>; identity: string;
  running: boolean; stopping: boolean; stopped: boolean; retired: boolean;
};
type RetainedLifecycle = { input: RetainedPatchLifecycleInput; current(): void; live: boolean; executing: boolean };
const retainedLifecycle = new AsyncLocalStorage<RetainedLifecycle>();
const retainedFail = (): never => { throw new Error('patch_retained_original_lifecycle_changed'); };
const runtimeIdentity = (registration: ReturnType<typeof agentRegistry.get>) => JSON.stringify(registration && [registration.projectPath,
  registration.cwd, registration.orchestrator, registration.runtime, registration.nonce]);

/** Required main-private native port. No IPC/MCP/Annex handler or capability is registered by this entry. */
export const retainedPatchNativePort: RetainedPatchNativePort = {
  async around(raw, admit, observe) {
    const input = { ...raw, selection: structuredClone(raw.selection), review: structuredClone(raw.review), participants: structuredClone(raw.participants) };
    input.current();
    const row = input.review.items[0], root = input.participants.find(value => value.agentId === input.selection.agentId);
    if (!root || root.projectId !== input.selection.projectId || input.review.items.length !== 1 || row?.status !== 'ready' || row.mode !== 'save-patch'
      || row.worktree !== 'delete' || row.helpers !== input.selection.helpers || row.force !== input.selection.force || row.target?.agentId !== root.agentId
      || row.target.project !== root.projectPath || row.target.worktreePath !== root.worktreePath || row.target.branch !== root.branch
      || input.participants.length > 65 || new Set(input.participants.map(value => value.agentId)).size !== input.participants.length
      || dispatcher.isDispatcherPath(root.projectPath) || dispatcher.isDispatcherIdentityAgentId(root.agentId)) retainedFail();
    const destructive = input.participants.filter(value => value.agentId === root.agentId || input.selection.helpers === 'dispose');
    const views = [row.target, ...(input.selection.helpers === 'dispose' ? row.helperTargets : [])];
    if (views.length !== destructive.length || destructive.some(target => !views.some(view => view.agentId === target.agentId && view.project === target.projectPath
      && view.worktreePath === target.worktreePath && view.branch === target.branch))) retainedFail();
    // The host's protected source reader supplies these exact reviewed views. Force never overrides failed/unknown checks.
    for (const view of views) {
      const work = view.work;
      if (!work?.isValid || work.checkError || work.worktreeMissing || !Array.isArray(work.uncommittedFiles) || !Array.isArray(work.unpushedCommits)
        || !input.selection.force && worktreeHasWork(work)) retainedFail();
    }
    const quicks = () => [...new Map(destructive.flatMap(target => runningQuickAgentsIn(target.worktreePath)).map(value => [value.id, value])).values()];
    const originalQuicks = quicks(); if (originalQuicks.length > 64) retainedFail();
    const pins: RetainedRuntime[] = [...input.participants.map(target => ({ id: target.agentId, projectPath: target.projectPath,
      kind: target.agentId === root.agentId ? 'root' as const : 'helper' as const })), ...originalQuicks.map(target => ({ ...target, kind: 'quick' as const }))]
      .map(target => {
        const registration = agentRegistry.get(target.id), running = isAgentRunning(target.id);
        if (running && !registration || registration && (registration.projectPath !== target.projectPath
          || target.kind !== 'quick' && registration.cwd !== input.participants.find(value => value.agentId === target.id)!.worktreePath)) retainedFail();
        return { ...target, registration, identity: runtimeIdentity(registration), running, stopping: false, stopped: false, retired: false };
      });
    if (new Set(pins.map(pin => pin.id)).size !== pins.length) retainedFail();
    let live = true, ownGateChange = false, gateRetired = false;
    const progress: DeletePatchLifecycleOutcome = { gate: 'unchanged', stops: [] };
    const report = () => observe(structuredClone(progress));
    const current = () => {
      input.current(); if (!live || gateRetired) retainedFail();
      for (const pin of pins) {
        const registration = agentRegistry.get(pin.id), running = isAgentRunning(pin.id);
        if (pin.retired || registration !== pin.registration && !(pin.registration && !registration && (pin.stopping || pin.stopped))
          || registration && runtimeIdentity(registration) !== pin.identity || running && (!pin.running || pin.stopped)
          || !running && pin.running && !pin.stopping && !pin.stopped) retainedFail();
      }
      if (quicks().some(quick => !originalQuicks.some(original => original.id === quick.id && original.projectPath === quick.projectPath))) retainedFail();
      input.current();
    };
    const unsubscribeRuntime = agentRegistry.onAuthChange(id => {
      const pin = pins.find(pin => pin.id === id); if (pin && (!(pin.stopping || pin.stopped) || agentRegistry.get(id))) pin.retired = true;
    });
    const unsubscribeGate = onOrchestrationGateChange(id => { if (id === root.agentId && !ownGateChange) gateRetired = true; });
    const scope: RetainedLifecycle = { input, current, live: true, executing: false };
    try {
      await withAgentLock(root.projectPath, root.agentId, () => retainedLifecycle.run(scope, () => withDeleteReview(async (projectPath, agentId) => {
        current(); if (!destructive.some(target => target.projectPath === projectPath && target.agentId === agentId)) retainedFail();
      }, async () => {
        current(); const admission = await admit(current);
        let reopen: (() => void) | undefined, attempted = false;
        let result: Awaited<ReturnType<typeof admission.execute>> | undefined;
        try {
          current(); admission.checkBeforeRuntime(); current();
          ownGateChange = true; try { reopen = closeGate(root.agentId); } finally { ownGateChange = false; }
          progress.gate = 'closed'; report();
          // Ordinary settleHelpers would dispose/release before the all-target coordinator; the retained path never calls it.
          const stopIds = [...pins.filter(pin => pin.kind === 'helper' && input.selection.helpers === 'dispose'), ...pins.filter(pin => pin.kind === 'quick'), pins.find(pin => pin.kind === 'root')!];
          for (const pin of stopIds) {
            current(); admission.checkBeforeRuntime();
            const stopped: DeletePatchLifecycleOutcome['stops'][number] = { agentId: pin.id, kind: pin.kind, requested: false, state: pin.running ? 'not_requested' : 'already_stopped' };
            progress.stops.push(stopped); report();
            if (!pin.running) continue;
            let failure = false;
            pin.stopping = true;
            try {
              await killAgent(pin.id, pin.projectPath, undefined, 'user', { waitForExit: true, throwOnFailure: true, beforeStop: () => {
                current(); admission.checkBeforeRuntime(); admission.beforeFirstEffect?.(); current(); stopped.requested = true; stopped.state = 'unknown'; noteDeleteReviewEffect();
              } });
            } catch { failure = true; stopped.stopError = 'stop_failed'; } // telemetry-exempt: report the bounded actual stop observation, never a private runtime error.
            finally {
              const registration = agentRegistry.get(pin.id), running = isAgentRunning(pin.id);
              const same = !pin.retired && (registration === pin.registration || !registration) && (!registration || runtimeIdentity(registration) === pin.identity);
              pin.stopped = same && !running; pin.stopping = false;
              stopped.state = !same ? 'unknown' : stopped.requested ? (running ? 'still_running' : 'stopped') : (running ? 'not_requested' : 'unknown'); report();
            }
            current(); if (failure || !pin.stopped) retainedFail();
            // The existing stop waits for exit bookkeeping. Flush/compare under the
            // same original plan before any further stop or destructive admission.
            if (pin.kind !== 'quick') { await admission.stopped?.({ projectPath: pin.projectPath, agentId: pin.id }); current(); }
          }
          current(); admission.checkBeforeRuntime(); current();
          scope.executing = true; attempted = true; result = await admission.execute(); current();
        } finally {
          scope.executing = false;
          if (reopen) {
            const rootResult = result?.targets.find(value => value.target.agentId === root.agentId && value.target.projectId === root.projectId);
            if (attempted && (!rootResult || rootResult.effects.length || rootResult.gone !== false && rootResult.gone !== null)) progress.gate = rootResult?.gone === true ? 'kept_closed' : 'unknown';
            else {
              try {
                current(); const original = agentConfig.peekCachedDurableConfig(root.projectPath, root.agentId);
                if (!original || original.createdAt !== root.createdAt || original.worktreePath !== root.worktreePath || original.branch !== root.branch) retainedFail();
                current(); ownGateChange = true; try { reopen(); } finally { ownGateChange = false; } progress.gate = 'restored';
              } catch { progress.gate = 'unknown'; } // telemetry-exempt: retirement cannot reopen another incarnation's gate.
            }
            report();
          }
          admission.dispose();
        }
      })));
    } finally { scope.live = false; live = false; unsubscribeRuntime(); unsubscribeGate(); }
  },
  async runTarget(target, selection, originalCurrent) {
    const scope = retainedLifecycle.getStore();
    if (!scope?.live || !scope.executing || !hasDeleteReview()) retainedFail();
    scope.current(); originalCurrent();
    if (JSON.stringify(selection) !== JSON.stringify(scope.input.selection)) retainedFail();
    const participant = scope.input.participants.find(value => value.projectId === target.target.projectId && value.agentId === target.target.agentId);
    const original = target.original;
    if (!participant || participant.projectPath !== original.projectPath || participant.agentId !== original.agentId || participant.createdAt !== original.createdAt
      || participant.worktreePath !== original.path || participant.branch !== original.branch) retainedFail();
    if (original.agentId === selection.agentId) return agentConfig.deleteDurable(original.projectPath, original.agentId);
    if (selection.helpers !== 'dispose' || !participant.parentAgentId) retainedFail();
    return agentConfig.disposeRetainedPatchHelper(original, { agentId: participant.parentAgentId, ...(participant.parentProjectPath && { projectPath: participant.parentProjectPath }) });
  },
};
