/**
 * Helper dispose tools (#2229): `hand_off` and `dispose_helper`, for an
 * orchestrator's own direct helpers. Both are in the `orchestration` tool
 * group, so only agents with orchestration on see or can call them.
 *
 * - hand_off records how the orchestrator took a helper's work (pushed,
 *   merged or copied) on the helper's config. It never disposes.
 * - dispose_helper always runs the delete status checks (#2241). If work would
 *   be lost it changes nothing and returns the facts as a held result, and the
 *   orchestrator decides. `force` overrides uncommitted and unpushed work, but
 *   never a check that couldn't run or a creation another window owns. The
 *   folder always goes to the Trash whole, never erased. Under the
 *   "ask-everything" control level nothing is disposed here: the request goes
 *   to the user (force is refused).
 *
 * Disposing stops the helper, removes its worktree folder and its local
 * branch (only a branch Clubhouse created and that has not moved, see
 * deleteAgentBranch), and keeps its row with `disposedAt`. It never deletes a
 * remote branch.
 *
 * Both find the caller's helpers in every project (#2515) and act on each in
 * the project its row is in; the caller's policy is read from its own
 * project. A helper in another project is in another repository, so its work
 * is handed off as pushed or copied, never merged.
 */

import * as path from 'path';
import { registerGlobalTool } from '../tool-registry';
import type { McpToolResult } from '../types';
import { booleanField, enumField, numberField, objectSchema, stringField } from '../input-schema';
import { agentRegistry } from '../../agent-registry';
import * as agentConfig from '../../agent-config';
import { LANDING_COMMIT_PATTERN } from '../../agent-loss-checks';
import { getOrchestrationPolicy, withAgentLock } from '../../orchestration-policy';
import { isAgentRunning, killAgent } from '../../agent-system';
import { recordDisposeRequest } from '../../helper-dispose-requests';
import { listHelpersEverywhere } from '../../helper-index';
import * as projectStore from '../../project-store';
import { appLog } from '../../log-service';
import { captureHelperEval, type HelperHandoffReview } from '../../helper-evals-store';
import { captureHelperPullRequests, captureHelperTurnCutOff, captureHelperUsage, isHelperMidTurn } from '../../helper-evals-capture';
import { recordHelperDisposed } from '../../../telemetry/helper-usage';
import { broadcastToAllWindows } from '../../../util/ipc-broadcast';
import { findMainWindow } from '../../../ipc/window-handlers';
import { IPC } from '../../../../shared/ipc-channels';
import { isDisposedAgent, pickHelper } from '../../../../shared/agent-helpers';
import {
  HELPER_HANDOFF_HOWS,
  type DurableAgentConfig,
  type HelperDisposeChecks,
  type HelperDisposeRequest,
  type HelperHandoffHow,
} from '../../../../shared/types';
import { formatLandedProofNote, wouldLoseWork } from '../../../../shared/helper-work-summary';
import { errorText } from '../../../../shared/error-text';
import { HELPER_CLOSEOUT_MAX_REVIEW_ROUNDS, HELPER_VERDICTS, type HelperVerdict } from '../../../../shared/helper-evals';

export { formatLandedProofNote };

/** Longest handoff note kept. */
export const HANDOFF_NOTE_MAX_LENGTH = 2000;
/** Most uncommitted file paths listed in a held result. */
const MAX_LISTED_FILES = 50;

function textResult(text: string, isError = false): McpToolResult {
  return { content: [{ type: 'text', text }], isError };
}

function jsonResult(value: unknown, isError = false): McpToolResult {
  return textResult(JSON.stringify(value, null, 2), isError);
}

/** The caller's project, or null when it isn't running under Clubhouse. */
function callerProject(agentId: string): string | null {
  return agentRegistry.get(agentId)?.projectPath ?? null;
}

/**
 * One of the caller's direct helpers in any project, by id or (unambiguous,
 * case-insensitive) name, with the project its row is in. Disposed helpers
 * are included so a repeated dispose answers plainly.
 */
async function findOwnHelper(
  homePath: string,
  callerId: string,
  ref: string,
): Promise<{ helper: DurableAgentConfig; helperPath: string } | { error: string }> {
  const found = pickHelper(await listHelpersEverywhere(homePath, callerId, { includeDisposed: true }), ref);
  if (found === 'several') return { error: `More than one of your helpers is named "${ref}". Use its id.` };
  if (found) return { helper: found.config, helperPath: found.projectPath };
  return { error: `"${ref}" is not one of your helpers. Only an agent's own direct helpers can be handed off or disposed.` };
}

