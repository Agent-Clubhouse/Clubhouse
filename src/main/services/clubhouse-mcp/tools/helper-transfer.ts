/**
 * Helper transfer (#5888): reassign an existing helper from one managing
 * orchestrator (parent) to another without moving or recreating its worktree
 * or losing commits, uncommitted changes, or running sessions.
 *
 * Callable by the helper's current managing orchestrator or by the Dispatcher
 * controller (never by Dispatcher chat, Scribes, or unrelated agents). Every
 * precondition is checked and fails closed before any config or runtime state
 * is mutated:
 * - Helper validity: must be a live, non-disposed, non-Scribe, non-controller
 *   helper that is not mid-creation, mid-spawn, stopping, or pending disposal.
 * - Target manager validity: must be a distinct, live, non-disposed project
 *   orchestrator with orchestration enabled, no parent cycle, spare helper
 *   capacity (per-orchestrator `maxHelpers`), cross-project permission when
 *   the helper lives in another project, and sufficient access, execution
 *   policy, and Clubhouse grant ceilings (no privilege escalation).
 * - Non-Dispatcher callers must be the current parent, have orchestration on,
 *   have an active connection (or explicit `agent.configure` grant) to the
 *   receiving manager, and hold cross-project authority if the receiving
 *   manager is in another project.
 *
 * Open helper questions for the moved helper are re-routed immediately to the
 * new manager via `rerouteHelperQuestionsOnTransfer` so the old manager loses
 * answer authority and the new manager receives and can answer them.
 */

import * as path from 'path';
import { ACCESS_LEVELS as FIVE_LEVELS, accessLabel, type AccessLevel } from '../../../../shared/agent-access';
import { isDisposedAgent } from '../../../../shared/agent-helpers';
import { widerOrSame, type Grant } from '../../../../shared/agent-grants';
import { carriedGrants, type TemplateGrant } from '../../../../shared/agent-grant-changes';
import { AUTOMATIC_CONNECTION_SWITCHES } from '../../../../shared/connection-grants';
import {
  APPROVAL_POLICIES,
  SANDBOX_MODES,
  hasExecutionPolicy,
  helperExecutionPolicy,
  type ExecutionPolicy,
} from '../../../../shared/execution-policy';
import { IPC } from '../../../../shared/ipc-channels';
import {
  effectiveHelperRequestedAccess,
  fiveLevelOf,
  helperAccessRequest,
  lowerFiveLevel,
  rankHelperLaunch,
} from '../../../../shared/orchestration-policy';
import type { DurableAgentConfig, Project } from '../../../../shared/types';
import { accessAbove } from '../access-ceiling';
import { resolvedAgentGrantTarget } from '../arg-targets';
import { bindingManager } from '../binding-manager';
import {
  isDispatcherAgent,
  isDispatcherCoordinatorId,
  isTrackedDispatcher,
  isTrackedDispatcherChat,
} from '../dispatcher-gate';
import { capToHolder, holdsGrant } from '../grant-check';
import { isMcpCallerScribe, mcpCallerKind, setMcpParent } from '../mcp-call-gate';
import { isCrossProjectEnabled, isOrchestrationEnabled, notifyToolGateChange } from '../orchestration-gate';
import { registerGlobalTool } from '../tool-registry';
import type { McpToolResult } from '../types';
import { McpArgError, optionalString } from './validation';
import { deliverHelperUpdate } from './helper-delivery';
import { rerouteHelperQuestionsOnTransfer } from './helper-question-tools';
import { nameOfProject, withStartLock } from './helper-tools';
import * as agentConfig from '../../agent-config';
import { effectiveAgentGrants } from '../../agent-grants-service';
import { getAgentGrantChanges } from '../../agent-grants-store';
import { agentRegistry } from '../../agent-registry';
import * as agentSystem from '../../agent-system';
import { diffProjectAgents } from '../../app-event-sources';
import { getDispatcherHelpersPath, isDispatcherHelpersPath, isDispatcherPath } from '../../dispatcher/dispatcher-paths';
import { agentAccess } from '../../free-agent-settings';
import { isHelperSpawning } from '../../helper-activity';
import { hasPendingDisposeRequest } from '../../helper-dispose-requests';
import { findParent, listHelpersEverywhere } from '../../helper-index';
import { deliverToOwner } from '../../helper-ownership/owner-delivery';
import { HELPER_WIRE_SOURCE_ID } from '../../helper-wire-source';
import { appLog } from '../../log-service';
import {
  getOrchestrationPolicy,
  isCrossProjectAllowed,
  resolveHelperLaunchSettings,
  withAgentLock,
} from '../../orchestration-policy';
import {
  claimSourceBinding,
  rebuildPersistedBindings,
  releaseSourceBinding,
  startingTools,
  type PersistedBinding,
} from '../../persisted-bindings';
import * as projectStore from '../../project-store';
import { broadcastToAllWindows } from '../../../util/ipc-broadcast';

/** Maximum transfer note length kept for notifications and result payload. */
export const TRANSFER_NOTE_MAX_LENGTH = 1000;
const MAX_ANCESTOR_WALK = 16;

