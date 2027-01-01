import { helperExecutionPolicy, assertExecutionPolicy, hasExecutionPolicy } from '../../../../shared/execution-policy';
import { LogRedactor } from '../../../../shared/log-redaction';
import type { FederatedRequest } from '../../../../shared/dispatcher-federation-requests';
import { bindLocalCausalInputs, localCallInputs, savedLocalWorkInputs } from '../../dispatcher-federation-local-work';
import { captureFederationInputs, hasFederationInputScope, withFederationInputs } from '../../dispatcher-federation-context';
import { HELPER_TASK_PROFILES, type HelperTaskProfile } from '../../../../shared/telemetry/helper-usage-contract';
/**
 * Helper tools (#2227): an orchestrator starts, lists, sleeps and wakes its
 * own helper agents, and a helper replies to its parent.
 *
 * - start_helper, list_helpers, sleep_helper and wake_helper are in the
 *   `orchestration` tool group (#2228): listed and callable only while the
 *   caller's "Let this agent orchestrate" policy is on.
 * - message_parent is ungated: any agent with a parent may call it, and it
 *   refuses agents without one.
 *
 * start_helper returns at once in the `starting` state. The worktree is made
 * in the background (startDurableCreation, #2226), which can take up to a
 * minute on a big repo. When it is ready the helper is spawned with its task
 * as the first message, using the launch access resolved for the
 * orchestrator (#2228), and the orchestrator is told on its own input; a
 * failure is reported the same way, with the reason. The wires between the
 * two come from the helper's parentAgentId (helper-wire-source, #2225).
 *
 * Under the control levels "ask-before-start" and "ask-everything" nothing is
 * created: the start is held in helper-start-requests and returns
 * `needs_approval` with a request id (#2234). The user approves or declines
 * it from Needs you or the Helpers card; an approved start runs the same
 * path with every check but the control level, and the orchestrator is told
 * either way.
 *
 * Every tool is scoped to the caller's direct children: one orchestrator
 * never sees or touches another's helpers.
 *
 * Helpers in other projects (#2515): start_helper's `project` names another
 * registered local project, allowed only while the caller's cross-project
 * switch is on (#2512). The start then has two paths. The orchestrator's
 * home path is used for the limits, the policy, a held start request and the
 * launch access; the helper's path is used for its config, its creation
 * (with `parentProjectPath` pointing home) and its spawn. The other tools
 * find the caller's helpers in every project through the helper index
 * (#2511) and act on each one in the project its row is in. list_projects,
 * in the `crossProject` tool group, lists the projects a helper can go to.
 * The Dispatcher (#2536) gets list_projects through the `dispatcher` group
 * and none of the others; its chat gets it through `dispatcherChat` (#3913).
 */

import { ACCESS_LEVELS as FIVE_LEVELS, accessLabel } from '../../../../shared/agent-access';
import * as path from 'path';
import { callGrantIsApproved, getScopedToolList, grantApprovalContext, registerGlobalTool } from '../tool-registry';
import { isOrchestrationEnabled, onOrchestrationGateChange } from '../orchestration-gate';
import { waitReady as waitBridgeReady } from '../bridge-server';
import { ensureMcpBridge } from '../../mcp-bridge-starter';
import type { McpToolResult } from '../types';
import * as agentConfig from '../../agent-config';
import { gitCommonDirOrNone } from '../../agent-git';
import { agentScratchDir } from '../../agent-scratch';
import { agentRegistry, type LaunchAccess } from '../../agent-registry';
import { startDurableCreation } from '../../agent-creation';
import * as agentSystem from '../../agent-system';
import { getAgentRuntime } from '../../agent-runtime';
import { isAgentWaitingError, mayHaveLanded, waitsForAnswer } from '../../agent-runtime/terminal-input-guard';
import { findGitCommonDir, getDefaultBranch, getGitInfo } from '../../git-service';
import { withoutClubhouseOwnedChanges } from '../../clubhouse-owned-files';
import { listAllHelpers, listHelpersEverywhere, type HelperEntry } from '../../helper-index';
import { clearHelperSpawning, isHelperSpawning, markHelperSpawning, resetHelperSpawning } from '../../helper-activity';
import * as projectStore from '../../project-store';
import {
  checkHelperLimitFor,
  getOrchestrationPolicy,
  isCrossProjectAllowed,
  resolveHelperLaunchSettings,
} from '../../orchestration-policy';
import { createUnderCurrentPolicy, dispatcherHelperCreate, startApprovalBinding, type StartApprovalBinding } from './helper-start-gate';
import { getAllProviders, getProvider } from '../../../orchestrators';
import type { OrchestratorId } from '../../../orchestrators';
import { broadcastToAllWindows } from '../../../util/ipc-broadcast';
import { appLog } from '../../log-service';
import { IPC } from '../../../../shared/ipc-channels';
import { AGENT_COLORS } from '../../../../shared/name-generator';
import { isDisposedAgent, isEffortValue, pickHelper } from '../../../../shared/agent-helpers';
import { HELPER_DIFFICULTIES, isHelperDifficulty, type HelperAutoView, type HelperDifficulty, type HelperContextStatus, type HelperRouting, type HelperStartWarning } from '../../../../shared/helper-routing';
import {
  ACCESS_LEVELS,
  CROSS_PROJECT_OFF_MESSAGE,
  effectiveHelperRequestedAccess,
  fiveLevelOf,
  helperAccessRequest,
  helperRequestedAccessFor,
  providerAccessLevel,
  rankHelperLaunch,
  type HelperRequestedAccess,
  type HelperLaunch,
  type OrchestrationControl,
} from '../../../../shared/orchestration-policy';
import type {
  DurableAgentConfig,
  HelperStartArgs,
  HelperStartDecisionResult,
  HelperStartRequest,
  Project,
  StartDurableCreationParams,
} from '../../../../shared/types';
import {
  dropStartRequestsFor,
  onStartRequestsChanged,
  orchestratorsWithRequests,
  peekStartRequest,
  recordStartRequest,
  takeStartRequest,
} from '../../helper-start-requests';
import { McpArgError, optionalString } from './validation';
import { accessCeilingRefusal } from '../access-ceiling';
import { _resetHelperDeliveryForTesting, deliverHelperUpdate, deliverNow } from './helper-delivery';
import { deliverToOwner, keepForOwner, resolveFrom } from '../../helper-ownership/owner-delivery';
import { noteRerouteOnWake } from '../../helper-ownership/reroute-wake-notes';
import { checkHelperEffort, checkHelperModel } from '../../model-check';
import { AUTO_CLI, autoOffRefusal, decideAutoPlan, evaluateAutoHelperWake, planHelperStart, readHelperAuto, startDecisionRecord, type AutoHelperWakeBeforeCommit, type AutoLoad, type StartPlan } from '../../helper-routing';
import { commitAutoDecision, reservedLoad, settleAutoDecision } from '../../helper-auto-state';
import { captureHelperEval } from '../../helper-evals-store';
import { recordHelperDecision, recordHelperReuse, recordHelperSpawnResult } from '../../../telemetry/helper-usage';
import type { HelperSpawnResult } from '../../../../shared/telemetry/helper-usage-contract';
import { classifyStartFailure, noteProviderFailure, providerStartWarning } from '../../provider-quota';
import { contextWindowCheck } from '../../context-window';
import { helperAutoRefused, helperRouted } from '../../../telemetry/feature-events';
import { managedAgents } from '../../managed-agents';
import { helperTemplateModel, managedHelperSetup } from '../../managed-agents/helpers';
import { capToHolder, checkToolGrant } from '../grant-check';
import { mcpCallAccess } from '../mcp-call-gate';
import { getAgentGrantRevision } from '../../agent-grants-store';
import type { TemplateGrant } from '../../../../shared/agent-grant-changes';
import { forwardProjectRead, canContinueProjectRead, currentRemoteCaller } from '../../annex-agent-calls';
import { cachedComputers } from './remote-snapshots';
import { isDispatcherAgent, isDispatcherChatAgent } from '../dispatcher-gate';
import { getDispatcherHelpersPath, isDispatcherCoordinatorPath, isDispatcherHelpersPath } from '../../dispatcher/dispatcher-paths';
import { readOnlyPolicyWhereEnforced } from '../../dispatcher/read-only-helper-policy';
import { applyTemplateGrants } from '../../agent-grants-service';
import { errorText } from '../../../../shared/error-text';
import { guardedAnswer } from '../guarded-answer';
import { jsonResult, textResult } from '../tool-result';
import type { ScribeRun, ScribeStart } from '../../../../shared/scribe';
import { enumField, objectSchema, stringField, stringListField } from '../input-schema';
import { samePath } from '../../../util/same-path';
import { serialQueue } from '../../../util/serial-queue';

// ── Results ──────────────────────────────────────────────────────────────

/** A trimmed, non-empty string argument, or an McpArgError. */
function requireText(args: Record<string, unknown>, key: string): string {
  const value = optionalString(args, key)?.trim();
  if (!value) throw new McpArgError(`Missing required argument: ${key}`);
  return value;
}

function optionalText(args: Record<string, unknown>, key: string): string | undefined {
  return optionalString(args, key)?.trim() || undefined;
}

/** Run a handler, turning argument errors and refusals into tool errors. */
function guarded(tool: string, agentId: string, fn: () => Promise<McpToolResult>): Promise<McpToolResult> {
  return guardedAnswer(tool, agentId, fn, { refusals: [McpArgError, HelperToolError] });
}

/** A refusal meant for the caller, as is. */
class HelperToolError extends Error {}

// ── Caller and helper resolution ─────────────────────────────────────────

interface Caller {
  projectPath: string;
  config: DurableAgentConfig;
}

/** The calling agent's project and durable config. */
async function resolveCaller(agentId: string, forLaunch = false): Promise<Caller> {
  const registration = agentRegistry.get(agentId);
  if (!registration) throw new HelperToolError('Your agent is not running in Clubhouse.');
  const config = await agentConfig.getDurableConfig(registration.projectPath, agentId, forLaunch ? { forLaunch: true } : undefined);
  if (!config) throw new HelperToolError('Only durable agents can use helper tools.');
  return { projectPath: registration.projectPath, config };
}

/** One of the caller's live direct helpers in any project, by id or (case-insensitive) name. */
async function resolveOwnHelper(caller: Caller, ref: string): Promise<HelperEntry> {
  const helper = pickHelper(await listHelpersEverywhere(caller.projectPath, caller.config.id), ref);
  if (helper === 'several') throw new HelperToolError(`More than one of your helpers is named "${ref}". Use its id.`);
  if (helper) return helper;
  throw new HelperToolError(`"${ref}" is not one of your helpers. Call list_helpers to see them.`);
}

// ── Projects (#2515) ─────────────────────────────────────────────────────

export function projectName(project: Project): string {
  return project.displayName || project.name;
}

/** The registered local project at `projectPath`, if any. */
async function registeredProjectAt(projects: readonly Project[], projectPath: string): Promise<Project | undefined> {
  const exact = projects.find((p) => samePath(p.path, projectPath));
  if (exact) return exact;
  for (const p of projects) {
    if (await agentConfig.isSameProject(p.path, projectPath)) return p;
  }
  return undefined;
}

/** A project's name for messages and results: its registered name, else its folder name. */
export async function nameOfProject(projects: readonly Project[], projectPath: string): Promise<string> {
  const project = await registeredProjectAt(projects, projectPath);
  return project ? projectName(project) : path.basename(projectPath);
}

/** The project (or isolated controller-helper store) a helper is created in. */
interface TargetProject {
  path: string;
  /** Device-local eval metadata; never a filesystem path. */
  projectId?: string | null;
  name: string;
  /** Not the orchestrator's own project. */
  cross: boolean;
  /** True when the caller is the Dispatcher controller: record goes to `<baseDir>/dispatcher-helpers/` (#4749). */
  controllerHelper?: true;
  /** Registered git repository path for a project-targeted controller helper (#4749). */
  targetProjectPath?: string;
}

/** The registered project at a path, else with a (case-insensitive) name. Throws when several share the name. */
function namedProject(projects: readonly Project[], ref: string): Project | undefined {
  const lower = ref.toLowerCase();
  const byPath = projects.filter((p) => samePath(p.path, ref));
  const matches = byPath.length > 0 ? byPath
    : projects.filter((p) => p.name.toLowerCase() === lower || p.displayName?.toLowerCase() === lower);
  if (matches.length > 1) throw new HelperToolError(`More than one project is named "${ref}". Use its path from list_projects.`);
  return matches[0];
}

const notAProject = (ref: string) => `"${ref}" is not a project in Clubhouse. Call list_projects to see them.`;

/** The repository of a project a helper could start in, or null when it is outside Git. A failed check refuses (#6810). */
async function targetRepository(dir: string, name: string): Promise<string | null> {
  try {
    return await gitCommonDirOrNone(dir);
  } catch (err) {
    // telemetry-exempt: the probe logged it; the refusal reaches the calling agent as the tool result
    throw new HelperToolError(`Couldn't check ${name} with Git, so no helper was started. ${errorText(err)}`);
  }
}

/**
 * The project start_helper's `project` names (a registered local project, by
 * name or path), checked for a helper of `orchestratorId` (an agent in
 * `homePath`). No `project`, or one that is the home project, is the home
 * project. Another project needs the cross-project switch, a git repository
 * and a repository other than the home project's. Throws HelperToolError.
 *
 * For the Dispatcher controller, records always live in `<baseDir>/dispatcher-helpers/`:
 * omitting `project` gives an isolated non-git scratch dir, while naming `project`
 * creates a worktree against that git repository under `<baseDir>/dispatcher-helpers/<helperId>/worktree`.
 */