/** The facts a held or user-bound result reports. */
interface DisposeFacts {
  uncommittedFiles: number;
  uncommittedPaths?: string[];
  unpushedCommits: number;
  /** Up to 10 unpushed commits causing `unpushedCommits > 0` (#5883). */
  unpushedCommitDetails?: HelperDisposeChecks['unpushedCommits'];
  /** A Git operation left unfinished, which can hold changes the counts don't show. */
  unfinishedGitOperation?: HelperDisposeChecks['unfinished'];
  unmergedCommits: number | null;
  /** Short name of the base branch `unmergedCommits` was compared against (#5883). */
  unmergedBase?: string;
  /** Git-proven landed-content summary when unpushed commits are already in the remote default branch (#5883). */
  landedProof?: HelperDisposeChecks['landedProof'];
  errors: string[];
  /** Temporary worktrees with work. Disposing never removes them. */
  scratchWorktrees?: HelperDisposeChecks['scratch'];
  /** Other Git worktrees with work inside the helper's folder. They go with it. */
  nestedWorktrees?: HelperDisposeChecks['nested'];
}

/** The facts from `checks`, plus the uncommitted paths while the worktree is still there. */
async function factsFor(projectPath: string, helperId: string, checks: HelperDisposeChecks, listPaths = true): Promise<DisposeFacts> {
  const facts: DisposeFacts = {
    uncommittedFiles: checks.dirty,
    unpushedCommits: checks.unpushed,
    ...(checks.unpushedCommits && checks.unpushedCommits.length > 0 && { unpushedCommitDetails: checks.unpushedCommits }),
    ...(checks.unfinished && { unfinishedGitOperation: checks.unfinished }),
    unmergedCommits: checks.unmerged,
    ...(checks.unmergedBase && { unmergedBase: checks.unmergedBase }),
    ...(checks.landedProof && { landedProof: checks.landedProof }),
    errors: checks.error ? [checks.error] : [],
    ...(checks.scratch && { scratchWorktrees: checks.scratch }),
    ...(checks.nested && { nestedWorktrees: checks.nested }),
  };
  if (listPaths && checks.dirty > 0) {
    try {
      const status = await agentConfig.getWorktreeStatus(projectPath, helperId);
      if (status.uncommittedFiles.length > 0) {
        facts.uncommittedPaths = status.uncommittedFiles.slice(0, MAX_LISTED_FILES).map((f) => f.path);
      }
    } catch {
      // telemetry-exempt: the file list is a courtesy; the count above is the fact
    }
  }
  return facts;
}

function workAtRisk(checks: HelperDisposeChecks): boolean {
  return wouldLoseWork(checks);
}

/**
 * Put the dispose in front of the user: the main window shows it under Needs
 * you with the check facts, and selecting it opens the dispose confirmation
 * (#2232). Returns false when there is no main window.
 */
function requestUserDispose(request: HelperDisposeRequest): boolean {
  const main = findMainWindow();
  if (!main) return false;
  main.webContents.send(IPC.AGENT.HELPER_DISPOSE_REQUEST, request);
  // So the user's answer can be reported to this orchestrator, once (#2232).
  recordDisposeRequest(request.projectPath, request.helperId, request.orchestratorId, request);
  return true;
}

/** Tell windows to reload the project's agents so a disposed helper leaves the rail. */
async function refreshRenderer(projectPath: string): Promise<void> {
  try {
    const project = (await projectStore.list()).find((p) => path.resolve(p.path) === path.resolve(projectPath));
    if (project) broadcastToAllWindows(IPC.WINDOW.REQUEST_DURABLE_RELOAD, project.id);
  } catch {
    // telemetry-exempt: the rail catches up on its next load
  }
}

// ── hand_off ─────────────────────────────────────────────────────────────