/** A refusal meant for the caller, as is. */
export class HelperTransferError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HelperTransferError';
  }
}

export interface TransferHelperParams {
  callerId: string;
  helper: string;
  to: string;
  /** Optional project name or path to disambiguate `to` when given by name. */
  project?: string;
  /** Optional short handoff note delivered to the receiving manager. */
  note?: string;
}

export interface TransferHelperResult {
  status: 'transferred';
  helper: {
    id: string;
    name: string;
    project: string;
    branch: string | null;
    worktreePath: string | null;
    running: boolean;
  };
  from: {
    id: string;
    name: string;
    project: string;
  };
  to: {
    id: string;
    name: string;
    project: string;
  };
  crossProject: boolean;
  questionsRerouted: number;
  note?: string;
  message: string;
}

interface LocatedAgent {
  projectPath: string;
  config: DurableAgentConfig;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function samePath(a: string, b: string): boolean {
  const norm = (p: string) => {
    const resolved = path.resolve(p);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return norm(a) === norm(b);
}

function higherFiveLevel(a: AccessLevel, b: AccessLevel | undefined): AccessLevel {
  if (!b) return a;
  return FIVE_LEVELS.indexOf(a) >= FIVE_LEVELS.indexOf(b) ? a : b;
}

const GRANT_RANK = { off: 0, ask: 1, allow: 2 } as const;

function textResult(text: string, isError = false): McpToolResult {
  return { content: [{ type: 'text', text }], ...(isError && { isError: true }) };
}

function jsonResult(value: unknown): McpToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

/** Collect every readable project path to search (caller's project, registered projects, and optionally controller store). */
async function searchableProjectPaths(callerProjectPath: string, projects: readonly Project[], includeControllerStore: boolean): Promise<string[]> {
  const seen: string[] = [];
  const add = (p: string) => {
    if (!p || seen.some((existing) => samePath(existing, p))) return;
    seen.push(p);
  };
  add(callerProjectPath);
  for (const proj of projects) add(proj.path);
  if (includeControllerStore) {
    try {
      add(getDispatcherHelpersPath());
    } catch {
      // telemetry-exempt: base dir unavailable in isolated tests
    }
  }
  return seen;
}

/** Read all durable agent rows from a project path; unreadable projects return empty. */
async function readProjectAgents(projectPath: string): Promise<DurableAgentConfig[]> {
  try {
    return await agentConfig.listDurable(projectPath);
  } catch {
    // telemetry-exempt: one unreadable project does not hide agents in other projects
    return [];
  }
}

/** Find an agent by id or name across the supplied project paths. */
async function locateAgent(
  ref: string,
  paths: readonly string[],
  options: { preferParentId?: string; preferredProjectPath?: string; label: string } = { label: 'agent' },
): Promise<LocatedAgent | null> {
  const wanted = ref.trim();
  const entries: LocatedAgent[] = [];
  for (const projectPath of paths) {
    for (const config of await readProjectAgents(projectPath)) {
      entries.push({ projectPath, config });
    }
  }
  const byId = entries.find((e) => e.config.id === wanted);
  if (byId) return byId;

  const lower = wanted.toLowerCase();
  const matchName = (pool: LocatedAgent[]) => {
    const exact = pool.filter((e) => e.config.name === wanted);
    const matches = exact.length > 0 ? exact : pool.filter((e) => e.config.name.toLowerCase() === lower);
    const live = matches.filter((e) => !isDisposedAgent(e.config));
    return live.length > 0 ? live : matches;
  };

  if (options.preferParentId) {
    const own = matchName(entries.filter((e) => e.config.parentAgentId === options.preferParentId));
    if (own.length === 1) return own[0];
    if (own.length > 1) {
      throw new HelperTransferError(`More than one of your helpers is named "${ref}". Use its id: ${own.map((e) => e.config.id).join(', ')}.`);
    }
  }
  if (options.preferredProjectPath) {
    const inPreferred = matchName(entries.filter((e) => samePath(e.projectPath, options.preferredProjectPath!)));
    if (inPreferred.length === 1) return inPreferred[0];
    if (inPreferred.length > 1) {
      throw new HelperTransferError(`More than one ${options.label} is named "${ref}". Use its id: ${inPreferred.map((e) => e.config.id).join(', ')}.`);
    }
  }
  const all = matchName(entries);
  if (all.length === 1) return all[0];
  if (all.length > 1) {
    throw new HelperTransferError(`More than one ${options.label} is named "${ref}". Use its id: ${all.map((e) => e.config.id).join(', ')}.`);
  }
  return null;
}

/** Resolve an optional project reference to its registered path. */
function resolveProjectRef(projects: readonly Project[], ref: string): string {
  const wanted = ref.trim();
  const byPath = projects.filter((p) => samePath(p.path, wanted));
  if (byPath.length === 1) return byPath[0].path;
  const lower = wanted.toLowerCase();
  const byName = projects.filter((p) => p.id === wanted || p.name.toLowerCase() === lower || p.displayName?.toLowerCase() === lower);
  if (byName.length === 1) return byName[0].path;
  if (byName.length > 1) {
    throw new HelperTransferError(`More than one project is named "${ref}". Use its path from list_projects.`);
  }
  throw new HelperTransferError(`"${ref}" is not a registered project in Clubhouse.`);
}

/** Walk `target`'s ancestor chain across projects to detect any parent cycle. */
async function wouldCreateCycle(helperId: string, target: LocatedAgent): Promise<boolean> {
  if (target.config.id === helperId) return true;
  const seen = new Set<string>([target.config.id]);
  let cursor: LocatedAgent = target;
  for (let depth = 0; depth < MAX_ANCESTOR_WALK; depth++) {
    if (!cursor.config.parentAgentId) return false;
    if (cursor.config.parentAgentId === helperId) return true;
    if (seen.has(cursor.config.parentAgentId)) return false;
    seen.add(cursor.config.parentAgentId);
    const parent = await findParent(cursor.projectPath, cursor.config).catch((): null => null);
    if (!parent) return false;
    cursor = parent;
  }
  return false;
}

/** Highest effective Access level of the helper (considering saved, requested, and live running state). */
function helperEffectiveAccess(helper: DurableAgentConfig, helperPath: string): AccessLevel {
  const saved = agentAccess(helper, helperPath);
  const requestedRaw = effectiveHelperRequestedAccess(helper);
  const requested = requestedRaw ? helperAccessRequest(requestedRaw)?.access : undefined;
  const liveLaunch = agentRegistry.get(helper.id)?.launchAccess;
  const live = liveLaunch ? fiveLevelOf(liveLaunch) : undefined;
  return higherFiveLevel(higherFiveLevel(saved, requested), live);
}

/**
 * Verify that the helper's access level and independent execution policy do
 * not exceed what the receiving manager is permitted to hold/spawn. Fails
 * closed rather than silently escalating or dropping restrictions.
 */
async function assertAccessAndExecutionCeiling(
  helper: DurableAgentConfig,
  helperPath: string,
  target: DurableAgentConfig,
  targetPath: string,
): Promise<void> {
  const targetReg = agentRegistry.get(target.id);
  const helperProvider = helper.orchestrator
    ?? agentRegistry.get(helper.id)?.orchestrator
    ?? target.orchestrator
    ?? targetReg?.orchestrator;
  const resolved = await resolveHelperLaunchSettings(targetPath, target.id, { ...(helperProvider && { helperProvider }) });
  const ranked = rankHelperLaunch(resolved, undefined, helperProvider);
  // Offline target managers resolve conservatively to Ask first, and never above their saved Access.
  const targetCeiling: AccessLevel = targetReg
    ? ranked.access
    : lowerFiveLevel(ranked.access, agentAccess(target, targetPath));
  const helperLevel = helperEffectiveAccess(helper, helperPath);
  if (accessAbove(helperLevel, targetCeiling)) {
    throw new HelperTransferError(
      `"${helper.name}" has ${accessLabel(helperLevel)} access, which exceeds what "${target.name}" is permitted to hold for helpers (${accessLabel(targetCeiling)}). ` +
      `Lower the helper's access or raise "${target.name}"'s access first.`,
    );
  }

  const targetCap = targetReg?.launchCap;
  const targetPolicy: ExecutionPolicy = {
    ...(targetCap?.sandbox ? { sandbox: targetCap.sandbox } : target.sandbox ? { sandbox: target.sandbox } : {}),
    ...(targetCap?.approvalPolicy ? { approvalPolicy: targetCap.approvalPolicy } : target.approvalPolicy ? { approvalPolicy: target.approvalPolicy } : {}),
  };
  const helperPolicy: ExecutionPolicy = {
    ...(helper.sandbox && { sandbox: helper.sandbox }),
    ...(helper.approvalPolicy && { approvalPolicy: helper.approvalPolicy }),
  };

  if (targetPolicy.sandbox) {
    if (!helperPolicy.sandbox || SANDBOX_MODES.indexOf(helperPolicy.sandbox) > SANDBOX_MODES.indexOf(targetPolicy.sandbox)) {
      throw new HelperTransferError(
        `"${helper.name}"'s sandbox policy exceeds "${target.name}"'s sandbox boundary and cannot be transferred without privilege escalation.`,
      );
    }
  }
  if (targetPolicy.approvalPolicy) {
    if (!helperPolicy.approvalPolicy || APPROVAL_POLICIES.indexOf(helperPolicy.approvalPolicy) > APPROVAL_POLICIES.indexOf(targetPolicy.approvalPolicy)) {
      throw new HelperTransferError(
        `"${helper.name}"'s approval policy exceeds "${target.name}"'s approval boundary and cannot be transferred without privilege escalation.`,
      );
    }
  }
  if (hasExecutionPolicy(helperPolicy) || hasExecutionPolicy(targetPolicy)) {
    try {
      helperExecutionPolicy(helperPolicy, targetPolicy, targetCeiling);
    } catch (err) {
      // telemetry-exempt: refusal returned to caller
      throw new HelperTransferError(errorText(err));
    }
  }
}

/**
 * Verify that none of the helper's saved Clubhouse grants exceed what the
 * receiving manager holds. Uses `capToHolder` when the target manager is
 * running, and `effectiveAgentGrants` with the same comparison when asleep.
 * Fails closed to prevent privilege escalation.
 */
async function assertGrantCeiling(
  helper: DurableAgentConfig,
  target: DurableAgentConfig,
  targetPath: string,
  sameProject: boolean,
): Promise<void> {
  const saved = getAgentGrantChanges(helper.id);
  const active: TemplateGrant[] = carriedGrants(saved)
    .filter((g): g is TemplateGrant & { mode: 'allow' | 'ask' } => g.mode === 'allow' || g.mode === 'ask');
  if (active.length === 0) return;

  const exceeding = new Set<string>();
  if (agentRegistry.get(target.id)) {
    const capped = capToHolder(target.id, active, { elsewhere: !sameProject });
    for (let i = 0; i < active.length; i++) {
      const wantedMode = active[i].mode as 'allow' | 'ask';
      const allowedMode = capped[i]?.mode ?? 'off';
      if (allowedMode === null || GRANT_RANK[allowedMode] < GRANT_RANK[wantedMode]) {
        exceeding.add(active[i].action);
      }
    }
  } else {
    const held: Grant[] = await effectiveAgentGrants(targetPath, target.id);
    for (const g of active) {
      const targetScope = !sameProject && g.target.kind === 'project' && g.target.project === 'own'
        ? { kind: 'project' as const, project: 'any' as const }
        : g.target;
      const best = held
        .filter((h) => h.action === g.action && widerOrSame(h.target, targetScope))
        .reduce<'off' | 'ask' | 'allow'>((m, h) => (GRANT_RANK[h.mode] > GRANT_RANK[m] ? h.mode : m), 'off');
      if (GRANT_RANK[best] < GRANT_RANK[g.mode as 'allow' | 'ask']) {
        exceeding.add(g.action);
      }
    }
  }
  if (exceeding.size > 0) {
    throw new HelperTransferError(
      `"${helper.name}" holds Clubhouse permission(s) (${[...exceeding].sort().join(', ')}) that exceed what "${target.name}" is permitted to hold.`,
    );
  }
}

/** Acquire per-agent locks for both managers in a deterministic global order to prevent deadlocks. */
function withBothManagerLocks<T>(
  a: { projectPath: string; agentId: string },
  b: { projectPath: string; agentId: string },
  fn: () => Promise<T>,
): Promise<T> {
  if (a.agentId === b.agentId) return withAgentLock(a.projectPath, a.agentId, fn);
  const [first, second] = a.agentId < b.agentId ? [a, b] : [b, a];
  return withAgentLock(first.projectPath, first.agentId, () => withAgentLock(second.projectPath, second.agentId, fn));
}

/** Tell open windows to reload affected projects so the sidebar reflects the new parent. */
async function refreshRenderers(projects: readonly Project[], paths: readonly string[]): Promise<void> {
  const sent = new Set<string>();
  for (const p of paths) {
    const project = projects.find((candidate) => samePath(candidate.path, p));
    if (project && !sent.has(project.id)) {
      sent.add(project.id);
      broadcastToAllWindows(IPC.WINDOW.REQUEST_DURABLE_RELOAD, project.id);
    }
  }
}

/** Rewire automatic parent<->helper MCP bindings immediately and reconcile persisted sources. */
async function rewireHelperBindings(
  oldParentId: string,
  helper: DurableAgentConfig,
  helperProjectName: string,
  target: DurableAgentConfig,
  targetProjectName: string,
): Promise<void> {
  // Remove old automatic wires immediately (leaves any user/canvas-owned wire intact).
  releaseSourceBinding(HELPER_WIRE_SOURCE_ID, oldParentId, helper.id);
  releaseSourceBinding(HELPER_WIRE_SOURCE_ID, helper.id, oldParentId);

  // Establish new automatic wires immediately with standard helper connection switches.
  const parentToHelper: PersistedBinding = {
    agentId: target.id,
    targetId: helper.id,
    targetKind: 'agent',
    label: helper.name,
    agentName: target.name,
    targetName: helper.name,
    ...(helperProjectName ? { projectName: helperProjectName } : {}),
    ...startingTools(AUTOMATIC_CONNECTION_SWITCHES.parentToHelper),
  };
  const helperToParent: PersistedBinding = {
    agentId: helper.id,
    targetId: target.id,
    targetKind: 'agent',
    label: target.name,
    agentName: helper.name,
    targetName: target.name,
    ...(targetProjectName ? { projectName: targetProjectName } : {}),
    ...startingTools(AUTOMATIC_CONNECTION_SWITCHES.helperToParent),
  };
  for (const binding of [parentToHelper, helperToParent]) {
    const outcome = claimSourceBinding(HELPER_WIRE_SOURCE_ID, binding);
    if (outcome === 'created' && binding.startingTools) {
      bindingManager.restoreDisabledTools(binding.agentId, binding.targetId, binding.disabledTools ?? [], {
        starting: true,
        enabledTools: binding.enabledTools ?? [],
      });
    }
  }

  // Refresh tool lists for old manager, new manager, and helper right away.
  notifyToolGateChange(oldParentId);
  notifyToolGateChange(target.id);
  notifyToolGateChange(helper.id);

  // Reconcile persisted binding sources so helper-wire-source signatures stay in sync.
  try {
    await rebuildPersistedBindings();
  } catch (err) {
    // telemetry-exempt: logged; live bindings were already updated above
    appLog('core:orchestration', 'warn', 'transfer_helper: persisted binding rebuild failed after rewire', {
      meta: { helperId: helper.id, oldParentId, newParentId: target.id, error: errorText(err) },
    });
  }
}

/** Notify old manager, new manager, and running helper cleanly without interrupting work. */
function sendTransferNotifications(opts: {
  callerId: string;
  helper: DurableAgentConfig;
  helperRunning: boolean;
  helperProjectName: string;
  oldParentId: string;
  oldParentName: string;
  target: DurableAgentConfig;
  sameProject: boolean;
  questionsRerouted: number;
  note?: string;
}): void {
  const {
    callerId,
    helper,
    helperRunning,
    helperProjectName,
    oldParentId,
    oldParentName,
    target,
    sameProject,
    questionsRerouted,
    note,
  } = opts;
  const branchPart = helper.branch ? ` on branch ${helper.branch}` : '';
  const projectPart = sameProject ? '' : ` in project ${helperProjectName}`;
  const notePart = note ? ` Note: ${note}` : '';
  const questionPart = questionsRerouted > 0
    ? ` ${questionsRerouted} open helper question${questionsRerouted === 1 ? ' was' : 's were'} re-routed to you.`
    : '';

  if (oldParentId !== callerId) {
    const oldText = `[Clubhouse] Helper "${helper.name}" (${helper.id}) was transferred to "${target.name}" (${target.id}). You are no longer its managing orchestrator.${notePart}`;
    void deliverToOwner(oldParentId, {
      kind: 'message',
      text: oldText,
      routed: [{ fromClubhouse: true, text: oldText }],
      helperId: helper.id,
      helperName: helper.name,
    });
  }

  if (target.id !== callerId) {
    const stateLabel = helperRunning ? 'running' : 'sleeping';
    const newText = `[Clubhouse] Helper "${helper.name}" (${helper.id}, ${stateLabel}${branchPart}${projectPart}) was transferred to you from "${oldParentName}". ` +
      `Its worktree and branch were kept intact; manage it with list_helpers, wake_helper, sleep_helper, hand_off and dispose_helper.${questionPart}${notePart}`;
    void deliverToOwner(target.id, {
      kind: 'message',
      text: newText,
      routed: [{ fromClubhouse: true, text: newText }],
      helperId: helper.id,
      helperName: helper.name,
    });
  }

  if (helperRunning) {
    const helperText = `[Clubhouse] Your managing orchestrator changed from "${oldParentName}" to "${target.name}" (${target.id}). ` +
      `Your worktree and current work are unchanged; message_parent now reports to ${target.name}.${notePart}`;
    void deliverHelperUpdate(helper.id, helperText, { fromClubhouse: true, text: helperText }).catch((err: unknown) => {
      // telemetry-exempt: logged; transfer already succeeded
      appLog('core:orchestration', 'warn', 'transfer_helper: could not notify running helper', {
        meta: { helperId: helper.id, error: errorText(err) },
      });
    });
  }
}

/**
 * Atomically transfer an existing helper to another managing orchestrator
 * without touching its worktree, branch, commits, or uncommitted files.
 */
export async function transferHelper(params: TransferHelperParams): Promise<TransferHelperResult> {
  const callerId = params.callerId.trim();
  const helperRef = params.helper.trim();
  const targetRef = params.to.trim();
  const projectRef = params.project?.trim() || undefined;
  const note = params.note?.trim().slice(0, TRANSFER_NOTE_MAX_LENGTH) || undefined;

  if (!helperRef) throw new McpArgError('Missing required argument: helper');
  if (!targetRef) throw new McpArgError('Missing required argument: to');

  // 1. Validate caller identity & role.
  if (isTrackedDispatcherChat(callerId)) {
    throw new HelperTransferError('Dispatcher chat cannot transfer helpers. Hand this to the Dispatcher controller.');
  }
  if (isMcpCallerScribe(callerId)) {
    throw new HelperTransferError('Scribe agents are observe-only and cannot transfer helpers.');
  }
  if (mcpCallerKind(callerId) === 'quick') {
    throw new HelperTransferError('Quick agents cannot transfer helpers.');
  }
  const callerReg = agentRegistry.get(callerId);
  if (!callerReg) {
    throw new HelperTransferError('Your agent is not running in Clubhouse.');
  }
  const callerIsDispatcher = isDispatcherAgent(callerId);
  if (!callerIsDispatcher && !isOrchestrationEnabled(callerId)) {
    throw new HelperTransferError('Orchestration is turned off for your agent.');
  }

  const projects = await projectStore.list();
  const helperSearchPaths = await searchableProjectPaths(callerReg.projectPath, projects, true);
  const targetSearchPaths = projectRef
    ? [resolveProjectRef(projects, projectRef)]
    : await searchableProjectPaths(callerReg.projectPath, projects, false);

  // 2. Locate helper and target manager before acquiring locks.
  const foundHelper = await locateAgent(helperRef, helperSearchPaths, {
    ...(callerIsDispatcher ? {} : { preferParentId: callerId }),
    label: 'helper',
  });
  if (!foundHelper) {
    throw new HelperTransferError(`Helper "${helperRef}" not found.`);
  }
  const { projectPath: helperPath } = foundHelper;
  const initialHelper = foundHelper.config;

  // Fail closed on helper eligibility before looking further.
  if (isDisposedAgent(initialHelper)) {
    throw new HelperTransferError(`"${initialHelper.name}" has been disposed and cannot be transferred.`);
  }
  if (!initialHelper.parentAgentId) {
    throw new HelperTransferError(`"${initialHelper.name}" is not a helper agent and cannot be transferred.`);
  }
  if (initialHelper.scribe === true) {
    throw new HelperTransferError(`"${initialHelper.name}" is a Scribe helper and cannot be transferred.`);
  }
  if (initialHelper.controllerHelper === true || isDispatcherHelpersPath(helperPath)) {
    throw new HelperTransferError(`"${initialHelper.name}" is a Dispatcher controller helper and cannot be transferred.`);
  }
  if (initialHelper.creation?.state === 'creating') {
    throw new HelperTransferError(`"${initialHelper.name}" is still being created and cannot be transferred yet.`);
  }
  if (initialHelper.creation?.state === 'failed') {
    throw new HelperTransferError(`"${initialHelper.name}" failed to create and cannot be transferred.`);
  }
  if (isHelperSpawning(initialHelper.id)) {
    throw new HelperTransferError(`"${initialHelper.name}" is currently starting or waking. Wait until it settles before transferring.`);
  }
  if (agentSystem.isAgentStopping(initialHelper.id)) {
    throw new HelperTransferError(`"${initialHelper.name}" is currently stopping. Wait until it has stopped before transferring.`);
  }
  if (hasPendingDisposeRequest(helperPath, initialHelper.id)) {
    throw new HelperTransferError(`"${initialHelper.name}" has a pending disposal approval and cannot be transferred.`);
  }

  // Locate receiving manager.
  if (isDispatcherCoordinatorId(targetRef) || isTrackedDispatcher(targetRef) || isTrackedDispatcherChat(targetRef)) {
    throw new HelperTransferError('Helpers can only be transferred to a project orchestrator, not the Dispatcher.');
  }
  const foundTarget = await locateAgent(targetRef, targetSearchPaths, {
    preferredProjectPath: projectRef ? targetSearchPaths[0] : callerReg.projectPath,
    label: 'target manager',
  });
  if (!foundTarget) {
    throw new HelperTransferError(`Target manager "${targetRef}" not found.`);
  }
  const { projectPath: targetPath } = foundTarget;
  if (isDispatcherPath(targetPath) || isDispatcherHelpersPath(targetPath)
    || isDispatcherCoordinatorId(foundTarget.config.id)
    || isTrackedDispatcher(foundTarget.config.id)
    || isTrackedDispatcherChat(foundTarget.config.id)) {
    throw new HelperTransferError('Helpers can only be transferred to a project orchestrator, not the Dispatcher.');
  }

  const oldParentId = initialHelper.parentAgentId;
  const oldParentProjectPath = initialHelper.parentProjectPath || helperPath;

  // 3. Serialize under start lock + sorted manager locks so caps, policies, and disposals cannot race.
  return withStartLock(() => withBothManagerLocks(
    { projectPath: oldParentProjectPath, agentId: oldParentId },
    { projectPath: targetPath, agentId: foundTarget.config.id },
    async (): Promise<TransferHelperResult> => {
      // Re-read fresh configs under the locks to prevent TOCTOU races.
      const helper = await agentConfig.getDurableConfig(helperPath, initialHelper.id, { forLaunch: true });
      if (!helper) throw new HelperTransferError(`Helper "${initialHelper.name}" no longer exists.`);
      if (isDisposedAgent(helper)) throw new HelperTransferError(`"${helper.name}" has been disposed and cannot be transferred.`);
      if (!helper.parentAgentId || helper.parentAgentId !== oldParentId) {
        throw new HelperTransferError(`"${helper.name}"'s managing orchestrator changed while preparing the transfer.`);
      }
      if (helper.scribe === true) throw new HelperTransferError(`"${helper.name}" is a Scribe helper and cannot be transferred.`);
      if (helper.controllerHelper === true || isDispatcherHelpersPath(helperPath)) {
        throw new HelperTransferError(`"${helper.name}" is a Dispatcher controller helper and cannot be transferred.`);
      }
      if (helper.creation?.state === 'creating') {
        throw new HelperTransferError(`"${helper.name}" is still being created and cannot be transferred yet.`);
      }
      if (helper.creation?.state === 'failed') {
        throw new HelperTransferError(`"${helper.name}" failed to create and cannot be transferred.`);
      }
      if (isHelperSpawning(helper.id)) {
        throw new HelperTransferError(`"${helper.name}" is currently starting or waking. Wait until it settles before transferring.`);
      }
      if (agentSystem.isAgentStopping(helper.id)) {
        throw new HelperTransferError(`"${helper.name}" is currently stopping. Wait until it has stopped before transferring.`);
      }
      if (hasPendingDisposeRequest(helperPath, helper.id)) {
        throw new HelperTransferError(`"${helper.name}" has a pending disposal approval and cannot be transferred.`);
      }

      const target = await agentConfig.getDurableConfig(targetPath, foundTarget.config.id, { forLaunch: true });
      if (!target) throw new HelperTransferError(`Target manager "${foundTarget.config.name}" no longer exists.`);
      if (isDisposedAgent(target)) throw new HelperTransferError(`"${target.name}" has been disposed and cannot manage helpers.`);
      if (target.scribe === true) throw new HelperTransferError(`"${target.name}" is a Scribe agent and cannot manage helpers.`);
      if (target.id === helper.id) throw new HelperTransferError('A helper cannot be transferred to itself.');
      if (target.id === oldParentId && await agentConfig.isSameProject(targetPath, oldParentProjectPath)) {
        throw new HelperTransferError(`"${helper.name}" is already managed by "${target.name}".`);
      }

      // Caller authorization (re-verified under lock).
      if (!callerIsDispatcher) {
        if (!isOrchestrationEnabled(callerId)) {
          throw new HelperTransferError('Orchestration is turned off for your agent.');
        }
        if (helper.parentAgentId !== callerId || !(await agentConfig.isSameProject(oldParentProjectPath, callerReg.projectPath))) {
          throw new HelperTransferError(`Only "${helper.name}"'s current managing orchestrator or the Dispatcher can transfer it.`);
        }
        const hasWireToTarget = bindingManager.getBindingsForAgent(callerId)
          .some((b) => b.targetKind === 'agent' && b.targetId === target.id);
        if (!hasWireToTarget) {
          const targetGrant = await resolvedAgentGrantTarget(callerId, target, targetPath);
          if (!holdsGrant(callerId, 'agent.configure', targetGrant)) {
            throw new HelperTransferError(
              `You must be connected to "${target.name}" (or hold agent.configure permission on it) to transfer a helper to it.`,
            );
          }
        }
        if (!(await agentConfig.isSameProject(callerReg.projectPath, targetPath))) {
          if (!(await isCrossProjectAllowed(callerReg.projectPath, callerId))) {
            throw new HelperTransferError(
              `Cross-project helpers are turned off for your agent, so you cannot transfer a helper to "${target.name}" in another project.`,
            );
          }
        }
      }

      // Target manager must have orchestration enabled and not create a cycle.
      const targetPolicy = await getOrchestrationPolicy(targetPath, target.id);
      if (!targetPolicy?.orchestrate) {
        throw new HelperTransferError(
          target.parentAgentId
            ? `"${target.name}" is a helper without orchestration enabled and cannot manage helpers.`
            : `Orchestration is turned off for "${target.name}", so it cannot manage helpers.`,
        );
      }
      if (agentRegistry.get(target.id) && !isOrchestrationEnabled(target.id)) {
        throw new HelperTransferError(`Orchestration is turned off for "${target.name}", so it cannot manage helpers.`);
      }
      if (await wouldCreateCycle(helper.id, { projectPath: targetPath, config: target })) {
        throw new HelperTransferError(`Cannot transfer "${helper.name}" to "${target.name}" because it would create a parent cycle.`);
      }

      // Cross-project rule for the receiving manager.
      const sameProject = await agentConfig.isSameProject(helperPath, targetPath);
      if (!sameProject) {
        if (!targetPolicy.crossProjectHelpers) {
          throw new HelperTransferError(`Cross-project helpers are turned off for "${target.name}", so it cannot manage a helper in another project.`);
        }
        if (agentRegistry.get(target.id) && !isCrossProjectEnabled(target.id)) {
          throw new HelperTransferError(`Cross-project helpers are turned off for "${target.name}", so it cannot manage a helper in another project.`);
        }
      }

      // Helper cap for the receiving manager (global helper count is unchanged by a transfer).
      const targetHelpers = await listHelpersEverywhere(targetPath, target.id);
      if (targetHelpers.length >= targetPolicy.maxHelpers) {
        throw new HelperTransferError(
          `"${target.name}" already has ${targetHelpers.length} of ${targetPolicy.maxHelpers} helpers. Dispose or hand off one before transferring another.`,
        );
      }

      // Privilege ceiling checks: access level, execution policy, and Clubhouse grants.
      await assertAccessAndExecutionCeiling(helper, helperPath, target, targetPath);
      await assertGrantCeiling(helper, target, targetPath, sameProject);

      const oldParent = await agentConfig.getDurableConfig(oldParentProjectPath, oldParentId).catch((): null => null);
      const oldParentName = oldParent?.name ?? oldParentId;

      // 4. Commit parent reassignment atomically (never touches worktree, branch, or files).
      const updated = await agentConfig.transferHelperParent(helperPath, helper.id, {
        expectedParentId: oldParentId,
        newParentId: target.id,
        newParentProjectPath: targetPath,
        guard: () => {
          if (hasPendingDisposeRequest(helperPath, helper.id)) {
            return `"${helper.name}" has a pending disposal approval and cannot be transferred.`;
          }
          if (isHelperSpawning(helper.id)) {
            return `"${helper.name}" is currently starting or waking and cannot be transferred.`;
          }
          if (agentSystem.isAgentStopping(helper.id)) {
            return `"${helper.name}" is currently stopping and cannot be transferred.`;
          }
          return null;
        },
      });

      // 5. Immediately update live MCP call gate, automatic wires, event cache, and open questions.
      setMcpParent(helper.id, target.id);

      const [helperProjectName, oldParentProjectName, targetProjectName] = await Promise.all([
        nameOfProject(projects, helperPath),
        nameOfProject(projects, oldParentProjectPath),
        nameOfProject(projects, targetPath),
      ]);

      await rewireHelperBindings(oldParentId, updated, helperProjectName, target, targetProjectName);

      const questionsRerouted = await rerouteHelperQuestionsOnTransfer(helper.id, oldParentId, {
        ownerId: target.id,
        ownerName: target.name,
      });

      // Sync app-event-sources immediately so helper.finished and Actions see the new parent right away.
      try {
        await diffProjectAgents(helperPath);
      } catch {
        // telemetry-exempt: watcher will catch up on the next diff
      }

      await refreshRenderers(projects, [helperPath, oldParentProjectPath, targetPath]);

      const helperRunning = agentSystem.isAgentRunning(helper.id);
      sendTransferNotifications({
        callerId,
        helper: updated,
        helperRunning,
        helperProjectName,
        oldParentId,
        oldParentName,
        target,
        sameProject,
        questionsRerouted,
        note,
      });

      appLog('core:orchestration', 'info', 'Helper transferred to another orchestrator', {
        meta: {
          callerId,
          helperId: helper.id,
          fromParentId: oldParentId,
          toParentId: target.id,
          crossProject: !sameProject,
          running: helperRunning,
          questionsRerouted,
        },
      });

      return {
        status: 'transferred',
        helper: {
          id: updated.id,
          name: updated.name,
          project: helperProjectName,
          branch: updated.branch ?? null,
          worktreePath: updated.worktreePath ?? null,
          running: helperRunning,
        },
        from: {
          id: oldParentId,
          name: oldParentName,
          project: oldParentProjectName,
        },
        to: {
          id: target.id,
          name: target.name,
          project: targetProjectName,
        },
        crossProject: !sameProject,
        questionsRerouted,
        ...(note && { note }),
        message:
          `Transferred helper "${updated.name}" (${updated.id}) from "${oldParentName}" to "${target.name}". ` +
          'Its worktree, branch and uncommitted work were left untouched.' +
          (questionsRerouted > 0 ? ` Re-routed ${questionsRerouted} open helper question(s) to "${target.name}".` : ''),
      };
    },
  ));
}

async function transferHelperTool(agentId: string, args: Record<string, unknown>): Promise<McpToolResult> {
  try {
    const helper = optionalString(args, 'helper')?.trim();
    if (!helper) throw new McpArgError('Missing required argument: helper');
    const to = optionalString(args, 'to')?.trim();
    if (!to) throw new McpArgError('Missing required argument: to');
    const project = optionalString(args, 'project')?.trim() || undefined;
    const note = optionalString(args, 'note')?.trim() || undefined;
    const result = await transferHelper({ callerId: agentId, helper, to, project, note });
    return jsonResult(result);
  } catch (err) {
    // telemetry-exempt: the error reaches the calling agent as the tool result
    if (!(err instanceof McpArgError || err instanceof HelperTransferError)) {
      appLog('core:mcp', 'warn', 'transfer_helper failed', { meta: { agentId, error: errorText(err) } });
    }
    return textResult(errorText(err), true);
  }
}

/** Register `transfer_helper` in the orchestration tool group (#5888). */
export function registerHelperTransferTools(): void {
  registerGlobalTool(
    'transfer_helper',
    {
      description:
        'Transfer an existing helper to another managing orchestrator without moving or recreating its worktree or losing commits, uncommitted changes or running sessions. ' +
        'Callable by the helper\'s current managing orchestrator (which must be connected to the receiving orchestrator) or by the Dispatcher. ' +
        'Enforces the receiving orchestrator\'s orchestration policy, helper limit, cross-project rule, access ceiling, execution policy and permission ceiling, ' +
        'rewires automatic parent-helper connections immediately, and re-routes any open helper questions to the new manager.',
      inputSchema: {
        type: 'object',
        properties: {
          helper: { type: 'string', description: 'The helper\'s agent id or name.' },
          to: { type: 'string', description: 'The receiving managing orchestrator\'s agent id or name.' },
          project: { type: 'string', description: 'Optional project name or path to disambiguate the receiving orchestrator when given by name.' },
          note: { type: 'string', description: `Optional handoff note for the receiving orchestrator. Up to ${TRANSFER_NOTE_MAX_LENGTH} characters.` },
        },
        required: ['helper', 'to'],
      },
    },
    transferHelperTool,
    {
      group: 'orchestration',
      grant: [
        { actions: ['connection.manage'], target: 'agent_arg', from: { args: ['helper'], names: 'registered' } },
        { actions: ['agent.message'], target: 'agent_arg', from: { args: ['to'], project: 'project', names: 'registered' } },
      ],
    },
  );
}