async function resolveTargetProject(homePath: string, orchestratorId: string, ref: string | undefined): Promise<TargetProject> {
  const projects = await projectStore.list();
  if (isDispatcherCoordinatorPath(homePath)) {
    const storePath = getDispatcherHelpersPath();
    if (!ref) return { path: storePath, projectId: null, name: 'Dispatcher', cross: false, controllerHelper: true };
    const target = namedProject(projects, ref);
    if (!target) throw new HelperToolError(notAProject(ref));
    const name = projectName(target);
    if (!(await isCrossProjectAllowed(homePath, orchestratorId))) throw new HelperToolError(CROSS_PROJECT_OFF_MESSAGE);
    const targetGit = await targetRepository(target.path, name);
    if (!targetGit) throw new HelperToolError(`${name} is not a git repository, so a helper can't get a worktree there.`);
    return { path: storePath, projectId: target.id, name, cross: true, controllerHelper: true, targetProjectPath: target.path };
  }
  const home: TargetProject = { path: homePath, projectId: projects.find((p) => samePath(p.path, homePath))?.id ?? null, name: await nameOfProject(projects, homePath), cross: false };
  if (!ref) return home;

  const target = namedProject(projects, ref);
  if (!target) {
    if (samePath(ref, homePath)) return home;
    throw new HelperToolError(notAProject(ref));
  }
  if (await agentConfig.isSameProject(target.path, homePath)) return home;

  const name = projectName(target);
  if (!(await isCrossProjectAllowed(homePath, orchestratorId))) throw new HelperToolError(CROSS_PROJECT_OFF_MESSAGE);
  const [targetGit, homeGit] = await Promise.all([targetRepository(target.path, name), targetRepository(homePath, 'your project')]);
  if (!targetGit) throw new HelperToolError(`${name} is not a git repository, so a helper can't get a worktree there.`);
  if (homeGit && samePath(targetGit, homeGit)) {
    throw new HelperToolError(
      `${name} is in the same git repository as your project. Start the helper without project to give it a worktree of this repository.`);
  }
  return { path: target.path, projectId: target.id, name, cross: true };
}

// ── Messages to agents ───────────────────────────────────────────────────

/**
 * Tell an orchestrator what happened to a helper. Never throws, and doesn't
 * wait: a busy orchestrator's notices are batched (#2414), and no start, wake
 * or user decision should be held for that.
 */
function notifyOrchestrator(orchestratorId: string, text: string): void {
  const deliver = () => deliverHelperUpdate(orchestratorId, `[Clubhouse] ${text}`, { fromClubhouse: true, text });
  const keep = (unconfirmed = false) => keepForOwner(orchestratorId, { kind: 'message', text: `[Clubhouse] ${text}`, routed: [{ fromClubhouse: true, text }] }, unconfirmed);
  const delivery = hasFederationInputScope()
    ? withFederationInputs(captureFederationInputs().map((r) => ({ ...r, targetId: orchestratorId })), deliver)
    : deliver();
  delivery.then((delivery) => {
    // Asleep or stopping: the notice waits for its next wake rather than being lost.
    if (delivery !== 'delivered') keep();
  }).catch((err: unknown) => {
    // Waiting for an answer in its terminal, so nothing was typed: the notice goes with its next turn.
    if (isAgentWaitingError(err)) return keep();
    // It may have landed: sent again, marked as a possible repeat (owner-delivery).
    if (mayHaveLanded(err)) return keep(true);
    // telemetry-exempt: logged; an undelivered update must not fail the start
    appLog('core:mcp', 'warn', 'Helper update not delivered', {
      meta: { orchestratorId, error: errorText(err) },
    });
  });
}

// ── Start state ──────────────────────────────────────────────────────────

/**
 * Helpers a start or wake is spawning (from start_helper's record write, or
 * wake's check, until the spawn settles) are recorded in helper-activity,
 * which also keeps their parent awake (#4356). Below: the reason for a spawn
 * that failed (the creation records its own failures). Both live only for
 * this run; list_helpers reads them, and a spawning helper is never spawned
 * twice.
 */
const spawnFailures = new Map<string, string>();
/** Highest activity timestamp (epoch ms) observed per helper in this run, so lastActivity never moves backwards. */
const highWaterActivity = new Map<string, number>();
/** Background starts still running, for tests. */
const inflight = new Set<Promise<void>>();

/**
 * Start requests run one at a time across the app, from the limit check to
 * the helper's record being written, so two starts can't both pass the
 * per-orchestrator limit or the global cap.
 */
let startQueue = serialQueue();

export function withStartLock<T>(fn: () => Promise<T>): Promise<T> {
  return startQueue(fn);
}

/** Whether this orchestrator may use Auto for a helper in that project. A project's `off` applies at either end. */
async function autoStateFor(homePath: string, helperPath: string, orchestrator: DurableAgentConfig): Promise<HelperAutoView> {
  if (isDispatcherCoordinatorPath(homePath)) {
    return readHelperAuto({
      dispatcherController: true,
      ...(helperPath && !isDispatcherHelpersPath(helperPath) && !isDispatcherCoordinatorPath(helperPath) && { projectPath: helperPath }),
    });
  }
  const policy = await getOrchestrationPolicy(homePath, orchestrator.id);
  const auto = await readHelperAuto({ projectPath: helperPath, ...(policy && { agent: { config: orchestrator, policy } }) });
  if (!auto.effective || samePath(helperPath, homePath)) return auto;
  const home = await readHelperAuto({ projectPath: homePath });
  return home.source === 'project' ? { ...auto, ...home, scopes: auto.scopes } : auto;
}

/**
 * Helpers per provider across every orchestrator, for Auto: creating, starting or
 * with a live process, plus reservations. Sleeping, failed and disposed helpers
 * use nothing, and agents that aren't helpers aren't counted.
 */
export async function currentHelperLoad(homePath: string, options?: { excludeHelperId?: string }): Promise<Record<string, AutoLoad>> {
  const helpers = await listAllHelpers(homePath);
  const excludeHelperId = options?.excludeHelperId;
  // From here to the return nothing is awaited: statuses and reservations are read
  // in one pass, so a start settling elsewhere lands wholly before or after it.
  const load: Record<string, AutoLoad> = {};
  const live = new Set<string>();
  const notRunning = new Set<string>();
  for (const { config } of helpers) {
    if (excludeHelperId && config.id === excludeHelperId) {
      notRunning.add(config.id);
      continue;
    }
    const { status } = helperStatus(config);
    if (status === 'sleeping' || status === 'failed' || status === 'stopping' || !config.orchestrator) {
      notRunning.add(config.id);
      continue;
    }
    live.add(config.id);
    (load[config.orchestrator] ??= { live: 0, reserved: 0 }).live++;
  }
  // Action quick agents share Auto's load and reservations with helper starts.
  for (const [id, registration] of agentRegistry.getAllRegistrations()) {
    if (!id.startsWith('quick_')) continue;
    if (!agentSystem.isAgentRunning(id) || agentSystem.isAgentStopping(id)) { notRunning.add(id); continue; }
    live.add(id);
    (load[registration.orchestrator] ??= { live: 0, reserved: 0 }).live++;
  }
  // A reservation is left out only for an agent counted above: see helper-auto-state.
  for (const [provider, count] of Object.entries(reservedLoad({ live, notRunning }))) (load[provider] ??= { live: 0, reserved: 0 }).reserved += count;
  return load;
}

/** At most one needs-approval notification per orchestrator per minute. */
const APPROVAL_NOTICE_INTERVAL_MS = 60_000;
const lastApprovalNotice = new Map<string, number>();

/** Resolve a helper's launch settings now, for the CLI it will run. */
async function resolveLaunchFor(
  projectPath: string,
  orchestratorId: string,
  provider: string | undefined,
  requested: string | undefined,
): Promise<HelperLaunch> {
  const resolved = await resolveHelperLaunchSettings(projectPath, orchestratorId, provider ? { helperProvider: provider } : {});
  return rankHelperLaunch(resolved, requested, provider);
}

/**
 * Why a ready helper must not be spawned now, or null. Checked right before
 * the spawn, with nothing awaited after it: the helper is still this
 * orchestrator's and not disposed, and the orchestrator still runs in this
 * project with orchestration on.
 */
function spawnBlocker(projectPath: string, orchestratorId: string, helper: Readonly<DurableAgentConfig> | null): string | null {
  if (!helper) return 'it no longer exists';
  if (helper.parentAgentId !== orchestratorId) return 'it is no longer your helper';
  if (isDisposedAgent(helper)) return 'it was disposed';
  const registration = agentRegistry.get(orchestratorId);
  if (!registration || !samePath(registration.projectPath, projectPath)) return 'its orchestrator stopped';
  if (!isOrchestrationEnabled(orchestratorId) && !isDispatcherAgent(orchestratorId)) return 'orchestration was turned off for its orchestrator';
  return null;
}

function helperMission(orchestratorName: string, task: string): string {
  return `[FROM:${orchestratorName}] ${task}\n\n---\n` +
    `You are a helper agent started by ${orchestratorName}. Use the message_parent tool ` +
    `to send ${orchestratorName} your progress, questions and results.`;
}

function pickColor(helperCount: number): string {
  return AGENT_COLORS[helperCount % AGENT_COLORS.length].id;
}

/**
 * Put an undelivered task back on a helper, scoped to the same owner and only
 * when no replacement pendingTask has been written (#5260). Never throws.
 */
async function restoreTask(projectPath: string, helperId: string, parentAgentId: string, task: string): Promise<void> {
  try {
    await agentConfig.setHelperStartFields(projectPath, helperId, {
      pendingTask: task,
      guard: { parentAgentId, expectedPendingTask: null },
    });
  } catch (err) {
    // telemetry-exempt: logged; the orchestrator is told the helper didn't start
    appLog('core:mcp', 'warn', 'Could not save a helper\'s undelivered task', { meta: { helperId, error: errorText(err) } });
  }
}

/** Snapshot of all helper fields that decide launch ownership, CLI, model/effort, access, and execution policy (#5260). */
function helperLaunchFingerprint(config: Readonly<DurableAgentConfig>): string {
  return JSON.stringify([
    config.parentAgentId ?? null,
    config.orchestrator ?? null,
    config.model ?? null,
    config.effort ?? null,
    config.access ?? null,
    config.freeAgentMode ?? null,
    config.requestedAccess ?? null,
    config.sandbox ?? null,
    config.approvalPolicy ?? null,
  ]);
}

interface SettledLaunch { config: DurableAgentConfig; provider: OrchestratorId | undefined; launch: HelperLaunch; fingerprint: string }

/**
 * The helper's row and the access it launches with, read again after the access
 * is resolved so no edit or reparenting in between is missed (#5260). `refusal`
 * says why a row must not be spawned; `changed` answers for one that keeps changing.
 */
async function settleLaunch(
  owner: { projectPath: string; config: DurableAgentConfig },
  helper: { path: string; id: string; requestedAccess?: string },
  refusal: (row: DurableAgentConfig | null) => string | null,
  changed: string,
): Promise<SettledLaunch | { refused: string }> {
  for (let pass = 0; pass < 2; pass++) {
    const current = await agentConfig.getDurableConfig(helper.path, helper.id, { forLaunch: true });
    const before = refusal(current);
    if (before) return { refused: before };
    const provider = current.orchestrator ?? owner.config.orchestrator;
    const launch = await resolveLaunchFor(owner.projectPath, owner.config.id, provider, effectiveHelperRequestedAccess(current) ?? helper.requestedAccess);
    const config = await agentConfig.getDurableConfig(helper.path, helper.id, { forLaunch: true });
    const after = refusal(config);
    if (after) return { refused: after };
    const fingerprint = helperLaunchFingerprint(config);
    if (fingerprint === helperLaunchFingerprint(current)) return { config, provider, launch, fingerprint };
  }
  return { refused: changed };
}

/**
 * The access a spawn got. Only that attempt's own onLaunchAccess counts as actual;
 * agentRegistry may belong to a newer run (#5260).
 */
function launchedAccess(provider: string | undefined, actual: LaunchAccess | undefined, estimated: HelperLaunch['level']) {
  return actual
    ? { access: providerAccessLevel(provider, actual), accessLevel: fiveLevelOf(actual), accessProvenance: 'launched' }
    : { access: 'unknown', accessProvenance: 'unverified', estimatedAccess: estimated };
}

/**
 * The background half of start_helper: wait for the worktree, then spawn
 * the helper with its task and tell the orchestrator. The task is saved on
 * the helper until a spawn delivers it, so a helper left asleep (a restart,
 * a failed spawn, a check below) gets it on its next wake. Everything that
 * decides the spawn is read again here, after the wait: the helper's
 * config (its CLI or Access may have changed meanwhile), the orchestrator's
 * gate and liveness, and the access, ranked for the helper's CLI. The helper
 * is in `spawning` from the record write until this settles. Never throws.
 *
 * `homePath` is the orchestrator's project (its liveness and the launch
 * access); `helperPath` is the project the helper's row is in.
 */