export async function handOff(callerId: string, args: Record<string, unknown>): Promise<McpToolResult> {
  const ref = typeof args.helper === 'string' ? args.helper.trim() : '';
  if (!ref) return textResult('Missing required argument: helper', true);
  const how = args.how;
  if (typeof how !== 'string' || !HELPER_HANDOFF_HOWS.includes(how as HelperHandoffHow)) {
    return textResult(`how must be one of: ${HELPER_HANDOFF_HOWS.join(', ')}`, true);
  }
  const note = typeof args.note === 'string' ? args.note.trim().slice(0, HANDOFF_NOTE_MAX_LENGTH) : '';
  let landingCommit: string | undefined;
  if (args.landingCommit !== undefined) {
    if (typeof args.landingCommit !== 'string') {
      return textResult('landingCommit must be a hex commit SHA (7 to 64 hex characters).', true);
    }
    const trimmed = args.landingCommit.trim();
    if (trimmed.length > 0) {
      if (!LANDING_COMMIT_PATTERN.test(trimmed)) {
        return textResult('landingCommit must be a hex commit SHA (7 to 64 hex characters, no flags or ref expressions).', true);
      }
      landingCommit = trimmed.toLowerCase();
    }
  }
  const review: HelperHandoffReview = {};
  if (args.reviewRounds !== undefined) {
    const rounds = args.reviewRounds;
    if (typeof rounds !== 'number' || !Number.isSafeInteger(rounds) || rounds < 0 || rounds > HELPER_CLOSEOUT_MAX_REVIEW_ROUNDS) {
      return textResult(`reviewRounds must be a whole number from 0 to ${HELPER_CLOSEOUT_MAX_REVIEW_ROUNDS}. Leave it out if you don't know.`, true);
    }
    review.reviewRounds = rounds;
  }
  if (args.verdict !== undefined) {
    if (!(HELPER_VERDICTS as readonly unknown[]).includes(args.verdict)) {
      return textResult(`verdict must be one of: ${HELPER_VERDICTS.join(', ')}. Leave it out if you have none.`, true);
    }
    review.verdict = args.verdict as HelperVerdict;
  }

  const projectPath = callerProject(callerId);
  if (!projectPath) return textResult('Clubhouse could not find the project you are running in.', true);
  return withAgentLock(projectPath, callerId, () => handOffLocked(projectPath, callerId, ref, how as HelperHandoffHow, note, landingCommit, review));
}

async function handOffLocked(
  homePath: string,
  callerId: string,
  ref: string,
  how: HelperHandoffHow,
  note: string,
  landingCommit: string | undefined,
  review: HelperHandoffReview,
): Promise<McpToolResult> {
  try {
    const found = await findOwnHelper(homePath, callerId, ref);
    if ('error' in found) return textResult(found.error, true);
    const { helper, helperPath } = found;
    if (isDisposedAgent(helper)) return textResult(`${helper.name} was already disposed. Its inactive record is retained for helper history; it is excluded from the live helper list.`, true);
    if (how === 'merged' && !(await agentConfig.isSameProject(helperPath, homePath))) {
      return textResult(
        `${helper.name} is in another project and repository, so its branch can't be merged into yours. `
          + 'Have it push its branch or open a PR there, then hand off as "pushed" (or "copied" if you copied its changes).',
        true,
      );
    }
    const handoff = await agentConfig.setHelperHandoff(helperPath, helper.id, callerId, {
      how,
      note,
      ...(landingCommit !== undefined ? { landingCommit } : {}),
    });
    captureHelperEval((store) => store.handoff(helper.id, handoff, helper.branch, ...(Object.keys(review).length > 0 ? [review] : [])));
    // After the hand-off itself, which waits for neither git nor the usage store.
    captureHelperPullRequests(helper.id, handoff.note, helper.targetProjectPath ?? helperPath);
    captureHelperUsage(helper.id);
    appLog('core:orchestration', 'info', 'Helper handed off', {
      meta: { orchestratorId: callerId, helperId: helper.id, how, ...(landingCommit ? { landingCommit } : {}) },
    });
    return jsonResult({
      status: 'handed-off',
      helper: { id: helper.id, name: helper.name },
      handoff,
      message: `Recorded that you ${how} ${helper.name}'s work. ${helper.name} was not disposed; use dispose_helper when you are done with it.`,
    });
  } catch (err) {
    // telemetry-exempt: returned to the calling agent
    return textResult(`hand_off failed: ${errorText(err)}`, true);
  }
}

// ── dispose_helper ───────────────────────────────────────────────────────

export async function disposeHelperTool(callerId: string, args: Record<string, unknown>): Promise<McpToolResult> {
  const ref = typeof args.helper === 'string' ? args.helper.trim() : '';
  if (!ref) return textResult('Missing required argument: helper', true);
  const force = args.force === true;

  const projectPath = callerProject(callerId);
  if (!projectPath) return textResult('Clubhouse could not find the project you are running in.', true);
  // Under the caller's policy lock, which turn-off also takes, so the helper
  // can't be released (or disposed by the cascade) in the middle of this call.
  return withAgentLock(projectPath, callerId, () => disposeLocked(projectPath, callerId, ref, force));
}

