import type { DeleteAgentReviewTarget, DeleteAgentsReview, DeleteAgentsReviewItem } from '../../../../shared/delete-agents';
import { GRANT_REQUEST_DETAILS_MAX, GRANT_REQUEST_TTL_MS } from '../../../../shared/grant-requests';
import { isDisposedAgent } from '../../../../shared/agent-helpers';
import { nestedWorkText, worktreeHasWork } from '../../../../shared/helper-work-summary';
import type { GrantCallTarget } from '../../../../shared/agent-grants';
import * as agentConfig from '../../agent-config';
import { agentRegistry } from '../../agent-registry';
import { assertNoQuickAgentsIn, deleteAgent, isDeleteRefusal, QuickAgentInWorktreeError } from '../../agent-delete';
import { duringDelete } from '../../delete-in-progress';
import { deleteReviewFingerprint } from '../../delete-review-state';
import { deleteRecordKey, withDeleteReview, type DeleteReviewProgress, type DeleteRecordAction } from '../../delete-review-guard';
import { assertRemoteManagementAuthority, RemoteManagementAuthorityError } from '../../remote-management-authority';
import { listHelpersEverywhere } from '../../helper-index';
import * as projects from '../../project-store';
import { callApprovalVersion, callKey, consumeCallApprovalScope, recordGrantRequest, listGrantRequests, grantRequestKey } from '../../grant-requests';
import { agentNameOf } from '../ask-first';
import { resolvedAgentGrantTarget } from '../arg-targets';
import { checkDeleteAgentsTarget, checkToolGrant } from '../grant-check';
import { grantApprovalContext, registerGlobalTool } from '../tool-registry';
import { isDispatcherAgent } from '../dispatcher-gate';
import type { ToolGrantDeclaration } from '../tool-grants';
import type { McpToolResult } from '../types';
import { FolderInspectionRefusal } from '../../agent-errors';
import { jsonResult } from '../tool-result';

// Preserve explicit review refusals. Native and driver exceptions can include
// private paths or command output, including when presented before approval.
class ReviewRefusal extends Error {}

function reviewMessage(error: unknown): string {
  if (error instanceof ReviewRefusal || error instanceof FolderInspectionRefusal
    || error instanceof QuickAgentInWorktreeError || error instanceof RemoteManagementAuthorityError) return error.message;
  return 'Clubhouse could not complete this deletion check. Review the agent and try again.';
}

// Resolution and approval belong to this operation, as for template pushes.
const GRANT: ToolGrantDeclaration = { actions: ['agent.dispose'], target: 'agent_arg' };
interface TargetSnapshot { review: DeleteAgentReviewTarget; recordKey: string; fingerprint: string; grant: GrantCallTarget; projectId: string; excludedBranches: string[] }
interface PlanItem { review: DeleteAgentsReviewItem; target?: TargetSnapshot; helpers: TargetSnapshot[] }
interface Plan { kind: 'delete_agents'; version: number; until: number; context: string; items: PlanItem[] }

function targets(items: PlanItem[]) { return new Map([[GRANT, items.flatMap((row) => row.target ? [row.target.grant] : [])]]); }
function context(caller: string, args: Record<string, unknown>, items: PlanItem[]) {
  return grantApprovalContext(caller, 'delete_agents', args, GRANT, targets(items));
}

async function snapshot(caller: string, project: string, config: import('../../../../shared/types').DurableAgentConfig, excludedBranches: string[] = []): Promise<TargetSnapshot> {
  const recordKey = deleteRecordKey(config);
  const refusal = checkDeleteAgentsTarget(caller, config.id);
  if (refusal) throw new ReviewRefusal(refusal);
  if (isDisposedAgent(config)) throw new ReviewRefusal('This agent is disposed.');
  if (config.creation?.state === 'creating') throw new ReviewRefusal('This agent is still being created.');
  const registered = (await projects.peekProjects()).filter((p) => p.path === project);
  if (registered.length !== 1) throw new ReviewRefusal('The project must remain registered exactly once.');
  const work = config.worktreePath ? await agentConfig.getWorktreeStatus(project, config.id, excludedBranches) : undefined;
  return {
    review: { project, agentId: config.id, name: config.name, worktreePath: config.worktreePath, branch: config.branch, work },
    grant: await resolvedAgentGrantTarget(caller, config, project),
    recordKey, fingerprint: await deleteReviewFingerprint(config, work, project),
    projectId: registered[0].id, excludedBranches,
  };
}