async function finishHelperStart(
  homePath: string,
  helperPath: string,
  orchestrator: DurableAgentConfig,
  helperId: string,
  helperName: string,
  task: string,
  requestedAccess: string | undefined,
  requestedEffort: string | undefined,
  done: Promise<'ready' | 'failed' | 'cancelled'>,
  decisionId?: string,
  scribe = false,
): Promise<void> {
  // A Scribe that didn't start is removed below: left there, its schedule would start it after all.
  const next = scribe ? 'It was removed. Start another with start_scribe.' : 'Its task is saved: wake_helper delivers it.';
  let taskTaken = false;
  // What became of an Auto decision. Anything that ends this without a spawn is a failure to start.
  let result: HelperSpawnResult = 'spawn_failed';
  let cooldownKind: ReturnType<typeof classifyStartFailure> | undefined;
  const leaveAsleep = (reason: string): void => {
    appLog('core:mcp', 'info', 'start_helper: helper left asleep', {
      meta: { orchestratorId: orchestrator.id, helperId, reason },
    });
    taskTaken = false;
    result = 'left_asleep';
    notifyOrchestrator(orchestrator.id,
      `Helper "${helperName}" (${helperId}) is ready but was not started because ${reason}. ${next}`);
  };
  try {
    const outcome = await done;
    if (outcome === 'cancelled') {
      result = 'cancelled';
      notifyOrchestrator(orchestrator.id, `Helper "${helperName}" (${helperId}) was cancelled before it started.`);
      return;
    }
    const config = await agentConfig.getDurableConfig(helperPath, helperId, { forLaunch: true });
    if (outcome === 'failed' || !config || config.creation) {
      const reason = config?.creation?.reason ?? 'its worktree could not be created.';
      notifyOrchestrator(orchestrator.id, `Helper "${helperName}" (${helperId}) failed to start: ${reason}`);
      return;
    }

    const settled = await settleLaunch({ projectPath: homePath, config: orchestrator }, { path: helperPath, id: helperId, requestedAccess },
      (row) => spawnBlocker(homePath, orchestrator.id, row), 'its settings changed while it was starting');
    if ('refused' in settled) {
      leaveAsleep(settled.refused);
      return;
    }
    const { config: finalConfig, provider: finalProvider, launch: finalLaunch, fingerprint: finalFp } = settled;

    // Atomically clear pendingTask under withAgentActivity only if ownership,
    // task, and launch-deciding fields still match (#5260). Never overwrite
    // requestedAccess here: runHelperStart saved the initial request before
    // worktree creation so concurrent human Access edits stay intact.
    const cleared = await agentConfig.setHelperStartFields(helperPath, helperId, {
      pendingTask: null,
      guard: {
        parentAgentId: orchestrator.id,
        expectedPendingTask: task,
        match: (row) => !spawnBlocker(homePath, orchestrator.id, row) && helperLaunchFingerprint(row) === finalFp,
      },
    });
    if (cleared === false) {
      leaveAsleep('its ownership, pending task, or settings changed while it was starting');
      return;
    }
    taskTaken = true;

    let spawnOutcome: agentSystem.SpawnOutcome | undefined;
    let actualLaunch: LaunchAccess | undefined;
    broadcastToAllWindows(IPC.AGENT.AGENT_WAKING, helperId);
    await agentSystem.spawnAgent({
      agentId: helperId,
      projectPath: helperPath,
      cwd: finalConfig.worktreePath || helperPath,
      kind: 'durable',
      model: finalConfig.model,
      mission: helperMission(orchestrator.name, task),
      missionRouted: [{ sender: { agentId: orchestrator.id, name: orchestrator.name }, text: task }],
      orchestrator: finalProvider,
      // Both explicitly: an unset mode would be filled from project settings
      // at spawn, and the config may hold another freeAgentMode.
      freeAgentMode: finalLaunch.freeAgentMode,
      permissionMode: finalLaunch.permissionMode,
      access: finalLaunch.access,
      helperRoutingResolved: true,
      unattended: true,
      onOutcome: (o) => { spawnOutcome = o; },
      onLaunchAccess: (a) => { actualLaunch = a; },
    });
    if (spawnOutcome?.runtime === 'not_started') {
      throw new Error(spawnOutcome.failure ?? 'the helper did not start');
    }
    taskTaken = false;
    result = 'started';
    clearHelperSpawning(helperId);
    const access = launchedAccess(finalProvider, actualLaunch, finalLaunch.level);
    appLog('core:mcp', 'info', 'start_helper: helper started', {
      meta: {
        orchestratorId: orchestrator.id,
        helperId,
        ...access,
      },
    });
    const branch = finalConfig.branch ? ` on branch ${finalConfig.branch}` : '';
    // A model or CLI changed during creation clears the level.
    await noteContextOutcome(helperPath, helperId, finalProvider, finalConfig);
    const effortNote = requestedEffort && !finalConfig.effort
      ? ` Its model or CLI changed, so the effort you asked for (${requestedEffort}) was not used.`
      : '';
    const accessPhrase = actualLaunch ? `${access.access} access` : `unverified access (estimated ${finalLaunch.level})`;
    notifyOrchestrator(orchestrator.id,
      `Helper "${helperName}" (${helperId}) is ready${branch} with ${accessPhrase} and has started its task.${effortNote}`);
  } catch (err) {
    // telemetry-exempt: the failure reaches the orchestrator and list_helpers
    const reason = errorText(err);
    if (taskTaken) await restoreTask(helperPath, helperId, orchestrator.id, task);
    // Auto leaves this provider alone for a while. The helper stays where it is: its worktree is set up for this CLI.
    const failedOn = await agentConfig.getDurableConfig(helperPath, helperId).catch((): null => null);
    if (failedOn?.routing?.mode === 'auto' && failedOn.orchestrator) {
      cooldownKind = classifyStartFailure(err);
      await noteProviderFailure(failedOn.orchestrator, cooldownKind);
    }
    spawnFailures.set(helperId, reason);
    broadcastToAllWindows(IPC.AGENT.AGENT_WAKE_FAILED, helperId, reason);
    appLog('core:mcp', 'warn', 'start_helper: helper spawn failed', {
      meta: { orchestratorId: orchestrator.id, helperId, error: new LogRedactor([], [task]).text(reason) },
    });
    notifyOrchestrator(orchestrator.id,
      `Helper "${helperName}" (${helperId}) was created but failed to start: ${reason} ${next}`);
  } finally {
    clearHelperSpawning(helperId);
    captureHelperEval((store) => store.spawn(helperId, result));
    if (decisionId) {
      // A started helper stays reserved until a count sees it live: see helper-auto-state.
      settleAutoDecision(decisionId, result);
      recordHelperSpawnResult({ decisionId, helperId, result, ...(cooldownKind && { cooldownKind }) });
    }
    if (scribe && result !== 'started') await (await import('../../scribe/scribe-service')).abandonScribe(helperId);
  }
}

/**
 * Record on the helper's `routing` what became of its context choice, using
 * #2660's own check. Only a code: the words are #2660's notices.
 * Never throws.
 */
async function noteContextOutcome(helperPath: string, helperId: string, provider: string | undefined, config: DurableAgentConfig): Promise<void> {
  if (!config.routing) return;
  try {
    let status: HelperContextStatus = config.contextWindowNotice ? 'reset' : 'none';
    if (config.contextWindow) {
      const check = await contextWindowCheck(helperPath, provider, config.model, config.contextWindow);
      status = check.state === 'ok' ? 'applied' : check.state === 'refused' ? 'reset' : 'not_applied';
    }
    if (status !== 'none') await agentConfig.setHelperStartFields(helperPath, helperId, { routingContext: status });
  } catch (err) {
    // telemetry-exempt: logged; #2660's launch check still decides and tells the user
    appLog('core:mcp', 'warn', 'start_helper: could not record the context outcome', { meta: { helperId, error: errorText(err) } });
  }
}

// ── start_helper ─────────────────────────────────────────────────────────

/** How start_helper's template arguments are described. */
const NEEDS_MANAGED = 'Refused unless the person lets orchestrators choose helper templates, on the Helpers page in Settings.';

/** Check start_helper's arguments. Throws McpArgError. */
function validateStartArgs(args: HelperStartArgs): void {
  if (args.taskProfile && !(HELPER_TASK_PROFILES as readonly string[]).includes(args.taskProfile)) {
    throw new McpArgError('taskProfile must be one of: ' + HELPER_TASK_PROFILES.join(', '));
  }
  if (args.access && args.access !== 'same' && !helperAccessRequest(args.access)) {
    throw new McpArgError(`access must be one of: same, ${FIVE_LEVELS.join(', ')} (or ${ACCESS_LEVELS.join(', ')})`);
  }
  if (args.cli === AUTO_CLI) {
    if (!args.difficulty) throw new McpArgError('provider "auto" needs a difficulty: easy, medium or hard.');
    if (args.model || args.effort) throw new McpArgError('provider "auto" picks the model and effort, since they belong to one CLI. Name a CLI to choose them yourself.');
  } else if (args.cli && !getProvider(args.cli as OrchestratorId)) {
    throw new McpArgError(`Unknown CLI "${args.cli}". Available: auto, ${getAllProviders().map((p) => p.id).join(', ')}`);
  }
  if (args.difficulty && !isHelperDifficulty(args.difficulty)) {
    throw new McpArgError(`difficulty must be one of: ${HELPER_DIFFICULTIES.join(', ')}`);
  }
  if (args.effort && !isEffortValue(args.effort)) {
    throw new McpArgError(`effort "${args.effort}" is not a level. Pick one of the model's "efforts" from list_models.`);
  }
}

/**
 * start_helper's provider (#2776): `provider`, or `cli`, its older name, which
 * still works. Kept as `cli` from here on, the name a held request saves.
 * Both given and different is refused, since either could be the one meant.
 */
function startProvider(args: Record<string, unknown>): string | undefined {
  const provider = optionalText(args, 'provider');
  const cli = optionalText(args, 'cli');
  if (provider && cli && provider !== cli) {
    throw new McpArgError(`provider "${provider}" and cli "${cli}" name different CLIs. Pass only provider.`);
  }
  return provider ?? cli;
}

function parseStartArgs(args: Record<string, unknown>): HelperStartArgs {
  const parsed: HelperStartArgs = { name: requireText(args, 'name'), task: requireText(args, 'task') };
  const provider = startProvider(args);
  if (provider) parsed.cli = provider;
  for (const key of ['persona', 'model', 'effort', 'difficulty', 'taskProfile', 'access', 'branchFrom', 'folder', 'project', 'template'] as const) {
    const value = optionalText(args, key);
    if (value) parsed[key] = value;
  }
  for (const key of ['addParts', 'removeParts'] as const) {
    const value = args[key];
    if (value === undefined) continue;
    if (!Array.isArray(value) || value.some((x) => typeof x !== 'string')) throw new McpArgError(`${key} must be a list of agent part ids`);
    if (value.length > 0) parsed[key] = value as string[];
  }
  validateStartArgs(parsed);
  return parsed;
}

interface StartWarnings { modelWarning?: string; effortWarning?: string; quotaWarning?: HelperStartWarning }

type StartOutcome =
  /** `message` for the orchestrator's tool result; `reason` to follow "because" in an approval's answer. */
  | { kind: 'refused'; message: string; reason: string; code?: string; userReason?: string }
  | { kind: 'too_many'; waiting: number }
  | { kind: 'needs_approval'; control: OrchestrationControl; request: HelperStartRequest; reused: boolean } & StartWarnings
  | { kind: 'starting'; helperId: string; name: string; branch?: string; launch: HelperLaunch; project: TargetProject; effort?: string; routing?: HelperRouting; scribeNotes?: string[] } & StartWarnings;

/** A sentence as the tail of "…because <reason>": its first letter lowered unless it starts an acronym or name. */
function asReason(text: string): string {
  const trimmed = text.trim();
  return /^[A-Z][a-z]/.test(trimmed) ? trimmed[0].toLowerCase() + trimmed.slice(1) : trimmed;
}

function refused(message: string, code?: string, userReason?: string): StartOutcome {
  return { kind: 'refused', message, reason: asReason(message), ...(code && { code }), ...(userReason && { userReason }) };
}

/** Raise the desktop notice for a held start, at most once a minute per orchestrator. */
function noticeApprovalNeeded(orchestrator: DurableAgentConfig, args: HelperStartArgs, target: TargetProject): void {
  const now = Date.now();
  const last = lastApprovalNotice.get(orchestrator.id);
  if (last !== undefined && now - last < APPROVAL_NOTICE_INTERVAL_MS) return;
  lastApprovalNotice.set(orchestrator.id, now);
  broadcastToAllWindows(IPC.APP.AGENT_ATTENTION, orchestrator.id, {
    title: `${orchestrator.name} wants to start a helper${target.cross ? ` in ${target.name}` : ''}`,
    message: `Helper "${args.name}": ${args.task}`.slice(0, 240),
  });
}


/** A Scribe's time runs from when it is really started, not from when it was asked for. */
function startScribeRun({ durationMinutes, ...watch }: ScribeStart): ScribeRun {
  const startedAt = Date.now();
  return { ...watch, startedAt, endsAt: startedAt + durationMinutes * 60_000 };
}

/**
 * The start path, for start_helper and for a start the user approved
 * (#2234). Every check runs both ways: orchestration on and the orchestrator
 * running, the limits under the start lock, the target project (#2515), the
 * name, folder and branch rules of the creation, and access clamped
 * to the orchestrator's ceiling and to what was asked. `approvedIn` (the
 * request's project) skips only the control-level gate, and requires the
 * orchestrator to run in that project.
 *
 * The orchestrator's project (`homePath`) holds the limits, the policy, a
 * held request and the launch access. The helper's project (`target.path`)
 * gets the creation, with `parentProjectPath` when it is another project.
 */
