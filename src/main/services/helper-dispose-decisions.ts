/**
 * The user's answers to helper disposes (#2232): disposing one from the UI or
 * a paired phone, and telling the orchestrator that asked what was decided.
 */

import { folderRemoval } from './agent-folder-removal';
import { isDisposedAgent } from '../../shared/agent-helpers';
import * as agentConfig from './agent-config';
import * as agentSystem from './agent-system';
import * as orchestrationPolicy from './orchestration-policy';
import { appLog } from './log-service';
import { captureHelperEval } from './helper-evals-store';
import { captureHelperTurnCutOff, captureHelperUsage, isHelperMidTurn } from './helper-evals-capture';
import { deliverToAgent } from './deliver-to-agent';
import { mayHaveLanded } from './agent-runtime/terminal-input-guard';
import { takeDisposeRequest, findDisposeRequest } from './helper-dispose-requests';
import { wouldLoseWork } from '../../shared/helper-work-summary';
import type { HelperDisposeChecks, HelperDisposeDecision, HelperDisposeResult } from '../../shared/types';

/** Work disposing would lose. A check that couldn't run is handled on its own: force never overrides it. */
export function workAtRisk(checks: HelperDisposeChecks): boolean {
  return wouldLoseWork(checks);
}

/** More at risk now than the user saw: a failed check, more dirty files or unpushed commits, or another unfinished Git operation. */
export function worseThan(now: HelperDisposeChecks, seen: HelperDisposeChecks): boolean {
  return (!!now.error && !seen.error) || now.dirty > seen.dirty || now.unpushed > seen.unpushed
    || (!!now.unfinished && now.unfinished !== seen.unfinished);
}

/**
 * Dispose a helper for the user (#2232), in the dispose_helper tool's order:
 * check; refuse a failed check, or work at risk without force, before
 * stopping anything; stop it if main has it running (never the renderer's
 * status, which can be stale) and wait for the exit; check again, and refuse
 * with `changed` when more is at risk than the user confirmed; then dispose.
 * Runs under the orchestrator's policy lock, as the tool and turn-off do.
 */
export async function disposeHelperForUser(
  projectPath: string,
  helperId: string,
  options: { force: boolean; seen?: HelperDisposeChecks; erase?: boolean },
): Promise<HelperDisposeResult> {
  // A person asked for this one, so its folder is moved to the Trash whole, or erased once that has failed.
  return folderRemoval.run({ person: { agentId: helperId, ...(options.erase && { erase: true as const }) } },
    () => disposeForUser(projectPath, helperId, options));
}

async function disposeForUser(
  projectPath: string,
  helperId: string,
  options: { force: boolean; seen?: HelperDisposeChecks },
): Promise<HelperDisposeResult> {
  const config = await agentConfig.getDurableConfig(projectPath, helperId);
  if (!config) return { ok: false, message: 'Agent not found' };
  const parentId = config.parentAgentId;
  if (!parentId) return { ok: false, message: `${config.name} isn't a helper` };
  return orchestrationPolicy.withAgentLock(projectPath, parentId, async () => {
    const checks = await agentConfig.getDisposeChecks(projectPath, helperId);
    // A failed check stops it, unless they confirmed deleting everything in a folder that can be moved.
    const blocks = (found: HelperDisposeChecks) => !!found.error && !(options.force && found.canDeleteAll);
    if (blocks(checks)) {
      return { ok: false, message: `${config.name} wasn't deleted (${checks.error})`, checks };
    }
    if (workAtRisk(checks) && !options.force) {
      return { ok: false, message: `${config.name} has work that deleting would lose`, checks };
    }
    const seen = options.seen ?? checks;
    if (worseThan(checks, seen)) {
      return { ok: false, changed: true, message: `${config.name} has more unsaved work than when you confirmed`, checks };
    }

    let stopped = false;
    if (agentSystem.isAgentRunning(helperId)) {
      // It holds its worktree open while it runs (EBUSY on Windows).
      const midTurn = isHelperMidTurn(helperId);
      await agentSystem.killAgent(helperId, projectPath, undefined, 'user', { waitForExit: true });
      if (midTurn) captureHelperTurnCutOff(helperId);
      stopped = true;
      const after = await agentConfig.getDisposeChecks(projectPath, helperId);
      if (blocks(after) || worseThan(after, seen)) {
        return {
          ok: false,
          changed: true,
          stopped,
          message: after.error
            ? `${config.name} was stopped, then couldn't be checked (${after.error})`
            : `${config.name} saved more work before it stopped`,
          checks: after,
        };
      }
    }

    const result = await agentConfig.disposeHelper(projectPath, helperId, { force: options.force, expectedParentId: parentId });
    if (result.ok) {
      const final = result.checks ?? checks;
      captureHelperEval((store) => store.dispose(helperId, options.force && workAtRisk(final), final));
      captureHelperUsage(helperId, { final: true });
    }
    return { ok: result.ok, message: result.message, ...(result.checks ? { checks: result.checks } : {}), ...(stopped ? { stopped } : {}),
      ...(result.trashFailed && { trashFailed: true as const }), ...(result.notice && { notice: result.notice }) };
  });
}