async function prepare(caller: string, values: unknown[]): Promise<PlanItem[]> {
  const registered = await projects.peekProjects();
  const seen = new Set<string>();
  const rows: PlanItem[] = [];
  for (const [index, value] of values.entries()) {
    const item = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
    const review: DeleteAgentsReviewItem = {
      index, requestedProject: typeof item.project === 'string' ? item.project : '', requestedAgent: typeof item.agent === 'string' ? item.agent : '',
      status: 'refused', worktree: item.worktree === 'keep' ? 'keep' : 'delete', helpers: item.helpers === 'keep' ? 'keep' : 'dispose',
      force: item.force === true, helperTargets: [],
    };
    const row: PlanItem = { review, helpers: [] };
    rows.push(row);
    try {
      if (!review.requestedProject || !review.requestedAgent) throw new ReviewRefusal('Each item needs a project and agent.');
      if (item.mode !== undefined && (item.mode !== 'delete' || item.worktree !== 'delete')) throw new ReviewRefusal('invalid_review: mode can only be delete, together with worktree delete.');
      if (item.worktree !== 'delete' && item.worktree !== 'keep') throw new ReviewRefusal('Choose worktree delete or keep.');
      if (item.helpers !== 'dispose' && item.helpers !== 'keep') throw new ReviewRefusal('Choose helpers dispose or keep.');
      if (item.force !== undefined && typeof item.force !== 'boolean') throw new ReviewRefusal('force must be a boolean.');
      const ref = review.requestedProject;
      const exact = registered.filter((p) => p.path === ref || p.id === ref);
      const matches = exact.length ? exact : registered.filter((p) => p.name.toLowerCase() === ref.toLowerCase() || p.displayName?.toLowerCase() === ref.toLowerCase());
      if (matches.length !== 1) throw new ReviewRefusal('The project must resolve to exactly one registered local project.');
      const project = matches[0];
      const agents = await agentConfig.peekDurableConfigs(project.path);
      const byId = agents.filter((a) => a.id === review.requestedAgent);
      const found = byId.length ? byId : agents.filter((a) => !isDisposedAgent(a) && a.name.toLowerCase() === review.requestedAgent.toLowerCase());
      if (found.length !== 1) throw new ReviewRefusal('The agent must resolve to exactly one agent in that project.');
      const target = await snapshot(caller, project.path, found[0]);
      review.target = target.review;
      const key = `${project.path}\0${found[0].id}`;
      if (seen.has(key)) throw new ReviewRefusal('This target is already in the batch.');
      seen.add(key);
      const check = checkToolGrant(caller, GRANT, {}, undefined, new Map([[GRANT, [target.grant]]]));
      if (check.ok === false && check.reason !== 'ask_first') throw new ReviewRefusal(check.message);
      for (const helper of await listHelpersEverywhere(project.path, found[0].id, { recursive: true })) {
        row.helpers.push(await snapshot(caller, helper.projectPath, helper.config));
      }
      review.helperTargets = row.helpers.map((helper) => helper.review);
      row.target = target;
      review.status = 'ready';
    } catch (error) {
      // telemetry-exempt: every validation refusal is included in the review and result.
      review.reason = reviewMessage(error);
    }
  }
  // Overlapping cascades cannot describe independent consequences accurately.
  const roots = new Set(rows.flatMap((row) => row.target ? [`${row.target.review.project}\0${row.target.review.agentId}`] : []));
  const affected = new Set<string>();
  for (const row of rows) {
    if (!row.target) continue;
    const keys = row.helpers.map((h) => `${h.review.project}\0${h.review.agentId}`);
    if (keys.some((key) => roots.has(key) || affected.has(key))) {
      row.review.status = 'refused';
      row.review.reason = 'This helper cascade overlaps another target. Use separate batches.';
      delete row.target;
    } else keys.forEach((key) => affected.add(key));
  }
  // Commits saved only on another branch in this batch would also be lost.
  const removed = rows.flatMap((row) => row.target ? [...(row.review.worktree === 'delete' ? [row.target] : []), ...(row.review.helpers === 'dispose' ? row.helpers : [])] : []);
  for (const row of rows) {
    if (!row.target) continue;
    try {
      for (const target of [row.target, ...row.helpers]) {
        const branches = removed.filter((other) => other.review.project === target.review.project).flatMap((other) => other.review.branch ? [other.review.branch] : []);
        const config = await agentConfig.getDurableConfig(target.review.project, target.review.agentId);
        if (!config) throw new ReviewRefusal('This agent was removed during review.');
        Object.assign(target, await snapshot(caller, target.review.project, config, branches));
      }
      row.review.target = row.target.review;
      row.review.helperTargets = row.helpers.map((h) => h.review);
      const deleting = [...(row.review.worktree === 'delete' ? [row.target] : []), ...(row.review.helpers === 'dispose' ? row.helpers : [])];
      for (const target of deleting) {
        if (target.review.worktreePath) assertNoQuickAgentsIn(target.review.worktreePath);
        const work = target.review.work;
        if (work?.checkError) throw new ReviewRefusal(`${target.review.name} could not be checked. ${work.checkError}`);
        if (!row.review.force && work && worktreeHasWork(work)) throw new ReviewRefusal(`${target.review.name} has ${work.unfinished ? `an unfinished ${work.unfinished}` : 'uncommitted or unpushed work'}.${(work.nested ?? []).map((entry) => ` ${nestedWorkText(entry)}.`).join('')} Keep its files or explicitly set force for this item.`);
      }
    } catch (error) {
      // telemetry-exempt: included as a refused review row.
      row.review.status = 'refused'; row.review.reason = reviewMessage(error); delete row.target;
    }
  }
  return rows;
}