async function runHelperStart(orchestratorId: string, args: HelperStartArgs, approvedIn?: string, binding?: StartApprovalBinding, reviewedIsolation?: boolean): Promise<StartOutcome> {
  const causalInputs = structuredClone(hasFederationInputScope() ? captureFederationInputs() : localCallInputs());
  validateStartArgs(args);
  // Clubhouse-managed helpers (#2899): every helper is built from a template
  // and never gets a persona, so the persona is dropped before anything plans
  // or checks with it.
  if (args.persona) {
    const { persona: _dropped, ...rest } = args;
    args = rest;
  }
  if (approvedIn !== undefined) {
    const registration = agentRegistry.get(orchestratorId);
    if (!registration || !samePath(registration.projectPath, approvedIn)) {
      return refused('its orchestrator is not running in this project.');
    }
  }
  if (!isOrchestrationEnabled(orchestratorId) && !isDispatcherAgent(orchestratorId)) return refused('orchestration is off for its orchestrator.');
  if (isDispatcherAgent(orchestratorId) && dispatcherHelperCreate(orchestratorId) === 'refuse') {
    return refused("You don't have the Clubhouse permission agent.create on your helpers. Only the user can grant it; ask them if you need it.");
  }
  // A level asked for above the orchestrator's own is refused (D126). One that comes from its
  // helper policy is still lowered to its level at launch, with a note.
  const asked = args.access && args.access !== 'same' ? helperAccessRequest(args.access)?.access : undefined;
  const aboveOwn = accessCeilingRefusal(orchestratorId, asked, 'start a helper', { fix: 'Leave access out (or use same) for your own level, or ask the user.' });
  if (aboveOwn) throw new McpArgError(aboveOwn);
  const { projectPath: homePath, config: orchestrator } = await resolveCaller(orchestratorId);

  // Checked before anything is created, with the checks saving it runs: a helper never starts without its setup.
  // With no template named, the orchestrator's own helper template, else the app's default (#2895).
  // A Scribe gets no template: its parts and permissions are for helpers that work on something.
  let prepared: Awaited<ReturnType<typeof managedHelperSetup>> | undefined;
  try {
    if (!args.scribe) prepared = await managedHelperSetup(managedAgents(), args, orchestrator.helperTemplateId);
  } catch (err) {
    // telemetry-exempt: the refusal reaches the calling agent as the tool result
    return refused(`Could not start helper "${args.name}": ${errorText(err)}`);
  }
  const managedHelper = prepared;
  const isolateMcps = managedHelper && managedHelper.settings.isolateMcps !== false;
  if (approvedIn && reviewedIsolation !== isolateMcps) return refused('The helper template’s Isolate MCPs setting changed. Request a new helper start for review.');
  // No model or difficulty asked for: the helper template's, when it is for the CLI the helper runs on (D52).
  // Managed helpers have no persona, so that CLI is the one asked for, else the orchestrator's; Auto decides later.
  const orchestratorCli = orchestrator.orchestrator ?? agentRegistry.get(orchestratorId)?.orchestrator;
  const runsOn = args.cli === AUTO_CLI ? undefined : (args.cli ?? orchestratorCli);
  const templateModel = managedHelper && await helperTemplateModel(managedHelper.settings, args, runsOn, async (helperCli, templateModelId) => {
    const check = await checkHelperModel(helperCli, templateModelId);
    return check.ok && !check.warning;
  });
  if (templateModel) args = { ...args, model: templateModel };
  const { name, task, cli, model, effort, difficulty, access, branchFrom, folder } = args;

  // Model and effort are checked before the start lock: listing models can take a CLI handshake (#2569).
  let modelWarning: string | undefined;
  let effortWarning: string | undefined;
  let quotaWarning: HelperStartWarning | undefined;
  let plan: StartPlan | null = null;
  if (cli || model || effort || difficulty) {
    let modelProject = homePath;
    try {
      const resolvedTarget = await resolveTargetProject(homePath, orchestratorId, args.project);
      modelProject = resolvedTarget.targetProjectPath ?? resolvedTarget.path;
    } catch {
      // telemetry-exempt: a bad project is refused under the lock; plan with the home project
    }
    const auto = cli === AUTO_CLI ? await autoStateFor(homePath, modelProject, orchestrator) : undefined;
    const planned = await planHelperStart({
      cli, model, effort, difficulty, taskProfile: args.taskProfile as HelperTaskProfile | undefined, projectPath: modelProject,
      ...(auto && { auto }),
      orchestratorCli: orchestrator.orchestrator ?? agentRegistry.get(orchestratorId)?.orchestrator,
    });
    if (planned.ok === false) {
      if (cli === AUTO_CLI) helperAutoRefused(planned.code);
      if (planned.decision) recordHelperDecision(planned.decision);
      return refused(planned.message, planned.code, planned.userReason);
    }
    plan = planned.plan;
    if (plan?.warning) modelWarning = plan.warning;
    if (model) {
      const check = await checkHelperModel(plan?.provider, model);
      if (check.ok === false) return refused(check.message);
      modelWarning = check.warning;
    }
    if (effort) {
      const check = await checkHelperEffort(plan?.provider, plan?.model, effort);
      if (check.ok === false) return refused(check.message);
      effortWarning = check.warning;
    }
    // An explicit start isn't blocked by quota or a cooldown, only told, from what is already known.
    if (plan?.provider && !plan.pendingAuto) {
      quotaWarning = await providerStartWarning(plan.provider, plan.model);
      if (quotaWarning) plan = { ...plan, routing: { ...plan.routing, warning: quotaWarning } };
    }
  }

  return withStartLock(async (): Promise<StartOutcome> => {
    // Read again under the lock: a turn-off may have run while this waited.
    if (!isOrchestrationEnabled(orchestratorId) && !isDispatcherAgent(orchestratorId)) return refused('orchestration is off for its orchestrator.');
    let target: TargetProject;
    try {
      target = await resolveTargetProject(homePath, orchestratorId, args.project);
    } catch (err) {
      if (!(err instanceof HelperToolError)) throw err;
      return refused(err.message);
    }
    const limit = await checkHelperLimitFor(homePath, orchestratorId);
    if (limit.ok === false) {
      appLog('core:mcp', 'info', 'start_helper refused by the helper limit', {
        meta: { agentId: orchestratorId, reason: limit.reason, helperCount: limit.helperCount, maxHelpers: limit.maxHelpers },
      });
      return refused(limit.message);
    }
    // A helper can't work without reaching its parent (#2610): refuse rather than start one that can't report.
    try {
      ensureMcpBridge();
      await waitBridgeReady();
    } catch (err) {
      // telemetry-exempt: the refusal reaches the calling agent as the tool result
      appLog('core:mcp', 'warn', 'start_helper refused: the MCP bridge is not running', { meta: { agentId: orchestratorId, error: errorText(err) } });
      return refused(`the Clubhouse MCP bridge isn't running, so the helper couldn't report to you (${errorText(err)}).`);
    }

    const creation: StartDurableCreationParams = {
      name,
      color: pickColor(limit.helperCount),
      parentAgentId: orchestratorId,
      ...((target.cross || target.controllerHelper) && { parentProjectPath: homePath }),
      disposable: true,
      ...(target.controllerHelper && { controllerHelper: true as const }),
      ...(target.targetProjectPath && { targetProjectPath: target.targetProjectPath }),
      ...(folder && { folderName: folder }),
      ...(branchFrom && { branchFrom }),
    };

    /** Hold this start for the user's approval in Needs you: nothing is created. */
    const askForApproval = async (control: OrchestrationControl): Promise<StartOutcome> => {
      // Refuse now what the start would refuse after approval (a bad or taken
      // name, folder or branch), so the user is never
      // asked about one that can't start. Approving runs every check again.
      try {
        await agentConfig.checkDurableCreation(target.path, creation);
      } catch (err) {
        // telemetry-exempt: the refusal reaches the calling agent as the tool result
        return { kind: 'refused', message: `Could not start helper "${name}": ${errorText(err)}`, reason: asReason(errorText(err)) };
      }
      // The project is held by path, so an approval finds the same one.
      const { project: _asked, ...rest } = args;
      const held: HelperStartArgs = target.cross ? { ...rest, project: target.targetProjectPath ?? target.path } : rest;
      const recorded = recordStartRequest(homePath, orchestratorId, orchestrator.name, held, undefined, quotaWarning, isolateMcps);
      if (recorded.ok === false) return { kind: 'too_many', waiting: recorded.waiting };
      if (!recorded.reused) heldCausalInputs.set(recorded.request.requestId, causalInputs);
      // A Dispatcher's approval answers this request under the permissions as they are now; the latest ask sets them.
      if (isDispatcherAgent(orchestratorId)) heldBindings.set(recorded.request.requestId, startApprovalBinding(orchestratorId));
      noticeApprovalNeeded(orchestrator, args, target);
      appLog('core:mcp', 'info', 'start_helper needs user approval', {
        meta: { agentId: orchestratorId, control, requestId: recorded.request.requestId, reused: recorded.reused, crossProject: target.cross },
      });
      return {
        kind: 'needs_approval', control, request: recorded.request, reused: recorded.reused, modelWarning, effortWarning, quotaWarning,
      };
    };

    if (approvedIn === undefined) {
      if (isolateMcps === false) return askForApproval('ask-before-start');
      // The Dispatcher's own "agent.create on my helpers" set to Ask first asks for each start, like an orchestrator asking before starts.
      if (isDispatcherAgent(orchestratorId) && dispatcherHelperCreate(orchestratorId) === 'ask') return askForApproval('ask-before-start');
      const policy = await getOrchestrationPolicy(homePath, orchestratorId);
      if (policy && policy.control !== 'hands-off') return askForApproval(policy.control);
    }

    // Auto decides here, under the lock, so a burst of starts sees each other's choices.
    if (plan?.pendingAuto) {
      // Reading the candidates can take seconds: the user may have turned it off since.
      const still = await autoStateFor(homePath, target.targetProjectPath ?? target.path, orchestrator);
      if (!still.effective) {
        const off = autoOffRefusal(still);
        helperAutoRefused(off.code);
        return refused(off.message, off.code, off.userReason);
      }
      const decided = decideAutoPlan(plan, await currentHelperLoad(homePath));
      if (decided.ok === false) {
        helperAutoRefused(decided.code);
        if (decided.decision) recordHelperDecision(decided.decision);
        return refused(decided.message, decided.code, decided.userReason);
      }
      plan = decided.plan;
      if (plan?.warning) modelWarning = plan.warning;
    }
    const namedCli = cli === AUTO_CLI ? undefined : cli;
    const helperProvider = plan?.provider ?? namedCli ?? orchestrator.orchestrator ?? agentRegistry.get(orchestratorId)?.orchestrator;
    // Every start has a record, so its helper can be joined to what it used. Only
    // Auto's holds a provider: from here until the helper exists, any way out releases it.
    const decision = plan?.decision ?? startDecisionRecord(plan?.routing, {
      ...(helperProvider && { provider: helperProvider }), ...(plan?.model && { model: plan.model }), ...(plan?.effort && { effort: plan.effort }),
    });
    const abandonDecision = () => {
      settleAutoDecision(decision.decisionId, 'creation_refused');
      recordHelperDecision(decision);
      recordHelperSpawnResult({ decisionId: decision.decisionId, result: 'creation_refused' });
    };
    const launch = await resolveLaunchFor(homePath, orchestratorId, helperProvider, access).catch((err: unknown) => {
      abandonDecision();
      throw err;
    });

    let started: Awaited<ReturnType<typeof startDurableCreation>>;
    try {
      const params: StartDurableCreationParams = {
        ...creation,
        ...(plan?.model && { model: plan.model }),
        ...(plan?.effort && { effort: plan.effort }),
        ...(plan && { routing: plan.routing }),
        ...(helperProvider && { orchestrator: helperProvider as OrchestratorId }),
        freeAgentMode: launch.freeAgentMode,
        // A helper's level comes from the orchestration policy, never the app's Default access (#2761).
        access: launch.access,
        ...(args.scribe && { scribe: true as const, scribeRun: startScribeRun(args.scribe) }),
      };
      // A managed helper's setup is required: if it can't be saved, the creation fails rather than start a helper without it.
      // What start_helper changed from the template is kept for the helper's Details (D91).
      const templateSettings = managedHelper?.settings;
      const parentPolicy = agentRegistry.get(orchestratorId)?.launchCap;
      // A Scribe only reads, so it runs in a read-only sandbox wherever its CLI has one.
      const executionPolicy = args.scribe ? readOnlyPolicyWhereEnforced(helperProvider, parentPolicy, launch.access) : helperExecutionPolicy({
        ...(templateSettings?.sandbox && { sandbox: templateSettings.sandbox }),
        ...(templateSettings?.approvalPolicy && { approvalPolicy: templateSettings.approvalPolicy }),
      }, parentPolicy, launch.access);
      assertExecutionPolicy(helperProvider, 'chat', executionPolicy);
      // The helper template's Clubhouse permissions, capped by what the orchestrator holds (#2971).
      // Capped again as they are saved: the orchestrator's can be lowered while the helper is made.
      const capGrants = (grants: readonly TemplateGrant[]) => capToHolder(orchestratorId, grants, { elsewhere: target.cross });
      const helperGrants = capGrants(templateSettings?.grants ?? []);
      // The approval setting and orchestration can change while this start
      // waits above: they are read again under the policy lock, and checked
      // once more, synchronously, as the helper's first record is accepted.
      const gated = await createUnderCurrentPolicy(homePath, orchestratorId, approvedIn, binding, (writePrecondition) => startDurableCreation(target.path, params, {
        inject: async (created) => {
          if (managedHelper) {
            const { settings: _settings, helperChanges, ...setup } = managedHelper;
            await managedAgents().saveSetup(target.path, created.id, setup, { helperChanges });
          }
          const settings = {
            ...executionPolicy,
            ...(templateSettings?.isolateMcps !== undefined && { isolateMcps: templateSettings.isolateMcps }),
          };
          if (Object.keys(settings).length) await agentConfig.updateDurableConfig(target.path, created.id, settings);
          if (helperGrants.length > 0) await applyTemplateGrants(created.id, helperGrants, undefined, capGrants);
        },
        injectRequired: true,
        writePrecondition,
      }));
      if (gated.kind !== 'created') {
        // No helper record was accepted. Directories the creation made before
        // its first record (.clubhouse, the local exclude) stay, as on any
        // refused creation; no worktree was made yet.
        abandonDecision();
        if (gated.kind === 'off') return refused('orchestration is off for its orchestrator.');
        if (gated.kind === 'denied') return refused("You don't have the Clubhouse permission agent.create on your helpers. Only the user can grant it; ask them if you need it.");
        if (gated.kind === 'changed') return refused('the Dispatcher\'s permissions changed after the start was approved. Ask again.');
        return askForApproval(gated.control);
      }
      started = gated.value;
    } catch (err) {
      // telemetry-exempt: the refusal reaches the calling agent as the tool result
      // Refused up front: a bad or taken name, folder, branch or base.
      abandonDecision();
      return { kind: 'refused', message: `Could not start helper "${name}": ${errorText(err)}`, reason: asReason(errorText(err)) };
    }

    const { agentId: helperId, config, done } = started;
    // A Scribe has no task to evaluate.
    if (managedHelper) captureHelperEval((store) => store.start({
      helperId, parentAgentId: orchestratorId, projectId: target.projectId ?? null, crossProject: target.cross,
      task, taskProfile: args.taskProfile as HelperTaskProfile | undefined,
      difficulty: (difficulty as HelperDifficulty | undefined) ?? decision.requested.difficulty,
      templateId: managedHelper.templateId,
      addedParts: managedHelper.helperChanges.added, removedParts: managedHelper.helperChanges.removed,
      accessLevel: launch.access, decision,
    }));
    markHelperSpawning(helperId, orchestratorId);
    /** Refuse a helper that was created but can't run. A Scribe is removed too: it would count as a running one. */
    const giveUp = async (message: string): Promise<StartOutcome> => {
      clearHelperSpawning(helperId); abandonDecision();
      if (args.scribe) {
        await done;
        await (await import('../../scribe/scribe-service')).abandonScribe(helperId);
      }
      return refused(message);
    };
    // Keep the pending task and requested access beside its main-only lineage before
    // worktree creation starts so concurrent human Access edits are never overwritten
    // later and a crash in between preserves both (#2227, #3000, #5260).
    let helperInputs: readonly FederatedRequest[];
    try {
      const initialRequest = access ? helperAccessRequest(access) : undefined;
      const initialAsked: HelperRequestedAccess | null = initialRequest ? helperRequestedAccessFor(initialRequest.access) : null;
      const saved = await agentConfig.setHelperStartFields(target.path, helperId, {
        pendingTask: task,
        ...(initialAsked !== null && { requestedAccess: initialAsked }),
        guard: { parentAgentId: orchestratorId },
      });
      if (saved === false) throw new Error('the helper was removed or reassigned before its task was saved');
      helperInputs = await bindLocalCausalInputs(orchestratorId, helperId, helperId, helperMission(orchestrator.name, task), causalInputs, true);
    } catch (err) {
      // telemetry-exempt: leave the helper asleep when its task provenance cannot be saved
      captureHelperEval((store) => store.spawn(helperId, 'creation_refused'));
      return giveUp(`Could not save ${name}'s task: ${errorText(err)}`);
    }
    // A Scribe starts only with its wake and its end in place, so none is ever left running without them.
    let scribeNotes: string[] = [];
    if (args.scribe) {
      try {
        if (await done === 'ready') scribeNotes = await (await import('../../scribe/scribe-service')).armScribe(helperId);
      } catch (err) {
        // telemetry-exempt: the refusal reaches the calling agent as the tool result
        return giveUp(`Could not start ${name}: ${errorText(err)}`);
      }
    }
    // The helper's row now counts it, and an Auto reservation names it, so it is counted once.
    commitAutoDecision(decision.decisionId, helperId);
    recordHelperDecision({ ...decision, helperId });
    const background = withFederationInputs(helperInputs, () => finishHelperStart(homePath, target.path, orchestrator, helperId, name, task, access, plan?.effort, done, decision.decisionId, !!args.scribe))
      .catch((err) => {
        appLog('core:mcp', 'error', 'start_helper: background start failed', { meta: { helperId, error: new LogRedactor([], [task]).text(errorText(err)) } });
      });
    inflight.add(background);
    void background.finally(() => inflight.delete(background));

    if (plan) helperRouted(plan.routing);
    appLog('core:mcp', 'info', 'start_helper: creating helper', {
      meta: {
        agentId: orchestratorId, helperId, access: launch.level, clamped: launch.clamped,
        approved: approvedIn !== undefined, crossProject: target.cross,
      },
    });
    return {
      kind: 'starting', helperId, name: config.name, ...(config.branch && { branch: config.branch }), launch, project: target,
      ...(plan?.effort && { effort: plan.effort }), ...(plan && { routing: plan.routing }), modelWarning, effortWarning, quotaWarning,
      ...(scribeNotes.length > 0 && { scribeNotes }),
    };
  });
}