async function disposeLocked(homePath: string, callerId: string, ref: string, force: boolean): Promise<McpToolResult> {
  try {
    const found = await findOwnHelper(homePath, callerId, ref);
    if ('error' in found) return textResult(found.error, true);
    const { helper, helperPath } = found;
    const elsewhere = !(await agentConfig.isSameProject(helperPath, homePath));
    const who = { id: helper.id, name: helper.name };
    if (isDisposedAgent(helper)) {
      return jsonResult({ status: 'disposed', helper: who, message: `${helper.name} was already disposed. Its inactive record is retained for helper history; it is excluded from the live helper list.` });
    }

    const policy = await getOrchestrationPolicy(homePath, callerId);
    if (!policy) return textResult('Clubhouse could not read your orchestration settings.', true);

    // Helpers of helpers come later in the epic; until then their parent has
    // to settle them, so one with helpers of its own is never disposed here.
    const nested = await listHelpersEverywhere(helperPath, helper.id);
    if (nested.length > 0) {
      return jsonResult({
        status: 'held',
        helper: who,
        reason: 'has-helpers',
        canForce: false,
        message: `${helper.name} has ${nested.length} helper(s) of its own. They have to be disposed or kept first.`,
      });
    }

    const checks = await agentConfig.getDisposeChecks(helperPath, helper.id);
    const facts = await factsFor(helperPath, helper.id, checks);

    if (policy.control === 'ask-everything') {
      const delivered = requestUserDispose({
        projectPath: helperPath,
        ...(elsewhere && { orchestratorProjectPath: homePath }),
        orchestratorId: callerId,
        helperId: helper.id,
        helperName: helper.name,
        checks,
        forceRequested: force,
      });
      appLog('core:orchestration', 'info', 'Helper dispose sent to the user (ask-everything)', {
        meta: { orchestratorId: callerId, helperId: helper.id, forceRequested: force, delivered },
      });
      return jsonResult({
        status: 'sent-to-user',
        helper: who,
        delivered,
        ...facts,
        ...(force ? { forceRefused: true } : {}),
        message: `${force ? 'Force is refused because the user approves every dispose. ' : ''}`
          + (delivered
            ? `The user decides whether ${helper.name} is disposed. Nothing was changed.`
            : `No Clubhouse window is open to ask the user. Nothing was changed; ask the user directly.`),
      });
    }

    if (checks.error) {
      return jsonResult({
        status: 'held',
        helper: who,
        reason: 'check-failed',
        canForce: false,
        ...facts,
        message: `${helper.name} wasn't disposed: ${checks.error}. force can't override this; resolve it or ask the user.`,
      });
    }
    if (workAtRisk(checks) && !force) {
      return jsonResult({
        status: 'held',
        helper: who,
        reason: 'work-at-risk',
        canForce: true,
        ...facts,
        message: `${helper.name} wasn't disposed because disposing would lose work. `
          + (checks.landedProof ? `${formatLandedProofNote(checks.landedProof)} ` : '')
          + 'Save or hand off the work, check with the user, or call dispose_helper again with force: true.',
      });
    }

    // Stop it so it no longer holds its worktree open (EBUSY on Windows).
    const wasRunning = isAgentRunning(helper.id);
    if (wasRunning) {
      const midTurn = isHelperMidTurn(helper.id);
      await killAgent(helper.id, helperPath, undefined, 'agent_tool', { waitForExit: true });
      if (midTurn) captureHelperTurnCutOff(helper.id);
    }

    // disposeHelper checks again now the helper is stopped; force never
    // overrides a check that couldn't run.
    const result = await agentConfig.disposeHelper(helperPath, helper.id, { force, expectedParentId: callerId });
    if (!result.ok) {
      const after = result.checks;
      if (after && (after.error || workAtRisk(after))) {
        return jsonResult({
          status: 'held',
          helper: who,
          reason: after.error ? 'check-failed' : 'work-at-risk',
          canForce: !after.error,
          stopped: wasRunning,
          ...(await factsFor(helperPath, helper.id, after)),
          message: `${result.message}.${wasRunning ? ` ${helper.name} was stopped but not disposed.` : ''}`,
        });
      }
      if (result.worktreeRemoved) {
        await refreshRenderer(helperPath);
        return textResult(
          `dispose_helper failed: ${helper.name} stopped being your helper while it was being disposed. `
            + 'Its worktree folder was already removed, so it was not marked disposed and is now an ordinary agent without a worktree.',
          true,
        );
      }
      return textResult(`dispose_helper failed: ${result.message}`, true);
    }

    // Disposed: recorded before anything else can fail. agent-config already released any Auto reservation.
    recordHelperDisposed(helper.id);
    // Report what the re-check after the stop found: that is what was lost.
    const final = result.checks ?? checks;
    const forced = force && workAtRisk(final);
    captureHelperEval((store) => store.dispose(helper.id, forced, final));
    captureHelperUsage(helper.id, { final: true });
    await refreshRenderer(helperPath);
    appLog('core:orchestration', 'info', 'Helper disposed by its orchestrator', {
      meta: { orchestratorId: callerId, helperId: helper.id, forced },
    });
    return jsonResult({
      status: 'disposed',
      helper: who,
      forced,
      ...(await factsFor(helperPath, helper.id, final, false)),
      message: `${helper.name} was ${wasRunning ? 'stopped and ' : ''}disposed. ${result.folderNote ?? 'Its worktree folder is gone.'} Any pushed remote branch was kept.`
        + (final.landedProof ? ` ${formatLandedProofNote(final.landedProof)}` : '')
        + (final.scratch ? ` Temporary worktrees with work were kept: ${final.scratch.map((entry) => entry.path).join(', ')}.` : ''),
    });
  } catch (err) {
    // telemetry-exempt: returned to the calling agent
    return textResult(`dispose_helper failed: ${errorText(err)}`, true);
  }
}