/** Keep completed steps visible even if a later branch, record or chat operation fails. */
function progressMessage(message: string, done: ReadonlySet<DeleteReviewProgress>): string {
  if (!done.size) return message;
  const notes: string[] = [message];
  if (done.has('stopped')) notes.push('The agent already stopped.');
  if (done.has('helperStopped')) notes.push('One or more helpers already stopped.');
  if (done.has('scratch')) notes.push('Some temporary files or folders were already removed.');
  if (done.has('media')) notes.push('Chat media was already removed.');
  if (done.has('transcripts')) notes.push('Some chat history was already removed.');
  if (done.has('trash') && !message.includes('Trash')) notes.push('Some deliveries already moved to Trash. You can restore them there.');
  if (done.has('registration')) notes.push('A missing worktree’s Git registration was already removed.');
  if (done.has('checkout') || done.has('plain')) notes.push('One or more agent folders were already removed.');
  if (done.has('branch')) notes.push('A Git branch was already deleted.');
  if (done.has('released')) notes.push('One or more helpers were already kept as ordinary agents.');
  if (done.has('disposed')) notes.push('One or more helpers were already disposed.');
  if (done.has('removed')) notes.push('The agent was already removed from the list.');
  return notes.join(' ');
}

async function execute(caller: string, args: Record<string, unknown>, plan: Plan): Promise<McpToolResult> {
  const receipts: Record<string, unknown>[] = [];
  // The Dispatcher session that used the approval. A restart under the same id is not it.
  const session = agentRegistry.get(caller);
  const nonce = session?.nonce;
  for (const row of plan.items) {
    const base = { index: row.review.index, project: row.review.target?.project ?? row.review.requestedProject, agent: row.review.target?.agentId ?? row.review.requestedAgent };
    if (!row.target || row.review.status === 'refused') {
      receipts.push({ ...base, status: 'refused', reason: row.review.reason });
      continue;
    }
    let refusal: string | undefined;
    let effects = false;
    const progress = new Set<DeleteReviewProgress>();
    // Only folders the item will remove matter. A quick agent is never an approved target.
    const removing = [...(row.review.worktree === 'delete' ? [row.target] : []),
      ...(row.review.helpers === 'dispose' ? row.helpers : [])];
    /** The registry generation the last passing guard saw; unset after a failing one. */
    let checkedGeneration: number | undefined;
    /** A refusal at an effect stays for this item, even if the condition comes back. */
    let lapsed: string | undefined;
    // The authority that can be read without waiting, again at each effect. It only refuses, and never
    // rereads worktrees or helpers: this item's own earlier effects may already have changed those.
    const currentRefusal = (): string | undefined => {
      if (checkedGeneration === undefined) return refusal ?? 'This target has not passed its check.';
      if (!isDispatcherAgent(caller) || !session || agentRegistry.get(caller) !== session || session.nonce !== nonce) return 'The originating Dispatcher is no longer active.';
      if (callApprovalVersion(caller) !== plan.version || context(caller, args, plan.items) !== plan.context) return 'Permissions or policy changed after review. Request approval again.';
      const registry = projects.projectRegistryMutationState();
      if (registry.pending || registry.generation !== checkedGeneration) return 'The project registry changed after this target was checked.';
      for (const pinned of [row.target!, ...row.helpers]) {
        const protectedTarget = checkDeleteAgentsTarget(caller, pinned.review.agentId);
        if (protectedTarget) return protectedTarget;
      }
      try {
        for (const target of removing) {
          if (target.review.worktreePath) assertNoQuickAgentsIn(target.review.worktreePath);
        }
      } catch (error) {
        if (error instanceof QuickAgentInWorktreeError) throw error;
        // telemetry-exempt: no quick-agent identity or untrusted error text belongs in a delete receipt.
        return 'A quick agent may be running in a worktree. Check it before removing the worktree.';
      }
      const check = checkToolGrant(caller, GRANT, args, undefined, new Map([[GRANT, [row.target!.grant]]]));
      if (check.ok === false && check.reason !== 'ask_first') return check.message;
      return Date.now() >= plan.until ? 'This batch approval expired.' : undefined;
    };
    const checkCurrent = () => {
      let reason = lapsed;
      try {
        assertRemoteManagementAuthority();
        reason ??= currentRefusal();
      } catch (error) {
        // telemetry-exempt: retained in the individual receipt; unexpected details are not.
        if (error instanceof QuickAgentInWorktreeError) {
          lapsed = refusal = error.message;
          throw error;
        }
        if (error instanceof RemoteManagementAuthorityError) {
          refusal = error.message;
          throw error;
        }
        reason = 'Authorization could not be rechecked.';
      }
      if (reason === undefined) return;
      lapsed = refusal = reason;
      throw new ReviewRefusal(reason);
    };
    const checkRecord = (project: string, agent: import('../../../../shared/types').DurableAgentConfig, action: DeleteRecordAction) => {
      const candidates = action === 'remove' ? [row.target!]
        : action === (row.review.helpers === 'keep' ? 'release' : 'dispose') ? row.helpers : [];
      const match = candidates.find(item => item.review.project === project && item.review.agentId === agent.id);
      if (!match || match.recordKey !== deleteRecordKey(agent)) {
        lapsed = refusal = 'An agent or helper record changed after approval. Review the agents again.';
        throw new ReviewRefusal(refusal);
      }
    };
    const guard = async (project: string, id: string) => {
      try {
        if (Date.now() >= plan.until) throw new ReviewRefusal('This batch approval expired.');
        if (!isDispatcherAgent(caller)) throw new ReviewRefusal('The originating Dispatcher is no longer active.');
        if (callApprovalVersion(caller) !== plan.version || context(caller, args, plan.items) !== plan.context) throw new ReviewRefusal('Permissions or policy changed after review. Request approval again.');
        const registry = projects.projectRegistryMutationState();
        if (registry.pending) throw new ReviewRefusal('The project registry is changing.');
        if (!(await projects.peekProjects()).some((p) => p.path === project)) throw new ReviewRefusal('The registered project was removed.');
        const pinned = [row.target!, ...row.helpers].find((target) => target.review.project === project && target.review.agentId === id);
        if (!pinned) throw new ReviewRefusal('This target was not in the approved review.');
        if (id === row.target!.review.agentId && project === row.target!.review.project) {
          const currentHelpers = await listHelpersEverywhere(project, id, { recursive: true });
          if (currentHelpers.some((helper) => !row.helpers.some((original) => original.review.project === helper.projectPath && original.review.agentId === helper.config.id))) throw new ReviewRefusal('A helper was added after review.');
        }
        // Finish on the target fingerprint, with no subsequent wait for helper discovery.
        const config = await agentConfig.getDurableConfig(project, id);
        if (!config) throw new ReviewRefusal('This agent was removed after review.');
        const fresh = await snapshot(caller, project, config, pinned.excludedBranches);
        if (fresh.recordKey !== pinned.recordKey || fresh.projectId !== pinned.projectId || fresh.fingerprint !== pinned.fingerprint || JSON.stringify(fresh.grant) !== JSON.stringify(pinned.grant)) throw new ReviewRefusal(`${pinned.review.name} or its worktree changed after review.`);
        const check = checkToolGrant(caller, GRANT, args, undefined, new Map([[GRANT, [row.target!.grant]]]));
        if (check.ok === false && check.reason !== 'ask_first') throw new ReviewRefusal(check.message);
        const after = projects.projectRegistryMutationState();
        if (after.pending || after.generation !== registry.generation || Date.now() >= plan.until || callApprovalVersion(caller) !== plan.version || context(caller, args, plan.items) !== plan.context) throw new ReviewRefusal('Authorization changed while checking this target.');
        checkedGeneration = after.generation;
      } catch (error) {
        // telemetry-exempt: retained in the individual receipt, including any earlier effects.
        checkedGeneration = undefined;
        refusal = reviewMessage(error);
        if (error instanceof RemoteManagementAuthorityError || error instanceof QuickAgentInWorktreeError) throw error;
        throw new ReviewRefusal(refusal);
      }
    };
    try {
      const target = row.target.review;
      await guard(target.project, target.agentId);
      const helpers = await listHelpersEverywhere(target.project, target.agentId, { recursive: true });
      const keys = (list: { projectPath: string; config: { id: string } }[]) => list.map((h) => `${h.projectPath}\0${h.config.id}`).sort();
      const approvedKeys = row.helpers.map((h) => `${h.review.project}\0${h.review.agentId}`).sort();
      if (JSON.stringify(keys(helpers)) !== JSON.stringify(approvedKeys)) { refusal = 'The helper list changed after review.'; throw new ReviewRefusal(refusal); }
      for (const helper of row.helpers) await guard(helper.review.project, helper.review.agentId);
      const deleted = await withDeleteReview(guard, () => deleteAgent(target.project, target.agentId, {
        mode: row.review.worktree === 'keep' ? 'unregister' : 'force', helpers: row.review.helpers,
        checkWorktree: true, forceWorktree: row.review.force, forceHelpers: row.review.force,
      }), () => { effects = true; }, checkCurrent, { force: row.review.force, progress, checkRecord });
      effects ||= progress.size > 0 || !!deleted.helpers?.helperIds?.length || !!deleted.stoppedQuickAgents?.length;
      // The file operation may have appended recovery advice to the approval refusal.
      const detail = effects && refusal && deleted.message?.startsWith(`${refusal} `) ? deleted.message : refusal ?? deleted.message;
      const reason = deleted.ok ? detail : progressMessage(detail, progress);
      const result = !deleted.ok && progress.size ? { ...deleted, message: reason } : deleted;
      receipts.push({ ...base, status: deleted.ok ? 'done' : effects ? 'failed' : refusal || isDeleteRefusal(deleted) ? 'refused' : 'failed', reason, ...(effects && { effectsStarted: true }), result });
    } catch (error) {
      // telemetry-exempt: an individual failure never silently skips the remaining targets.
      effects ||= progress.size > 0;
      receipts.push({ ...base, status: !effects && refusal ? 'refused' : 'failed', reason: progressMessage(refusal ?? reviewMessage(error), progress), ...(effects && { effectsStarted: true }) });
    }
  }
  const status = receipts.every((row) => row.status === 'done') ? 'done'
    : receipts.some((row) => row.status === 'done') ? 'partial'
      : receipts.some((row) => row.status === 'failed') ? 'failed' : 'refused';
  return jsonResult({ status, items: receipts });
}