const PENDING_NOTE =
  'Waiting requests are kept in memory only: each expires after 24 hours and all are cleared when ' +
  'Clubhouse quits or your orchestration is turned off. If you hear nothing, ask the user or call start_helper again.';

// Approval requests themselves are memory-only. Their provenance is main-only too.
const heldCausalInputs = new Map<string, readonly FederatedRequest[]>();
/** A Dispatcher's held start: its permissions when asked, which an approval must still find (main-only). */
const heldBindings = new Map<string, StartApprovalBinding>();
onStartRequestsChanged((change) => {
  if (change.kind === 'closed') for (const id of change.requestIds) { heldCausalInputs.delete(id); heldBindings.delete(id); }
});

/** Said in start_helper's result when an orchestrator passes a persona, which managed helpers don't take (#2901). */
export const HELPER_PERSONA_IGNORED = 'persona was ignored: helpers start from a template. Pass provider or model to choose them.';

async function startHelper(agentId: string, args: Record<string, unknown>): Promise<McpToolResult> {
  return startHelperWith(agentId, parseStartArgs(args));
}

/** start_helper with its arguments already read. start_scribe starts through it too, so both pass the same gate. */
export async function startHelperWith(agentId: string, parsed: HelperStartArgs): Promise<McpToolResult> {
  const outcome = await runHelperStart(agentId, parsed);
  const notes = ({ modelWarning, effortWarning, quotaWarning }: StartWarnings) => ({
    modelWarning, effortWarning, quotaWarning: quotaWarning?.message,
    ...(parsed.persona && { personaNote: HELPER_PERSONA_IGNORED }),
  });
  switch (outcome.kind) {
    case 'refused':
      return textResult(outcome.message, true);
    case 'too_many':
      return textResult(
        `You already have ${outcome.waiting} helper starts waiting for the user's approval. ` +
        'Wait for an answer before asking for another.',
        true,
      );
    case 'needs_approval':
      return jsonResult({
        state: 'needs_approval',
        requestId: outcome.request.requestId,
        control: outcome.control,
        ...(outcome.reused && { reused: true }),
        expiresAt: outcome.request.expiresAt,
        ...notes(outcome),
        message:
          (outcome.reused ? 'You already asked for this start, and it is still waiting. ' : '') +
          'This agent is set to ask the user before starting helpers, so nothing was created yet. ' +
          'The request is waiting for the user in Clubhouse, and you will get a message when they approve ' +
          `or decline it. ${PENDING_NOTE}`,
      });
    case 'starting':
      return jsonResult({
        helperId: outcome.helperId,
        name: outcome.name,
        state: 'starting',
        project: outcome.project.name,
        ...(outcome.project.cross && { projectPath: outcome.project.targetProjectPath ?? outcome.project.path }),
        ...(outcome.branch && { branch: outcome.branch }),
        access: outcome.launch.level,
        ...(outcome.effort && { effort: outcome.effort }),
        ...(outcome.routing && { routing: outcome.routing }),
        ...notes(outcome),
        ...(outcome.scribeNotes && { notes: outcome.scribeNotes }),
        ...(outcome.launch.clamped && { accessNote: `Access lowered to ${accessLabel(outcome.launch.access)}: a helper never gets more than you run with or than its CLI allows at that level.` }),
        message:
          `Helper "${outcome.name}" is being created${outcome.project.cross ? ` in ${outcome.project.name}` : ''}. Its worktree can take up to a minute; ` +
          'you will get a message when it has started its task, or why it failed. Its access is checked again at start.',
      });
  }
}

// ── Start approvals (#2234) ──────────────────────────────────────────────

const NOT_WAITING = 'That helper start is no longer waiting in this project. It was answered, expired or dropped.';

/**
 * Why an approval can't run yet, checked without awaiting anything: the
 * orchestrator must be running in the request's project with orchestration
 * on. A refusal here leaves the request waiting, so the user can wake the
 * orchestrator and approve again.
 */
function approvalBlocker(request: HelperStartRequest): string | null {
  const registration = agentRegistry.get(request.orchestratorId);
  if (!registration || !samePath(registration.projectPath, request.projectPath)) {
    return `Wake ${request.orchestratorName} to approve this start. It isn't running, so the request is still waiting.`;
  }
  if (!isOrchestrationEnabled(request.orchestratorId) && !isDispatcherAgent(request.orchestratorId)) {
    return `Orchestration is off for ${request.orchestratorName}, so this start can't be approved.`;
  }
  return null;
}

/**
 * Why a held start in another project can't be approved now (#2515): the
 * project was removed, or the orchestrator's cross-project switch was turned
 * off, since it asked. Null when it can, or the start is in its own project.
 */
async function targetBlocker(request: HelperStartRequest): Promise<string | null> {
  if (!request.args.project) return null;
  try {
    await resolveTargetProject(request.projectPath, request.orchestratorId, request.args.project);
    return null;
  } catch (err) {
    // telemetry-exempt: the reason reaches the user, and the request stays waiting
    return `${request.args.name} can't be started now because ${asReason(errorText(err))} Decline it, or fix that and approve again.`;
  }
}

/**
 * The user approved a held start. The orchestrator must be running with
 * orchestration on, and a start in another project must still be allowed
 * there, else the request stays waiting. Then the request is used up
 * (nothing is awaited between the last check and the take), so it runs once,
 * and the normal start path runs with every check but the control level. The
 * orchestrator is told the outcome in a fixed message built from what main
 * recorded.
 */
export async function approveHelperStart(projectPath: string, requestId: string): Promise<HelperStartDecisionResult> {
  const asked = peekStartRequest(projectPath, requestId);
  const early = asked ? approvalBlocker(asked) ?? await targetBlocker(asked) : NOT_WAITING;
  if (early) return { ok: false, message: early };
  const waiting = peekStartRequest(projectPath, requestId);
  const blocker = waiting ? approvalBlocker(waiting) : NOT_WAITING;
  if (blocker) return { ok: false, message: blocker };
  const causalInputs = heldCausalInputs.get(requestId) ?? [];
  const binding = heldBindings.get(requestId);
  const request = takeStartRequest(projectPath, requestId);
  if (!request) return { ok: false, message: NOT_WAITING };
  const { orchestratorId, args } = request;
  let outcome: StartOutcome;
  try {
    outcome = await withFederationInputs(causalInputs, () => runHelperStart(orchestratorId, args, request.projectPath, binding, request.isolateMcps));
  } catch (err) {
    // telemetry-exempt: the reason reaches the user and the orchestrator
    outcome = refused(errorText(err));
  }
  const what = `helper "${args.name}" (request ${request.requestId})`;
  if (outcome.kind === 'starting') {
    notifyOrchestrator(orchestratorId,
      `The user approved starting ${what}. It is being created as ${outcome.helperId} with ` +
      `${outcome.launch.level} access. You will get a message when it has started its task, or why it failed.${(outcome.scribeNotes ?? []).map((note) => ` ${note}`).join('')}`);
    return { ok: true, message: `Starting ${outcome.name}`, helperId: outcome.helperId, ...(outcome.quotaWarning && { warning: outcome.quotaWarning }) };
  }
  const reason = outcome.kind === 'refused' ? outcome.reason : 'it could not be started.';
  appLog('core:mcp', 'info', 'Approved helper start refused', { meta: { orchestratorId, requestId, reason } });
  notifyOrchestrator(orchestratorId, `The user approved starting ${what}, but it was not started because ${reason}`);
  const told = outcome.kind === 'refused' && outcome.userReason ? outcome.userReason : reason;
  return { ok: false, message: `Couldn’t start ${args.name} because ${told}`, ...(outcome.kind === 'refused' && outcome.code && { code: outcome.code }) };
}

/** The user declined a held start. Used up once; the orchestrator is told. */
export async function declineHelperStart(projectPath: string, requestId: string): Promise<HelperStartDecisionResult> {
  const request = takeStartRequest(projectPath, requestId);
  if (!request) return { ok: false, message: NOT_WAITING };
  appLog('core:mcp', 'info', 'Helper start declined', { meta: { orchestratorId: request.orchestratorId, requestId } });
  notifyOrchestrator(request.orchestratorId,
    `The user declined your request to start helper "${request.args.name}" (request ${request.requestId}). Nothing was created.`);
  return { ok: true, message: 'Declined' };
}

/** Drop an orchestrator's held starts once it no longer orchestrates, or is disposed or deleted. Never throws. */
async function pruneStartRequests(projectPath: string, orchestratorId: string): Promise<void> {
  try {
    const config = await agentConfig.getDurableConfig(projectPath, orchestratorId);
    const policy = config && !isDisposedAgent(config) ? await getOrchestrationPolicy(projectPath, orchestratorId) : null;
    if (policy?.orchestrate) return;
    const dropped = dropStartRequestsFor(orchestratorId, projectPath);
    if (dropped.length > 0) {
      appLog('core:mcp', 'info', 'Held helper starts dropped', {
        meta: { orchestratorId, count: dropped.length, reason: !config ? 'deleted' : isDisposedAgent(config) ? 'disposed' : 'orchestration off' },
      });
    }
  } catch (err) {
    // telemetry-exempt: logged; an approve still runs every check
    appLog('core:mcp', 'warn', 'Could not check held helper starts', { meta: { orchestratorId, error: errorText(err) } });
  }
}

let unwatchStartRequests: (() => void) | null = null;

/**
 * Keep held starts in step with the app: `send` forwards added and closed
 * requests to the main window, and an orchestrator's requests are dropped
 * when its config changes or its gate closes and it no longer orchestrates.
 * Calling it again replaces the earlier watch. Returns the unwatch function.
 */
export function watchHelperStartRequests(send: (channel: string, payload: unknown) => void): () => void {
  unwatchStartRequests?.();
  const offChanges = onStartRequestsChanged((change) => {
    if (change.kind === 'added') send(IPC.AGENT.HELPER_START_REQUEST, change.request);
    else send(IPC.AGENT.HELPER_START_REQUESTS_CLOSED, change.requestIds);
  });
  const offConfig = agentConfig.onAgentConfigChanged((projectPath) => {
    for (const o of orchestratorsWithRequests()) {
      if (samePath(o.projectPath, projectPath)) void pruneStartRequests(o.projectPath, o.orchestratorId);
    }
  });
  const offGate = onOrchestrationGateChange((agentId) => {
    if (isOrchestrationEnabled(agentId) || isDispatcherAgent(agentId)) return;
    for (const o of orchestratorsWithRequests()) {
      if (o.orchestratorId === agentId) void pruneStartRequests(o.projectPath, o.orchestratorId);
    }
  });
  const unwatch = () => {
    offChanges();
    offConfig();
    offGate();
    if (unwatchStartRequests === unwatch) unwatchStartRequests = null;
  };
  unwatchStartRequests = unwatch;
  return unwatch;
}