/**
 * Tell an orchestrator what the user decided about the dispose it asked for
 * (#2229 ask-everything), through its runtime as the helper tools do. Main
 * picks the orchestrator (the helper's parent) and the text; the renderer
 * only names the helper and the decision. Refused unless main sent that
 * parent's request for this helper, and each request is answered once.
 */
export async function reportDisposeDecision(
  projectPath: string,
  helperId: string,
  decision: HelperDisposeDecision,
): Promise<{ ok: boolean; delivered: boolean; message: string }> {
  const config = await agentConfig.getDurableConfig(projectPath, helperId);
  if (!config) return { ok: false, delivered: false, message: 'Agent not found' };
  const parentId = config.parentAgentId;
  if (!parentId) return { ok: false, delivered: false, message: `${config.name} isn't a helper` };
  if (!takeDisposeRequest(projectPath, helperId, parentId)) {
    return { ok: false, delivered: false, message: `No dispose request for ${config.name} is waiting on the user` };
  }
  return deliverDisposeDecision(config, parentId, decision);
}

/** Claim the existing request before stopping, so a competing delete answer cannot win during the stop. */
export async function sleepDisposeRequest(projectPath: string, helperId: string, requestId: string, assertAuthorized: () => void): Promise<{ ok: boolean; stopped: boolean; message: string }> {
  const config = await agentConfig.getDurableConfig(projectPath, helperId);
  const pending = findDisposeRequest(requestId);
  if (!config?.parentAgentId || isDisposedAgent(config) || !pending || pending.request.helperId !== helperId || pending.request.orchestratorId !== config.parentAgentId || pending.request.projectPath !== projectPath) return { ok: false, stopped: false, message: 'This helper request is no longer current.' };
  if (pending.request.checks.error) return { ok: false, stopped: false, message: 'Check this helper again before choosing Just sleep.' };
  assertAuthorized();
  if (!takeDisposeRequest(projectPath, helperId, config.parentAgentId)) return { ok: false, stopped: false, message: 'This helper request was already answered.' };
  let stopped = false;
  try {
    if (agentSystem.isAgentRunning(helperId)) {
      const midTurn = isHelperMidTurn(helperId);
      await agentSystem.killAgent(helperId, projectPath, undefined, 'user', { waitForExit: true });
      if (midTurn) captureHelperTurnCutOff(helperId);
      stopped = true;
    }
  } catch (err) {
    // telemetry-exempt: surfaced in returned { ok: false, message } and 'declined' decision is still delivered to the orchestrator
    // The person declined deletion even if stopping failed. Never restore a request another surface could delete.
    await deliverDisposeDecision(config, config.parentAgentId, 'declined');
    return { ok: false, stopped, message: err instanceof Error ? err.message : String(err) };
  }
  await deliverDisposeDecision(config, config.parentAgentId, 'declined');
  return { ok: true, stopped, message: 'Kept the helper and its files.' };
}

/** The orchestrator still hears of it: with its next turn, or when it wakes. */
async function keepDisposeDecision(config: { id: string; name: string }, parentId: string, text: string, unconfirmed = false): Promise<void> {
  const { keepForOwner } = await import('./helper-ownership/owner-delivery');
  keepForOwner(parentId, {
    kind: 'message', text: `[Clubhouse] ${text}`, routed: [{ fromClubhouse: true, text }], helperId: config.id, helperName: config.name,
  }, unconfirmed);
}

async function deliverDisposeDecision(config: { id: string; name: string }, parentId: string, decision: HelperDisposeDecision): Promise<{ ok: boolean; delivered: boolean; message: string }> {
  const text = decision === 'disposed'
    ? `The user approved your request and disposed of ${config.name}.`
    : `The user declined your request to dispose of ${config.name}. Nothing was changed.`;
  try {
    const outcome = await deliverToAgent(parentId, `[Clubhouse] ${text}`, {
      asleep: 'refuse', busy: 'send', options: {
        source: 'mcp', taskId: `dispose_${Date.now().toString(36)}`, routed: [{ fromClubhouse: true, text }],
      },
    });
    if (outcome.outcome === 'refused') {
      await keepDisposeDecision(config, parentId, text);
      return { ok: true, delivered: false, message: "The orchestrator isn't running. It is told when it next wakes." };
    }
    if (outcome.outcome === 'stopping') {
      await keepDisposeDecision(config, parentId, text);
      const message = 'The orchestrator is shutting down. It is told when it next wakes.';
      appLog('core:orchestration', 'warn', 'Dispose decision not delivered', { meta: { orchestratorId: parentId, error: message } });
      return { ok: true, delivered: false, message };
    }
    return { ok: true, delivered: true, message: 'Reported' };
  } catch (err) {
    // telemetry-exempt: logged; the user's decision already stands
    const message = err instanceof Error ? err.message : String(err);
    appLog('core:orchestration', 'warn', 'Dispose decision not delivered; keeping it for the orchestrator', { meta: { orchestratorId: parentId, error: message } });
    await keepDisposeDecision(config, parentId, text, mayHaveLanded(err));
    return { ok: true, delivered: false, message };
  }
}