export function registerDeleteAgentsTool(): void {
  registerGlobalTool('delete_agents', {
    description: 'Delete several named local agents with one exact Needs you review on this computer. Each item needs project, agent, worktree (delete or keep), helpers (dispose or keep), and optional force. Invalid or changed targets are refused before side effects; later problems are failed with consequences. Quick agents stay running. Stop quick agents in any worktree being removed before you ask. Force covers Git-reported work in that item, including its helpers. A folder is always moved to the Trash whole, never erased, and kept if it cannot be moved. Ignored files and work inside untracked nested repositories are not checked, so they can go to the Trash even without force. A branch is deleted only if Clubhouse created it, it has not moved, and it is not checked out anywhere; otherwise the result reports why it was kept. Never yourself or the Dispatcher. Repeat identical arguments after human approval; expires after 24 hours.',
    inputSchema: { type: 'object', required: ['items'], properties: { items: { type: 'array', minItems: 1, maxItems: 50, items: {
      type: 'object', required: ['project', 'agent', 'worktree', 'helpers'], properties: {
        project: { type: 'string' }, agent: { type: 'string' }, worktree: { type: 'string', enum: ['delete', 'keep'] },
        helpers: { type: 'string', enum: ['dispose', 'keep'] }, force: { type: 'boolean' },
      },
    } } } },
  }, async (caller, args) => {
    if (!Array.isArray(args.items) || args.items.length < 1 || args.items.length > 50 || JSON.stringify(args).length > GRANT_REQUEST_DETAILS_MAX) return jsonResult({ status: 'refused', reason: 'Use between 1 and 50 items with reviewable arguments.' }, true);
    const key = callKey(caller, 'delete_agents', args);
    const approval = consumeCallApprovalScope(key);
    const saved = approval?.scope.snapshot as Plan | undefined;
    if (saved?.kind === 'delete_agents' && saved.context === approval?.scope.context) return duringDelete(() => execute(caller, args, saved));
    const waiting = listGrantRequests().find((request) => grantRequestKey(request.requestId) === key);
    if (waiting) return jsonResult({ status: 'needs_approval', requestId: waiting.requestId, items: waiting.deleteReview?.items, message: 'This exact batch is already waiting in Needs you on this computer.' });
    const version = callApprovalVersion(caller);
    let items: PlanItem[];
    try {
      items = await prepare(caller, args.items);
    } catch {
      // telemetry-exempt: a registry read failure must not expose a path to the caller.
      return jsonResult({ status: 'refused', reason: 'Clubhouse could not read the project list. Review the projects and try again.' });
    }
    const review: DeleteAgentsReview = { items: items.map((row) => row.review) };
    if (!items.some((row) => row.target)) return jsonResult({ status: 'refused', items: review.items });
    if (callApprovalVersion(caller) !== version) return jsonResult({ status: 'refused', reason: 'Permissions changed during review. Try again.', items: review.items });
    const projectPath = agentRegistry.get(caller)?.projectPath;
    if (!projectPath) return jsonResult({ status: 'refused', reason: 'The caller is no longer registered.', items: review.items });
    const plan: Plan = { kind: 'delete_agents', version, until: Date.now() + GRANT_REQUEST_TTL_MS, context: context(caller, args, items), items };
    const recorded = recordGrantRequest(key, {
      kind: 'call', agentId: caller, agentName: await agentNameOf(caller, projectPath), projectPath,
      toolName: 'delete_agents', actions: ['agent.dispose'], where: 'the exact agents in this deletion batch',
      deleteReview: review, argumentsText: JSON.stringify(args, null, 2),
    }, Date.now(), { context: plan.context, asks: [{ action: 'agent.dispose', where: 'the exact agents in this deletion batch' }], snapshot: plan });
    return recorded.ok ? jsonResult({ status: 'needs_approval', requestId: recorded.request.requestId, items: review.items,
      message: 'Waiting in Needs you on this computer. The person approves the ready targets together. Repeat this exact call after approval.' })
      : jsonResult({ status: 'refused', reason: 'Wait for an answer to your pending requests.', items: review.items });
  }, { group: 'dispatcher', grant: GRANT });
}