// ── list_helpers ─────────────────────────────────────────────────────────

export type HelperStatus = 'creating' | 'starting' | 'failed' | 'stopping' | 'sleeping' | 'idle' | 'running'
  | 'waiting_permission' | 'waiting_input' | 'error';

export function helperStatus(helper: DurableAgentConfig): { status: HelperStatus; reason?: string } {
  if (helper.creation?.state === 'creating') return { status: 'creating' };
  if (helper.creation?.state === 'failed') return { status: 'failed', reason: helper.creation.reason };
  if (isHelperSpawning(helper.id)) return { status: 'starting' };
  // Told to sleep and not exited yet: neither running nor asleep.
  if (agentSystem.isAgentStopping(helper.id)) return { status: 'stopping' };
  if (agentSystem.isAgentRunning(helper.id)) {
    // Only a chat runtime knows its turn state; a terminal is just running.
    const runtime = getAgentRuntime(helper.id);
    const state = runtime?.kind === 'chat' ? runtime.getState() : 'running';
    return { status: state === 'sleeping' ? 'running' : state };
  }
  const failure = spawnFailures.get(helper.id);
  if (failure) return { status: 'failed', reason: failure };
  return { status: 'sleeping' };
}

/** The latest time Clubhouse saw the helper do anything: live runtime activity, a session, a sleep, its creation. */
function lastActivity(helper: DurableAgentConfig): string | undefined {
  const times = [
    helper.createdAt,
    helper.creation?.heartbeatAt,
    helper.lastSleep?.at,
    ...(helper.sessionHistory ?? []).map((s) => s.lastActiveAt),
  ].filter((t): t is string => !!t && !Number.isNaN(Date.parse(t)));
  let best = times.length > 0
    ? times.reduce((a, b) => (Date.parse(a) >= Date.parse(b) ? a : b))
    : undefined;
  let bestMs = best ? Date.parse(best) : -Infinity;

  const live = getAgentRuntime(helper.id)?.getLastActivity?.();
  if (typeof live === 'number' && Number.isFinite(live) && live > bestMs) {
    best = new Date(live).toISOString();
    bestMs = live;
  }

  const prev = highWaterActivity.get(helper.id);
  if (prev !== undefined && prev > bestMs) {
    return new Date(prev).toISOString();
  }
  if (Number.isFinite(bestMs)) {
    highWaterActivity.set(helper.id, bestMs);
  }
  return best;
}

export async function describeHelper({ projectPath, config: helper }: HelperEntry, projects: readonly Project[]): Promise<Record<string, unknown>> {
  const { status, reason } = helperStatus(helper);
  const project = helper.controllerHelper
    ? (helper.targetProjectPath ? await nameOfProject(projects, helper.targetProjectPath) : null)
    : await nameOfProject(projects, projectPath);
  const out: Record<string, unknown> = {
    helperId: helper.id,
    name: helper.name,
    project,
    status,
    ...(reason && { reason }),
    // provider is the parameter's name (#2776). cli stays for callers that read it.
    ...(helper.orchestrator && { provider: helper.orchestrator, cli: helper.orchestrator }),
    ...(helper.model && { model: helper.model }),
    ...(helper.effort && { effort: helper.effort }),
    ...(helper.routing && { routing: helper.routing }),
    branch: helper.branch ?? null,
    worktreePath: helper.worktreePath ?? null,
    scratchDir: agentScratchDir(helper.id),
    lastActivity: lastActivity(helper) ?? null,
    ...(helper.pendingTask && !isHelperSpawning(helper.id) && {
      taskPending: true,
      note: 'It never received its task (Clubhouse restarted or the start was stopped). wake_helper delivers it.',
    }),
  };
  if (!helper.creation && helper.worktreePath && (!helper.controllerHelper || !!helper.targetProjectPath)) {
    try {
      const git = await getGitInfo(helper.worktreePath);
      if (git.statusError) {
        out.gitError = `Couldn't read git status (${git.statusError})`;
      } else if (git.hasGit) {
        out.branch = git.branch || out.branch;
        // Against the branch's remote: commits not pushed, and not pulled.
        out.ahead = git.ahead;
        out.behind = git.behind;
        // Clubhouse's own config in the worktree is not the helper's work.
        out.dirty = (await withoutClubhouseOwnedChanges(helper.worktreePath, git.status)).length;
        if (git.log[0]) out.lastCommit = { subject: git.log[0].subject, when: git.log[0].date };
      }
    } catch (err) {
      // telemetry-exempt: the error is returned in the helper's entry
      out.gitError = errorText(err);
    }
  }
  return out;
}

async function listOwnHelpers(agentId: string): Promise<McpToolResult> {
  const caller = await resolveCaller(agentId);
  const helpers = await listHelpersEverywhere(caller.projectPath, agentId);
  const projects = await projectStore.list();
  const described = await Promise.all(helpers.map((h) => describeHelper(h, projects)));
  return jsonResult({ helpers: described });
}

// ── sleep_helper / wake_helper ───────────────────────────────────────────

async function sleepHelper(agentId: string, args: Record<string, unknown>): Promise<McpToolResult> {
  const ref = requireText(args, 'helper');
  const caller = await resolveCaller(agentId);
  const { projectPath: helperPath, config: helper } = await resolveOwnHelper(caller, ref);
  if (helper.creation) {
    throw new HelperToolError(helper.creation.state === 'creating'
      ? `${helper.name} is still being created.`
      : `${helper.name} failed to create: ${helper.creation.reason ?? 'unknown reason'}`);
  }
  if (!agentSystem.isAgentRunning(helper.id)) {
    return jsonResult({ helperId: helper.id, name: helper.name, status: 'already_sleeping' });
  }
  // Returns once the process has exited, so list_helpers and wake_helper see
  // it asleep. A sleep already under way (from here or the app) is waited on.
  if (agentSystem.isAgentStopping(helper.id)) {
    await agentSystem.waitForAgentStopped(helper.id);
  } else {
    await agentSystem.killAgent(helper.id, helperPath, helper.orchestrator, 'agent_tool', { by: caller.config.name, waitForExit: true });
  }
  if (agentSystem.isAgentRunning(helper.id)) {
    appLog('core:mcp', 'warn', 'sleep_helper: helper has not exited', { meta: { agentId, helperId: helper.id } });
    return jsonResult({
      helperId: helper.id, name: helper.name, status: 'stopping',
      note: 'It was told to stop but has not exited yet. Check list_helpers before waking it.',
    });
  }
  broadcastToAllWindows(IPC.AGENT.AGENT_SLEEPING, helper.id);
  appLog('core:mcp', 'info', 'sleep_helper: helper put to sleep', { meta: { agentId, helperId: helper.id } });
  return jsonResult({ helperId: helper.id, name: helper.name, status: 'sleeping' });
}

/** The wake result for a helper that is still exiting: nothing was sent and nothing started. */
function stillStopping(helper: DurableAgentConfig, message: string | undefined): McpToolResult {
  return jsonResult({
    helperId: helper.id, name: helper.name, status: 'stopping',
    ...(message && { messageDelivered: false }),
    note: 'It is still shutting down. Call wake_helper again once list_helpers shows it sleeping.',
  });
}

/** `rerouted` says whether the rest is there. */
export type HelperWakeRerouteOutcome = { rerouted: boolean; decisionId?: string } & Partial<AutoHelperWakeBeforeCommit>;

/**
 * Re-run Smart routing ("auto") when waking a sleeping Auto-routed helper.
 * Non-auto helpers short-circuit with `{ rerouted: false }`. Routing refusals
 * or errors are logged and fall back to the saved choice; never throws.
 */
export async function rerouteAutoHelperOnWake(options: {
  helperPath: string;
  helper: DurableAgentConfig;
  parentProjectPath: string;
  parent: DurableAgentConfig;
}): Promise<HelperWakeRerouteOutcome> {
  const { helperPath, helper, parentProjectPath, parent } = options;
  // A Scribe stays on its CLI: another one may have no read-only sandbox.
  if (helper.routing?.mode !== 'auto' || helper.scribe) return { rerouted: false };

  const targetProjectPath = helper.targetProjectPath ?? helperPath;
  const result = await evaluateAutoHelperWake({
    helper,
    projectPath: targetProjectPath,
    readAuto: () => autoStateFor(parentProjectPath, targetProjectPath, parent),
    getLoad: () => currentHelperLoad(parentProjectPath, { excludeHelperId: helper.id }),
    withLock: withStartLock,
    orchestratorCli: parent.orchestrator ?? agentRegistry.get(parent.id)?.orchestrator,
    beforeCommit: async (next) => {
      // Re-read under withStartLock so concurrent wakes or mid-probe Settings edits cannot be clobbered.
      const latest = await agentConfig.getDurableConfig(helperPath, helper.id, { forLaunch: true });
      const matchesSnapshot = (row: Readonly<DurableAgentConfig>) => !isDisposedAgent(row) && row.parentAgentId === parent.id
        && row.routing?.mode === 'auto' && helperLaunchFingerprint(row) === helperLaunchFingerprint(helper);
      const stale = (step: string) => ({
        ok: false as const, reason: 'stale_helper_state', detail: `Helper state changed while wake re-routing was being ${step}.`,
      });
      if (!latest || agentSystem.isAgentRunning(helper.id) || !matchesSnapshot(latest)) return stale('prepared');
      const parentPolicy = agentRegistry.get(parent.id)?.launchCap;
      if (next.cliChanged && (hasExecutionPolicy(latest) || (parentPolicy && hasExecutionPolicy(parentPolicy)))) {
        try {
          const launch = await resolveLaunchFor(parentProjectPath, parent.id, next.provider, effectiveHelperRequestedAccess(latest));
          assertExecutionPolicy(next.provider, 'chat', helperExecutionPolicy(latest, parentPolicy, launch.access));
        } catch (err) {
          // telemetry-exempt: returned as fallback reason and logged by rerouteAutoHelperOnWake
          return { ok: false, reason: 'execution_policy_incompatible', detail: errorText(err) };
        }
      }
      const sameParentPolicy = () => {
        if (!next.cliChanged) return true;
        const currentParentPolicy = agentRegistry.get(parent.id)?.launchCap;
        return currentParentPolicy?.sandbox === parentPolicy?.sandbox
          && currentParentPolicy?.approvalPolicy === parentPolicy?.approvalPolicy
          && currentParentPolicy?.access === parentPolicy?.access
          && currentParentPolicy?.freeAgentMode === parentPolicy?.freeAgentMode
          && currentParentPolicy?.permissionMode === parentPolicy?.permissionMode;
      };
      const committed = await agentConfig.setHelperStartFields(helperPath, helper.id, {
        reroute: {
          orchestrator: next.provider,
          model: next.model ?? null,
          effort: next.effort ?? null,
          routing: next.routing,
        },
        guard: {
          parentAgentId: parent.id,
          match: (row) => !agentSystem.isAgentRunning(helper.id) && matchesSnapshot(row) && sameParentPolicy(),
        },
      });
      return committed === false ? stale('committed') : { ok: true };
    },
  });

  if (result.action === 'rerouted') {
    const { action: _action, decision, ...next } = result;
    if (decision) {
      recordHelperDecision({ ...decision, helperId: helper.id });
      captureHelperEval((store) => store.reroute(helper.id, decision));
    }
    helperRouted(result.routing);
    // A prompt soon after this wake tells the parent at once (#5235).
    if (result.cliChanged && helper.orchestrator) {
      noteRerouteOnWake(helper.id, { from: helper.orchestrator, to: result.provider, decidedAt: result.routing.decidedAt, at: Date.now() });
    }
    appLog('core:mcp', 'info', 'Auto helper re-routed on wake', {
      meta: {
        helperId: helper.id,
        fromProvider: helper.orchestrator ?? null,
        toProvider: result.provider,
        cliChanged: result.cliChanged,
        reason: result.routing.reason,
      },
    });
    return { rerouted: true, ...next, decisionId: decision?.decisionId };
  }

  if (result.action === 'fallback') {
    appLog('core:mcp', 'warn', 'Auto helper wake re-routing failed; falling back to saved choice', {
      meta: {
        helperId: helper.id,
        provider: helper.orchestrator ?? null,
        reason: result.reason,
        ...(result.detail && { detail: result.detail }),
      },
    });
  }
  return { rerouted: false };
}

/** Settle a wake-time Auto reroute reservation and record its launch outcome. */
export async function settleAutoHelperWake(options: {
  decisionId?: string;
  helperId: string;
  provider?: string;
  result: HelperSpawnResult;
  error?: unknown;
}): Promise<void> {
  const { decisionId, helperId, provider, result, error } = options;
  let cooldownKind: ReturnType<typeof classifyStartFailure> | undefined;
  if (result === 'spawn_failed' && error !== undefined && provider) {
    cooldownKind = classifyStartFailure(error);
    await noteProviderFailure(provider, cooldownKind);
  }
  if (decisionId) {
    settleAutoDecision(decisionId, result);
    recordHelperSpawnResult({ decisionId, helperId, result, ...(cooldownKind && { cooldownKind }) });
  }
}

/**
 * Non-blocking advisory warning when waking (or messaging via `wake_helper`) a
 * non-Auto helper whose saved CLI/model is not re-evaluated by Smart routing
 * and/or whose pinned provider/model has a cached quota or cooldown warning.
 * Auto-routed helpers and Scribes (which intentionally stay on their CLI) emit
 * no stale-pin warning. Never throws or probes a CLI.
 */