/** Register `hand_off` and `dispose_helper` in the orchestration tool group. */
export function registerHelperDisposeTools(): void {
  registerGlobalTool(
    'hand_off',
    {
      description:
        'Record how you took one of your helpers\' work: "pushed" (it pushed a branch or PR), ' +
        '"merged" (you merged its branch) or "copied" (you copied its changes). ' +
        'A helper in another project can\'t be "merged": hand it off as "pushed" or "copied". ' +
        'This does not dispose the helper; call dispose_helper immediately afterwards so the completed one-and-done helper does not linger or get reused for unrelated tasks.',
      inputSchema: objectSchema({
        helper: stringField('The helper\'s agent id or name. Only your own direct helpers.'),
        how: enumField([...HELPER_HANDOFF_HOWS], 'How you took the work.'),
        note: stringField(`Short note on what you took (PR, commit, files). Up to ${HANDOFF_NOTE_MAX_LENGTH} characters.`),
        landingCommit: stringField('Optional commit SHA where the work landed on the default branch (e.g. squash-merge or cherry-pick SHA). Recorded as a hint for dispose_helper; never proof on its own.'),
        reviewRounds: numberField('Optional: how many review rounds the work took (0 if it passed without changes). Leave it out if you don\'t know.', { minimum: 0, maximum: HELPER_CLOSEOUT_MAX_REVIEW_ROUNDS }),
        verdict: enumField([...HELPER_VERDICTS], 'Optional: your final verdict on the work. "accepted" as delivered, "accepted_with_changes" when you or another agent had to change it, or "rejected".'),
      }, ['helper', 'how']),
    },
    handOff,
    { group: 'orchestration', grant: { actions: ['agent.dispose'], target: 'my_helpers', askHandledByTool: true } },
  );

  registerGlobalTool(
    'dispose_helper',
    {
      description:
        'Dispose one of your helpers immediately after hand_off (helpers are one-and-done per task): stop it and remove its worktree folder and local branch. ' +
        'A pushed remote branch is never deleted. Clubhouse checks first for uncommitted files, ' +
        'unpushed commits and unmerged commits. If work would be lost, nothing changes and the result ' +
        'has status "held" with the facts; decide whether to save the work, ask the user, or call ' +
        'again with force: true. force overrides lost work, never a check that couldn\'t run. ' +
        'Its folder is moved to the Trash whole, files Git ignores included, and never erased; if it can\'t be moved, it is kept. ' +
        'A checked-out commit that is on no branch is kept, with its history, on a clubhouse-kept branch. ' +
        'If the user asked to approve everything, the request goes to the user and force is refused.',
      inputSchema: objectSchema({
        helper: stringField('The helper\'s agent id or name. Only your own direct helpers.'),
        force: booleanField('Dispose even though uncommitted or unpushed work would be lost.'),
      }, ['helper']),
    },
    disposeHelperTool,
    { group: 'orchestration', grant: { actions: ['agent.dispose'], target: 'my_helpers', askHandledByTool: true } },
  );
}