async function nonAutoWakeWarning(options: {
  helper: DurableAgentConfig;
  helperPath: string;
  provider: string | undefined;
  parentProjectPath: string;
  parent: DurableAgentConfig;
}): Promise<{ warning: string; quotaWarning?: string } | undefined> {
  const { helper, helperPath, provider, parentProjectPath, parent } = options;
  if (helper.routing?.mode === 'auto' || helper.scribe) return undefined;
  const targetProjectPath = helper.targetProjectPath ?? helperPath;
  const [auto, quota] = await Promise.all([
    autoStateFor(parentProjectPath, targetProjectPath, parent).catch((): null => null),
    provider ? providerStartWarning(provider, helper.model) : Promise.resolve(undefined),
  ]);
  const messages: string[] = [];
  if (auto?.effective) {
    const pinKind = helper.routing?.mode === 'explicit'
      ? 'explicit pin'
      : helper.routing?.mode === 'preset'
        ? 'preset pin'
        : 'saved pin';
    const target = provider
      ? (helper.model ? `${provider}/${helper.model}` : provider)
      : (helper.model ?? 'default CLI');
    messages.push(
      `${helper.name} kept its ${pinKind} (${target}) without Smart routing re-evaluation; `
        + 'Smart routing is enabled, so start a fresh provider: "auto" helper for new tasks.',
    );
  }
  if (quota) messages.push(quota.message);
  if (messages.length === 0) return undefined;
  return {
    warning: messages.join(' '),
    ...(quota && { quotaWarning: quota.message }),
  };
}

async function wakeHelper(agentId: string, args: Record<string, unknown>): Promise<McpToolResult> {
  const ref = requireText(args, 'helper');
  const message = optionalText(args, 'message');
  const caller = await resolveCaller(agentId, true);
  const found = await resolveOwnHelper(caller, ref);
  const helperPath = found.projectPath;
  let helper = await agentConfig.getDurableConfig(helperPath, found.config.id, { forLaunch: true });
  if (!helper) throw new HelperToolError('The helper is no longer available.');
  if (agentSystem.isAgentStopping(helper.id)) {
    // Asleep in a moment: wait for the exit, then wake it for real, so the
    // message goes to a new session instead of the one that is exiting.
    if (!(await agentSystem.waitForAgentStopped(helper.id))) return stillStopping(helper, message);
    // Re-read: the exit just saved the session id the wake resumes.
    const latest = await resolveOwnHelper(caller, helper.id);
    helper = await agentConfig.getDurableConfig(latest.projectPath, latest.config.id, { forLaunch: true });
    if (!helper) throw new HelperToolError('The helper is no longer available.');
  }
  if (helper.creation) {
    throw new HelperToolError(helper.creation.state === 'creating'
      ? `${helper.name} is still being created. You will get a message when it has started.`
      : `${helper.name} failed to create earlier (${helper.creation.reason ?? 'unknown reason'}). Nothing was retried. Dispose this helper with dispose_helper, then call start_helper again.`);
  }
  if (isHelperSpawning(helper.id)) {
    return jsonResult({
      helperId: helper.id, name: helper.name, status: 'starting',
      ...(message && { messageDelivered: false, note: 'It is still starting; send the message once it is running.' }),
    });
  }
  const callerSender = { agentId, name: caller.config.name };
  if (agentSystem.isAgentRunning(helper.id)) {
    // A sleep that began while the helper was re-read.
    if (agentSystem.isAgentStopping(helper.id)) return stillStopping(helper, message);
    const delivery = message ? await deliverNow(helper.id, `[FROM:${caller.config.name}] ${message}`, [{ sender: callerSender, text: message }]) : undefined;
    if (delivery === 'stopping') return stillStopping(helper, message);
    const delivered = delivery === 'delivered';
    const wakeWarning = await nonAutoWakeWarning({
      helper,
      helperPath,
      provider: helper.orchestrator ?? caller.config.orchestrator,
      parentProjectPath: caller.projectPath,
      parent: caller.config,
    });
    return jsonResult({
      helperId: helper.id,
      name: helper.name,
      status: 'already_running',
      ...(message && { messageDelivered: delivered }),
      ...wakeWarning,
    });
  }

  // Claimed before anything is awaited, so a parallel wake (or a start) can't spawn it too.
  markHelperSpawning(helper.id, helper.parentAgentId ?? agentId);
  captureHelperEval((store) => store.wake(helper.id));
  spawnFailures.delete(helper.id);
  const fromCaller = message ? `[FROM:${caller.config.name}] ${message}` : undefined;
  // A task start_helper never got to deliver goes first (#2227 restart recovery).
  const mission = helper.pendingTask
    ? [helperMission(caller.config.name, helper.pendingTask), fromCaller].filter(Boolean).join('\n\n')
    : fromCaller;
  const missionText = [helper.pendingTask, message].filter(Boolean).join('\n\n');
  let reroute: HelperWakeRerouteOutcome = { rerouted: false };
  let provider = helper.orchestrator ?? caller.config.orchestrator;
  let resume: boolean;
  let helperToRun: DurableAgentConfig;
  let launch: HelperLaunch;
  let spawnOutcome: agentSystem.SpawnOutcome | undefined;
  let actualLaunch: LaunchAccess | undefined;
  let taskTaken = false;
  let wakeResult: HelperSpawnResult = 'spawn_failed';
  let wakeError: unknown;
  const refusal = (row: DurableAgentConfig | null): string | null => {
    if (!row) return 'The helper is no longer available.';
    if (isDisposedAgent(row)) return `${row.name} was disposed and cannot be woken.`;
    return row.parentAgentId === agentId ? null : `${row.name} is no longer your helper.`;
  };
  try {
    reroute = await rerouteAutoHelperOnWake({
      helperPath,
      helper,
      parentProjectPath: caller.projectPath,
      parent: caller.config,
    });
    provider = reroute.provider ?? provider;
    // Re-read and revalidate across reroute/persist/launch resolution without
    // falling back to stale snapshots on deletion, disposal, reparenting, or
    // concurrent human edits to parent, sandbox, approvalPolicy, model, effort,
    // CLI, or access (#5260).
    const settled = await settleLaunch(caller, { path: helperPath, id: helper.id }, refusal, `${helper.name}'s settings changed while waking; try again.`);
    if ('refused' in settled) throw new HelperToolError(settled.refused);
    ({ config: helperToRun, launch } = settled);
    // A session belongs to one CLI.
    resume = !!helper.lastSessionId && !reroute.cliChanged && settled.provider === provider;
    provider = settled.provider;
    if (helper.pendingTask) {
      // Atomically clear pendingTask under withAgentActivity only if ownership,
      // task, and launch-deciding fields still match (#5260).
      const cleared = await agentConfig.setHelperStartFields(helperPath, helper.id, {
        pendingTask: null,
        guard: {
          parentAgentId: agentId,
          expectedPendingTask: helper.pendingTask,
          match: (row) => helperLaunchFingerprint(row) === settled.fingerprint,
        },
      });
      if (cleared === false) {
        throw new HelperToolError(`${helper.name}'s ownership, pending task, or settings changed while waking; try again.`);
      }
      taskTaken = true;
    }
    broadcastToAllWindows(IPC.AGENT.AGENT_WAKING, helper.id);
    const pendingInputs = helper.pendingTask ? savedLocalWorkInputs(agentId, helper.id, helper.id, helperMission(caller.config.name, helper.pendingTask)) : [];
    const currentInputs = hasFederationInputScope() ? captureFederationInputs() : localCallInputs();
    const wake = () => agentSystem.spawnAgent({
      agentId: helper.id,
      projectPath: helperPath,
      cwd: helperToRun.worktreePath || helperPath,
      kind: 'durable',
      model: helperToRun.model,
      ...(helperToRun.effort && { effort: helperToRun.effort }),
      ...(mission && { mission, missionRouted: [{ sender: callerSender, text: missionText }] }),
      orchestrator: provider,
      freeAgentMode: launch.freeAgentMode,
      permissionMode: launch.permissionMode,
      access: launch.access,
      resume,
      ...(resume && { sessionId: helper.lastSessionId }),
      helperRoutingResolved: true,
      unattended: true,
      onOutcome: (o) => { spawnOutcome = o; },
      onLaunchAccess: (a) => { actualLaunch = a; },
    });
    if (pendingInputs.length) {
      const inputs = await bindLocalCausalInputs(agentId, helper.id, helper.id, mission, [...pendingInputs, ...currentInputs]);
      await withFederationInputs(inputs, wake);
    }
    else await wake();
    if (spawnOutcome?.runtime === 'not_started') {
      throw new Error(spawnOutcome.failure ?? `${helper.name} did not start.`);
    }
    wakeResult = 'started';
  } catch (err) {
    wakeError = err;
    const reason = errorText(err);
    if (taskTaken && helper.pendingTask) await restoreTask(helperPath, helper.id, agentId, helper.pendingTask);
    spawnFailures.set(helper.id, reason);
    broadcastToAllWindows(IPC.AGENT.AGENT_WAKE_FAILED, helper.id, reason);
    throw new HelperToolError(`Could not wake ${helper.name}: ${reason}`);
  } finally {
    clearHelperSpawning(helper.id);
    captureHelperEval((store) => store.spawn(helper.id, wakeResult));
    if (reroute.decisionId) {
      await settleAutoHelperWake({
        decisionId: reroute.decisionId,
        helperId: helper.id,
        provider,
        result: wakeResult,
        error: wakeError,
      });
    }
  }
  if (!reroute.rerouted) {
    // A wake that keeps the helper's existing choice reuses its earlier decision.
    recordHelperReuse({ helperId: helper.id, kind: resume ? 'resume' : 'wake' });
  }
  const wakeWarning = await nonAutoWakeWarning({
    helper: helperToRun,
    helperPath,
    provider,
    parentProjectPath: caller.projectPath,
    parent: caller.config,
  });
  const access = launchedAccess(provider, actualLaunch, launch.level);
  appLog('core:mcp', 'info', 'wake_helper: helper woken', {
    meta: {
      agentId,
      helperId: helper.id,
      resume,
      ...access,
      rerouted: reroute.rerouted,
    },
  });
  return jsonResult({
    helperId: helper.id,
    name: helper.name,
    status: 'running',
    resumed: resume,
    ...access,
    ...(helper.pendingTask && { taskDelivered: true }),
    ...(reroute.rerouted && {
      rerouted: true,
      provider,
      ...(helperToRun.model && { model: helperToRun.model }),
      ...(helperToRun.effort && { effort: helperToRun.effort }),
      ...(reroute.routing && { routing: reroute.routing }),
    }),
    ...wakeWarning,
  });
}

// ── message_parent ───────────────────────────────────────────────────────

async function messageParent(agentId: string, args: Record<string, unknown>): Promise<McpToolResult> {
  // `message` is what send_message and wake_helper call it; take it too (#2366).
  const text = optionalText(args, 'text') ?? optionalText(args, 'message');
  if (!text) throw new McpArgError('Missing required argument: text (the message for your parent).');
  const registration = agentRegistry.get(agentId);
  const self = registration ? await agentConfig.getDurableConfig(registration.projectPath, agentId) : null;
  if (!registration || !self?.parentAgentId) {
    throw new HelperToolError('message_parent is only for helper agents, and you have no parent agent.');
  }
  // The parent may be in another project (#2511). One that is gone, or can't use
  // Clubhouse tools, hands over to its own owner, and the Dispatcher at the top.
  const owner = await resolveFrom(registration.projectPath, self);
  if (!owner) throw new HelperToolError('Your parent agent no longer exists, and the Dispatcher is off, so nobody can take the message.');
  // Batched with the owner's other helper updates (#2414); kept for its next wake while it sleeps.
  const delivery = await deliverToOwner(owner.ownerId, {
    kind: 'message', text: `[FROM HELPER:${self.name} (${self.id})] ${text}`,
    routed: [{ sender: { agentId: self.id, name: self.name }, text }], helperId: self.id, helperName: self.name,
  });
  if (delivery !== 'delivered') {
    const waiting = waitsForAnswer(owner.ownerId);
    appLog('core:mcp', 'info', 'message_parent: kept for the owner', { meta: { agentId, ownerId: owner.ownerId, waiting, length: text.length } });
    if (waiting) return textResult(`${owner.ownerName} is waiting for an answer in its terminal. Your message is kept and reaches it when its current turn ends or its next one starts. Don't send it again.`);
    // One that is shutting down still runs, but refused the message: it gets it on its next wake.
    if (delivery !== 'queued' && getAgentRuntime(owner.ownerId)?.isRunning()) {
      return textResult(delivery === 'unconfirmed'
        ? `${owner.ownerName} is running, but Clubhouse couldn't confirm that your message arrived. It is kept and sent again when its current turn ends or its next one starts. Don't send it again.`
        : `${owner.ownerName} is running, but your message wasn't delivered. It is kept and goes to it when its current turn ends or its next one starts. Don't send it again.`);
    }
    return textResult(`${owner.ownerName} is asleep. Your message waits and reaches it when it wakes.`);
  }
  appLog('core:mcp', 'info', 'message_parent: delivered', { meta: { agentId, parentId: owner.ownerId, length: text.length } });
  return textResult(`Message sent to ${owner.ownerName}.`);
}

// ── list_projects (#2515) ────────────────────────────────────────────────

/** One local project's entry: what start_helper's `project` can name. Helpers take no persona (#2901), so none are listed. */
async function describeProject(project: Project, homePath: string, homeGit: string | null): Promise<Record<string, unknown>> {
  const [yours, git, defaultBranch] = await Promise.all([
    agentConfig.isSameProject(project.path, homePath),
    findGitCommonDir(project.path),
    getDefaultBranch(project.path).catch((): null => null),
  ]);
  return {
    name: projectName(project),
    path: project.path,
    defaultBranch,
    ...(yours && { yours: true }),
    ...(!yours && !git && { notGit: true }),
    ...(!yours && git && homeGit && samePath(git, homeGit) && { sameRepository: true }),
  };
}

const LIST_PROJECTS_GRANT = { actions: ['project.read'], target: 'all_projects' } as const;

async function listProjects(agentId: string, args: Record<string, unknown>): Promise<McpToolResult> {
  if (args.machine !== undefined) {
    if (typeof args.machine !== 'string' || !args.machine.trim()) throw new HelperToolError('Name a paired Annex Network computer.');
    const original = agentRegistry.get(agentId), nonce = original?.nonce, projectPath = original?.projectPath;
    const stableArgs = structuredClone(args), grantRevision = getAgentGrantRevision(agentId);
    const authorize = () => agentRegistry.get(agentId) === original && original?.nonce === nonce && original?.projectPath === projectPath
      && getAgentGrantRevision(agentId) === grantRevision && mcpCallAccess(agentId, projectPath) === 'open' && getScopedToolList(agentId).some(tool => tool.name === 'list_projects')
      && callGrantIsApproved(agentId, 'list_projects', stableArgs, checkToolGrant(agentId, LIST_PROJECTS_GRANT, stableArgs),
        grantApprovalContext(agentId, 'list_projects', stableArgs, LIST_PROJECTS_GRANT, new Map()));
    if (args.operationId !== undefined || args.requestId !== undefined) {
      if (typeof args.operationId !== 'string' || typeof args.requestId !== 'string'
        || !/^[A-Za-z0-9_-]{1,128}$/.test(args.operationId) || !/^[A-Za-z0-9_-]{1,128}$/.test(args.requestId)) throw new HelperToolError('Use both opaque IDs from the original pending read.');
      return forwardProjectRead(agentId, args.machine, authorize, { operationId: args.operationId, requestId: args.requestId });
    }
    return forwardProjectRead(agentId, args.machine, authorize);
  }
  if (args.operationId !== undefined || args.requestId !== undefined) throw new HelperToolError('A remote read follow-up requires its original computer.');
  const caller = await resolveCaller(agentId);
  const [projects, homeGit] = await Promise.all([projectStore.list(), findGitCommonDir(caller.projectPath)]);
  const local = await Promise.all(projects.map((p) => describeProject(p, caller.projectPath, homeGit)));
  // The Dispatcher also sees each other computer's projects, from its last snapshot and labelled with its age
  // (#4011, #3961). Not for a read run for another computer: that returns only this computer's own.
  const computers = isDispatcherAgent(agentId) || isDispatcherChatAgent(agentId) ? cachedComputers() : [];
  if (!computers.length || currentRemoteCaller()) return jsonResult({ projects: local });
  return jsonResult({
    projects: local,
    other_computers: computers.map(({ machine, freshness, data }) => ({
      machine, ...freshness,
      projects: data ? (data.projects as unknown[]).flatMap((value) => {
        const p = value as { id?: unknown; name?: unknown; displayName?: unknown; path?: unknown } | null;
        return p && typeof p.id === 'string' ? [{ id: p.id, name: typeof p.displayName === 'string' && p.displayName ? p.displayName : typeof p.name === 'string' ? p.name : p.id, ...(typeof p.path === 'string' && { path: p.path }) }] : [];
      }) : null,
    })),
  });
}

// ── Registration ─────────────────────────────────────────────────────────

function helperTool(
  name: string,
  definition: Parameters<typeof registerGlobalTool>[1],
  run: (agentId: string, args: Record<string, unknown>) => Promise<McpToolResult>,
  access: Parameters<typeof registerGlobalTool>[3],
): void {
  registerGlobalTool(name, definition, (agentId, args) => guarded(name, agentId, () => run(agentId, args)), access);
}

export function registerHelperTools(): void {
  helperTool('start_helper', {
    description:
      'Start a helper agent of your own, in its own worktree, and give it a task. Returns at once ' +
      'with the helper id in the "starting" state: making the worktree can take up to a minute. ' +
      'You get a message when the helper has started its task, or why it failed. The helper can ' +
      'reply with message_parent, and you can message it over the connection Clubhouse adds between you. ' +
      'If you have call_wire_tool, your tool list is fixed at session start, so reach that connection with it, using the helper id. ' +
      'With difficulty, Clubhouse picks a model and effort for the helper\'s CLI from the user\'s helper presets. Anything you name wins, and "routing" in the result says what was used and why. ' +
      'When Smart routing is on, default to provider "auto" with difficulty; it picks the CLI and re-evaluates on wake if Smart routing conditions change. Name a CLI, model or effort only when the user asked for it, or for a deliberate user-requested case such as a security review. The task needing it alone is not a reason. If Auto is refused because Smart routing is off, start again with just the difficulty. ' +
      'Its access is never more than yours. If you are set to ask the user before starting helpers, ' +
      'it returns "needs_approval" with a requestId instead, and you get a message when the user ' +
      'approves or declines. With project, the helper is created in another Clubhouse project ' +
      '(see list_projects); that needs cross-project helpers turned on for you. ' +
      'Templates replace personas: every helper is built from a template ' +
      '(the one you name, else your helper template, which is the default helper template unless the person set one for you), with parts added or removed for it only, and persona is ignored. ' +
      'Naming a template or changing parts needs the person to let orchestrators choose helper templates; otherwise every helper gets your helper template. ' +
      'Helpers you start are one-and-done per task: once a helper\'s work is verified (nothing uncommitted or unpushed, and merged or pushed), record it with hand_off and dispose of it immediately with dispose_helper so idle helpers do not pile up. Never repurpose a completed helper for unrelated tasks (exceptions: direct same-task follow-ups or explicit user-requested persistent roles). Do not dispose of helpers that still hold unique work in progress, unlanded completed source, or a user-preserved named identity or custom setup.',
    inputSchema: objectSchema({
      name: stringField('The helper\'s name (also its default folder).'),
      task: stringField('The task, sent as the helper\'s first message.'),
      persona: stringField('Ignored: templates replace personas, so use template.'),
      template: stringField(`${NEEDS_MANAGED} The template to build the helper from (list_agent_templates). Leave out for your helper template (the default helper template unless the person set one for you).`),
      addParts: stringListField(`${NEEDS_MANAGED} Agent part ids (list_agent_parts) to add for this helper only.`),
      removeParts: stringListField(`${NEEDS_MANAGED} Agent part ids from the template to leave out for this helper only. To swap a part, remove one and add another. The Clubhouse MCP part can't be removed.`),
      provider: stringField('Optional CLI id for the helper, for example claude-code, codex-cli or copilot-cli. Defaults to yours when omitted. When Smart routing is on for you, default to "auto" with difficulty. Name a CLI, model or effort only when the user asked for it, or for a deliberate user-requested case such as a security review. The task needing it alone is not a reason. Smart routing picks among eligible providers and plan-limit pools (such as Claude Code, Codex, and Antigravity), favoring the pool with more remaining plan headroom. This balances plan use, not cost. Copilot is a last resort if allowed in Settings. Its quota is unknown, and it never outranks another eligible CLI, even one with low or temporarily unreadable quota. It refuses if Smart routing is off.'),
      cli: stringField('The older name for provider, and it still works. Pass one of them. If both are given they must match.'),
      model: stringField('Optional model for the helper: an id from list_models for the helper\'s CLI (or an alias that CLI accepts). ' +
        'Refused if the CLI\'s live list doesn\'t have it; only warned if Clubhouse fell back to a list that may be stale.'),
      effort: stringField('Optional reasoning effort, kept for every start and wake: one of the model\'s "efforts" from list_models. Defaults to what the CLI picks. ' +
        'Antigravity accepts low, medium, high, xhigh or max even when per-model effort metadata is absent; advertised model-specific levels still apply. ' +
        'Checked like model. A later change to the helper\'s model or CLI clears it.'),
      taskProfile: enumField([...HELPER_TASK_PROFILES], 'Optional explicit task category for local helper records. Never inferred from task text; omitted means unspecified.'),
      difficulty: enumField([...HELPER_DIFFICULTIES], 'Optional: how demanding the task is, so the model and effort come from the presets for the helper\'s CLI. It never changes the CLI. ' +
        'easy: mechanical, well specified, easy to check. medium: normal feature or bug work in a known area with clear acceptance. ' +
        'hard: ambiguous, cross-cutting, concurrency, security or data-loss risk, or a mistake that is costly to catch.'),
      access: enumField(['same', ...FIVE_LEVELS, ...ACCESS_LEVELS], 'Access level: same (default), or a lower one: plan, ask, auto_edit, auto or full_access (standard, auto and bypass still work). A level above yours is refused.'),
      branchFrom: stringField('Optional branch or commit the helper\'s branch starts from. Defaults to HEAD.'),
      folder: stringField('Optional folder name under .clubhouse/agents/. Defaults to the name.'),
      project: stringField('Optional project name or path from list_projects, to start the helper in another project. ' +
        'Defaults to yours. A project in the same git repository as yours is refused.'),
    }, ['name', 'task']),
  }, startHelper,
    // Choosing its template, parts or access gives the helper what agent.grant covers (#3000).
    { group: 'orchestration', grant: [{ actions: ['agent.create'], target: 'project_arg', askHandledByTool: true, from: { args: ['project'], missing: 'caller' } }, { actions: ['agent.grant'], target: 'project_arg', ifArgs: ['template', 'addParts', 'removeParts', 'access'] }] },
  );

  helperTool('list_helpers', {
    description:
      'List your helpers in every project: project, status (creating, starting, running, idle, waiting, stopping, ' +
      'sleeping or failed), the model and effort set for it (none means its CLI picks), how a start decided them ("routing"), branch, worktree, commits ahead of and behind its remote branch, uncommitted files, ' +
      'last commit and last activity.',
    inputSchema: objectSchema({}),
  }, listOwnHelpers, { group: 'orchestration', grant: { actions: ['agent.read'], target: 'my_helpers' } });

  helperTool('sleep_helper', {
    description:
      'Put one of your helpers to sleep to pause an active task. Returns once it has stopped. Its worktree and session stay; wake_helper resumes it. ' +
      'Do not park completed helpers for reuse on unrelated tasks — call hand_off and dispose_helper once a task finishes.',
    inputSchema: objectSchema({ helper: stringField('The helper\'s id or name.') }, ['helper']),
  }, sleepHelper, { group: 'orchestration', grant: { actions: ['agent.sleep'], target: 'my_helpers' } });

  helperTool('wake_helper', {
    description:
      'Wake one of your sleeping helpers for a direct follow-up on the same task/branch/PR (or an explicit user-requested persistent role), resuming its last session (or starting a fresh session if an Auto-routed helper switches CLI), optionally with a message. ' +
      'A running helper just gets the message. Do not repurpose completed helpers for unrelated tasks — start a fresh helper with provider "auto" instead. ' +
      'Non-Auto (explicit or preset-pinned) helpers keep their saved CLI/model without Smart routing re-evaluation.',
    inputSchema: objectSchema({
      helper: stringField('The helper\'s id or name.'),
      message: stringField('Optional message for the helper.'),
    }, ['helper']),
  }, wakeHelper, { group: 'orchestration', grant: [{ actions: ['agent.wake'], target: 'my_helpers' }, { actions: ['agent.message'], target: 'my_helpers', ifArgs: ['message'] }] });

  helperTool('list_projects', {
    description:
      'List registered Clubhouse projects (name, path, default branch). Omit machine for this computer; name a paired computer for its authorized catalog, labelled by computer and observation time, even when its Dispatcher is off. Hidden rows are counted without names or paths. Recipient Ask returns opaque operationId/requestId/expiry; only after a human answer, explicitly repeat with those exact IDs and the original computer’s full fingerprint (aliases are not accepted for follow-up). Uncertain outcomes never auto-retry. ' +
      'Local helper markers say which can take a helper from you: your own project is marked "yours"; ' +
      'projects marked "sameRepository" (the same git repository as yours) or "notGit" can\'t take a helper from you.',
    inputSchema: objectSchema({ machine: stringField('Paired computer name or full fingerprint. Omit for this computer; an invalid or unavailable remote never falls back locally.'), operationId: stringField('Original opaque pending read operation; only for explicit follow-up.'), requestId: stringField('Original recipient approval request; requires operationId and machine.') }),
  }, listProjects,
    // The Dispatcher (#2536) gets it too; it is in no project, so nothing is "yours". Its chat (#3913)
    // reads it so a project with no agents is still found; project.read only, names, paths and branches.
    { group: ['crossProject', 'dispatcher', 'dispatcherChat'], grant: LIST_PROJECTS_GRANT,
      preGrantRefusal: (args, caller) => {
        if (args.operationId === undefined && args.requestId === undefined) return;
        try {
          if (typeof args.machine === 'string' && typeof args.operationId === 'string' && typeof args.requestId === 'string'
            && canContinueProjectRead(caller, args.machine, { operationId: args.operationId, requestId: args.requestId })) return;
        } catch { /* telemetry-exempt: unreadable original admission refuses without a prompt or lookup. */ }
        return { refuse: true, code: 'read_unavailable', message: 'The original read handle is unavailable. No read or approval was requested.' };
      },
    },
  );

  helperTool('message_parent', {
    description:
      'For helper agents: send a message to the agent that started you (your parent), such as ' +
      'progress, a question or your result. Agents without a parent get an error.',
    inputSchema: objectSchema({
      text: stringField('The message.'),
      message: stringField('Same as text, for callers that use that name.'),
    }),
  }, messageParent, { grant: { actions: ['agent.message'], target: 'parent' } });
}

/** For testing: wait for every background start, then forget the start state. */
export async function _settleHelperStartsForTesting(): Promise<void> {
  while (inflight.size > 0) await Promise.all([...inflight]);
}

export function _resetHelperToolsForTesting(): void {
  unwatchStartRequests?.();
  resetHelperSpawning();
  spawnFailures.clear();
  highWaterActivity.clear();
  inflight.clear();
  startQueue = serialQueue();
  lastApprovalNotice.clear();
  heldCausalInputs.clear();
  heldBindings.clear();
  _resetHelperDeliveryForTesting();
}
