import { onLocalQueueTransition } from '../message-queue-events';
import { postNotice } from '../one-time-notices';
import { withoutGroupWriteScope } from '../group-project-write-authority';
import { readSelectedActionRelationshipPage, unavailableActionRelationshipPage, type SelectedActionPageOptions } from './selected-details-page';
import { projectActionDetails } from './details-read';
import { LogRedactor } from '../../../shared/log-redaction';
import { createHash, randomUUID } from 'crypto';
import type { HumanActionChange, RemoteActionView, RemoteActionsCatalog } from '../../../shared/remote-actions';
import { AnnexActionsError } from '../annex-actions';
import { getAllProviders } from '../../orchestrators/registry';
/**
 * Actions service (#2918): the engine wired to the app. Runs in the main
 * process whenever the app is open, with or without a window or project.
 *
 * Callers: the IPC handlers (Settings > Actions, as the person), and the
 * Clubhouse MCP tools (as an agent or the Dispatcher). Clubhouse's own
 * actions (owner 'app') never appear in lists or history.
 */

import * as path from 'path';
import { uptime } from 'os';
import { app, BrowserWindow, powerMonitor } from 'electron';
import {
  ActionError,
  assertActionInput,
  subscriptionStep,
  summarizeActionUsage,
  type Action,
  type ActionInput,
  type ActionNames,
  type ActionNotice,
  type ActionOwner,
  type ActionRun,
  type ActionView,
  type ActionOwnerUsage,
  type EventTrigger,
  type ValidActionInput,
} from '../../../shared/actions';
import { IPC } from '../../../shared/ipc-channels';
import type { Project } from '../../../shared/types';
import type { ChatEvent, MessageDelivery } from '../../../shared/chat';
import { CHAT_CONTRACT_VERSION } from '../../../shared/chat';
import { pendingOf, readRuntimeSessionFold } from '../../../shared/chat/session-folds';
import { summarizePendingQuestions, summarizePendingPermissions } from '../agent-runtime/pending-interaction-summary';
import { broadcastToAllWindows } from '../../util/ipc-broadcast';
import { isAgentRunning } from '../agent-system';
import { currentAgentChain, isHookWaiting, onAppEvent, publishAppEvent } from '../app-event-bus';
import { getAgentRuntime } from '../agent-runtime';
import { lastSleepReason } from '../agent-runtime/last-sleep-reason';
import { onProviderQuotaSignal, peekQuotaWindows } from '../provider-quota';
import { QUOTA_STALE_MS } from '../../../shared/helper-routing';
import { listPendingForAgent } from '../annex-permission-queue';
import { knownAgent, knownAgents } from '../app-event-sources';
import { bindingManager } from '../clubhouse-mcp/binding-manager';
import { persistedBindingsRestored } from '../persisted-bindings';
import { parseAgentAddress } from '../../../shared/agent-address';
import { canonicalActionReference, remoteActionAgent, remoteActionState, remoteSnapshotReady, remoteActionConnected, remoteSourceRefusal, subscribeRemoteActionEvents, remoteMessageRefusal, sendRemoteActionMessage, currentRemoteReceipt } from './remote-targets';
import { localConnectionWakeOn } from '../connection-grants-store';
import { isCrossProjectEnabled, isOrchestrationEnabled, orchestrationControl } from '../clubhouse-mcp/orchestration-gate';
import { isDispatcherEnabled } from '../dispatcher/dispatcher-settings';
import { agentInputReadiness, durableAgentIn, sleepAgent, wakeWiredAgent } from '../clubhouse-mcp/tools/agent-lifecycle';
import { deliverToDispatcher, dispatcherInboxId } from '../clubhouse-mcp/tools/dispatcher-delivery';
import { clearDispatcherBackgroundWork, noteDispatcherBackgroundWork } from '../dispatcher/dispatcher-usage';
import { dispatcherDisplayName, getDispatcherAgentId, isDispatcherAgentId, isDispatcherIdentityAgentId, isDispatcherPath } from '../dispatcher/dispatcher-service';
import { isDispatcherHelpersPath } from '../dispatcher/dispatcher-paths';
import { isMcpCallerScribe } from '../clubhouse-mcp/mcp-call-gate';
import { appLog } from '../log-service';
import * as notificationService from '../notification-service';
import * as projectStore from '../project-store';
import { startActionQuickAgent } from './quick-routing';
import { createActionsStorage, createRunHistory, purgeStoredGroupProjectActions, storedGroupProjectActions } from './actions-store';
import { ActionsEngine, type EngineFacts, type EngineObservation } from './engine';
import { matchProjectRef } from './project-ref';
import { createGrantRights } from './rights';
import { grantsFromFacts } from '../agent-grants-service';
import { actionMessage, createStepRunner, guardedMessageOptions, type DispatcherStepDelivery } from './steps';
import { ActionPresence } from './presence';
import { devicePresenceOnline } from '../annex-device-presence';
import { listDevices } from '../annex-devices';
import { groupProjectRegistry } from '../group-project-registry';
import { groupProjectHost } from '../group-project-host';
import { groupProjectMay } from '../group-project-roles';
import { listenerSet } from '../../util/listener-set';

export { ActionError };


// ── Facts from caches ───────────────────────────────────────────────────────

let projects: Project[] = [];

async function refreshProjects(): Promise<void> {
  try {
    projects = await projectStore.list();
  } catch (err) {
    // telemetry-exempt: logged; the last list stays in use
    appLog('core:actions', 'warn', 'Could not read projects', { meta: { error: err instanceof Error ? err.message : String(err) } });
  }
}

function samePath(a: string, b: string): boolean {
  const norm = (p: string) => {
    const r = path.resolve(p);
    return process.platform === 'linux' ? r : r.toLowerCase();
  };
  return norm(a) === norm(b);
}

function projectById(id: string): Project | undefined {
  return projects.find((p) => p.id === id);
}

function projectIdForPath(projectPath: string): string | undefined {
  return projects.find((p) => samePath(p.path, projectPath))?.id;
}

function projectLabel(p: Project): string {
  return p.displayName || p.name;
}

function safeIsDispatcherHelpersPath(projectPath: string | undefined | null): boolean {
  try {
    return isDispatcherHelpersPath(projectPath);
  } catch {
    // telemetry-exempt: baseDir unavailable in isolated test environments without electron app.getPath
    return false;
  }
}

/**
 * GROUP_PROJECT_MEMBERSHIP_SOURCE_ID, the binding source of group-project members. Spelled out so
 * Actions don't load the membership service and everything it imports.
 */
const MEMBERSHIP_SOURCE_ID = 'group-project-membership';

const facts: EngineFacts & { parentOf(id: string): string | undefined; agentWorktree(id: string): string | undefined } = {
  quota: { windows: peekQuotaWindows, staleMs: QUOTA_STALE_MS },
  boardLatestActivity: async (id) => {
    const project = groupProjectRegistry.getSync(id);
    if (!project || !groupProjectHost.isThisMachine(project.host)) throw new Error('Group project is unavailable on this host.');
    const digest = await groupProjectHost.digest(id);
    const times = digest.map((topic) => Date.parse(topic.latestTimestamp)).filter(Number.isFinite);
    return times.length ? Math.max(...times) : null;
  },
  deviceOnline: devicePresenceOnline,
  canonicalAgentReference: canonicalActionReference,
  remoteMessageTarget: (id) => !!remoteActionAgent(id),
  remoteDelivery: (owner, receipt) => currentRemoteReceipt(owner, getDispatcherAgentId() ?? undefined, receipt),
  // The Dispatcher counts as an agent here, so its subscriptions can message it (#3042).
  agentExists: (id) => parseAgentAddress(id).machine ? !!remoteActionAgent(id) : !!knownAgent(id) || isDispatcherAgentId(id),
  isRunning: (id) => parseAgentAddress(id).machine ? remoteActionState(id)?.status === 'running' : isAgentRunning(id),
  remoteSnapshotReady,
  remoteSleeping: (id) => ['sleeping', 'error'].includes(remoteActionState(id)?.status ?? ''),
  remoteIdle: (id) => remoteActionState(id)?.status === 'running' && remoteActionState(id)?.detailed === 'idle',
  // Local queues and restart custody are in-memory. An absent runtime after app
  // relaunch is conclusive absence, so persisted waits must fail closed.
  isMessageStillQueued: (id, messageId) => {
    const runtime = getAgentRuntime(id);
    if (!runtime) return false;
    return runtime.hasQueuedMessage?.(messageId)
      ?? runtime.getPendingSnapshot?.()?.queuedMessages?.some((message) => message.messageId === messageId) ?? false;
  },
  sleepReason: (id) => isAgentRunning(id) ? undefined : lastSleepReason(id),
  isWaiting: (id) => {
    if (parseAgentAddress(id).machine) {
      const state = remoteActionState(id);
      return state?.status === 'running' && ['needs_permission', 'waiting_input'].includes(state.detailed ?? '');
    }
    const runtime = getAgentRuntime(id);
    // A question routed to a parent agent leaves the turn running: it isn't waiting on you.
    // A second request can still be held open after the first was answered.
    // An ended process waits on nobody, though a quick run's hooks and a held request can outlast it.
    if (runtime?.kind !== 'chat') return isAgentRunning(id) && (isHookWaiting(id) || listPendingForAgent(id).length > 0);
    const state = runtime.getState();
    return state === 'waiting_permission' || state === 'waiting_input';
  },
  pendingStallSummary: async (id) => {
    if (!facts.isWaiting?.(id)) return {};
    const runtime = getAgentRuntime(id);
    if (runtime?.kind === 'chat' && typeof runtime.readTranscript === 'function') {
      try {
        const { pending: requests } = await readRuntimeSessionFold(runtime);
        if (!facts.isWaiting?.(id) || getAgentRuntime(id) !== runtime) return {};
        const pending = pendingOf(requests);
        const current = runtime.getPendingSnapshot?.();
        return {
          pendingQuestion: summarizePendingQuestions(pending.pendingQuestions.filter((event) => current?.pendingQuestionIds.includes(event.data.requestId)))[0],
          pendingPermission: summarizePendingPermissions(pending.pendingPermissions.filter((event) => current?.pendingPermissionIds.includes(event.data.requestId)))[0],
        };
      } catch {
        // telemetry-exempt: still-waiting hook/queue or scrubbed bus data supplies the fallback.
      }
    }
    if (!facts.isWaiting?.(id)) return {};
    const queued = listPendingForAgent(id);
    if (!queued.length) return undefined;
    const permissions = queued.map((permission): Extract<ChatEvent, { type: 'permission_request' }> => ({
      v: CHAT_CONTRACT_VERSION, type: 'permission_request', agentId: id, sessionId: '', seq: 0, ts: permission.createdAt,
      data: {
        requestId: permission.requestId, title: permission.message || permission.toolName,
        toolName: permission.toolName, rawInput: permission.toolInput, reason: permission.reason, options: [],
      },
    }));
    return { pendingPermission: summarizePendingPermissions(permissions)[0] };
  },
  stallAdmission: (id) => {
    const runtime = getAgentRuntime(id);
    const session = runtime?.getSessionId?.();
    const requests = () => {
      if (runtime?.kind === 'chat') {
        const snapshot = runtime.getPendingSnapshot?.();
        return snapshot && (snapshot.pendingQuestionIds.length || snapshot.pendingPermissionIds.length)
          ? JSON.stringify([snapshot.pendingQuestionIds, snapshot.pendingPermissionIds]) : undefined;
      }
      return JSON.stringify(listPendingForAgent(id).map((permission) => permission.requestId));
    };
    const before = requests();
    // Unknown chat request identities fail closed. Transcript availability is independent
    // of this synchronous snapshot, so unavailable transcript reads still have a safe fallback.
    return () => getAgentRuntime(id) === runtime && runtime?.getSessionId?.() === session && before !== undefined && requests() === before;
  },
  agentName: (id) => parseAgentAddress(id).machine ? remoteActionAgent(id)?.name : isDispatcherAgentId(id) ? dispatcherDisplayName() : knownAgent(id)?.name,
  isQuickAgent: (id) => knownAgent(id)?.quick === true,
  agentProjectId: (id) => {
    const a = knownAgent(id);
    return a ? projectIdForPath(a.projectPath) : undefined;
  },
  agentsInProject: (projectId) => [...knownAgents().keys()].filter((id) => facts.agentProjectId(id) === projectId),
  projectName: (id) => {
    const p = projectById(id);
    return p ? projectLabel(p) : undefined;
  },
  projectIdForPath,
  repoOwner: (repoPath) => {
    for (const [agentId, a] of knownAgents()) {
      if (a.worktreePath && samePath(a.worktreePath, repoPath)) return { agentId, projectId: projectIdForPath(a.projectPath) };
    }
    return { projectId: projectIdForPath(repoPath) };
  },
  // Membership is the group-project binding, as for a group project's own rights and the events (#5627).
  // Bindings live in memory and are rebuilt after launch, so before the membership source's first
  // complete rebuild nobody reads as bound: membership is unknown then, and the wait runs.
  isGroupMember: (groupProjectId, memberAddress) => !persistedBindingsRestored(MEMBERSHIP_SOURCE_ID) ? undefined
    : bindingManager.getAllBindings()
      .some((binding) => binding.targetKind === 'group-project' && binding.targetId === groupProjectId && binding.agentId === memberAddress),
  // Refreshed before a project event reaches the engine, so it matches the event's list (#5627).
  projectExists: (id) => !!projectById(id),
  // Null when detached, not a repo, or git can't say: the engine then keeps the event's answer.
  // Loaded on first use, as in managed-agents, so the git service's listeners don't load with Actions.
  currentBranch: async (repoPath) => (await import('../git-service')).getCheckedOutBranch(repoPath),
  parentOf: (id) => knownAgent(id)?.parentAgentId,
  agentWorktree: (id) => knownAgent(id)?.worktreePath,
  dispatcherAgentId: () => getDispatcherAgentId() ?? undefined,
  isDispatcherOwnedAgent: (id) => {
    if (isMcpCallerScribe(id)) return true;
    const seen = new Set<string>();
    let current: string | undefined = id;
    while (current && !seen.has(current)) {
      seen.add(current);
      if (isDispatcherIdentityAgentId(current)) return true;
      const agent = knownAgent(current);
      if (agent?.controllerHelper === true || agent?.scribe === true) return true;
      if (isDispatcherPath(agent?.projectPath) || safeIsDispatcherHelpersPath(agent?.projectPath)) return true;
      current = agent?.parentAgentId;
    }
    return false;
  },
};

function parseToolResult(result: { content: Array<{ type: string; text?: string }>; isError?: boolean }): { ok: boolean; status?: string; messageDelivered?: boolean; text: string } {
  const text = result.content.map((c) => c.text ?? '').join(' ');
  let status: string | undefined;
  let messageDelivered: boolean | undefined;
  try {
    const parsed = JSON.parse(text) as { status?: unknown; messageDelivered?: unknown };
    if (typeof parsed.status === 'string') status = parsed.status;
    if (typeof parsed.messageDelivered === 'boolean') messageDelivered = parsed.messageDelivered;
  } catch {
    // telemetry-exempt: a plain-text result (an error) has no status
  }
  return { ok: !result.isError && status !== 'refused', ...(status && { status }), ...(messageDelivered !== undefined && { messageDelivered }), text };
}

// ── Engine ──────────────────────────────────────────────────────────────────

/**
 * A check one of Clubhouse's own actions runs before it messages the
 * Dispatcher (#3040): the text to send, or why nothing needs sending.
 */
export type AppActionGate = (ctx: { actionId: string; name: string }) => Promise<{ send: string } | { skip: string }>;

const appGates = new Map<string, AppActionGate>();

/** How the first version of Scribe named its hidden wake actions. scribe-upgrade.ts removes them. */
export const OLD_SCRIBE_WAKE = 'scribe-wake:';

/** Set (or clear, with null) the gate for Clubhouse's own action with this name. */
export function setAppActionGate(name: string, gate: AppActionGate | null): void {
  if (gate) appGates.set(name, gate);
  else appGates.delete(name);
}

/**
 * An action step's message to the Dispatcher. Clubhouse's own actions pass
 * their gate first. Clubhouse's and the Dispatcher's own actions are its
 * background work, so the turn they start counts apart from conversations.
 */
async function deliverActionToDispatcher(req: DispatcherStepDelivery): Promise<{ delivered: true; woke: boolean; delivery?: MessageDelivery } | { delivered: false; text: string; skipped?: boolean }> {
  let { text, routed } = req;
  let admission = req.stallAdmission;
  const gate = req.owner.kind === 'app' ? appGates.get(req.actionName) : undefined;
  // One that was due before it could be removed: nothing is left for it to wake.
  if (req.owner.kind === 'app' && req.actionName.startsWith(OLD_SCRIBE_WAKE)) return { delivered: false, skipped: true, text: 'Scribes of an earlier version have ended.' };
  if (gate) {
    let decision: Awaited<ReturnType<AppActionGate>>;
    try {
      decision = await gate({ actionId: req.actionId, name: req.actionName });
    } catch (err) {
      // telemetry-exempt: logged here, since a hidden run's failure is never shown; the step fails
      appLog('core:actions', 'warn', 'A Clubhouse action could not get ready', { meta: { action: req.actionName, error: err instanceof Error ? err.message : String(err) } });
      throw err;
    }
    if ('skip' in decision) return { delivered: false, skipped: true, text: decision.skip };
    const stall = req.stallSummary ? await req.stallSummary() : undefined;
    admission = stall?.admission;
    ({ text, routed } = actionMessage(req.actionName, decision.send, stall?.summary, !!stall));
  }
  const background = req.owner.kind === 'app' || req.owner.kind === 'dispatcher';
  const inboxId = dispatcherInboxId(req.targetId);
  if (background) noteDispatcherBackgroundWork(inboxId);
  // Dispatcher delivery owns beforeInput; retain the source fence as stillAllowed too.
  const options = guardedMessageOptions(req.messageOptions, admission);
  const { beforeInput: _beforeInput, ...messageOptions } = options ?? {};
  try {
    const delivery = await deliverToDispatcher({
      senderId: req.senderId,
      targetId: req.targetId,
      targetName: req.targetName,
      text,
      routed,
      taskId: `action_${Date.now().toString(36)}`,
      submit: true,
      toolName: 'action',
      args: { actionId: req.actionId },
      fromAction: true,
      ...(admission && { admission, wakeBeforeSend: true }),
      ...(options && { messageOptions }),
    });
    if (background && !delivery.delivered) clearDispatcherBackgroundWork(inboxId);
    return delivery;
  } catch (err) {
    if (background) clearDispatcherBackgroundWork(inboxId);
    throw err;
  }
}

const observers = listenerSet<[o: EngineObservation]>();

/** For telemetry: every trigger, wait, overlap decision, limit hit and run outcome. */
export const observeActions = observers.on;

let engine: ActionsEngine | null = null;
let starting: Promise<void> | null = null;
let pendingPurge: Promise<void> = Promise.resolve();

/** For the group-project delete impact check, including startup recovery. */
export function groupProjectActions(id: string): Array<{ id: string; name: string }> {
  const actions = engine ? engine.list().filter((a) => a.owner.kind === 'group_project' && a.owner.groupProjectId === id).map(({ id: actionId, name }) => ({ id: actionId, name })) : storedGroupProjectActions(id);
  return actions.sort((a, b) => a.id.localeCompare(b.id));
}

/** Idempotent, durable removal before finishing the group-project delete journal. */
export async function purgeGroupProjectActions(id: string): Promise<void> {
  const inProgress = starting;
  const operation = pendingPurge.then(async () => {
    if (inProgress) await inProgress;
    if (engine) await engine.removeGroupProjectActions(id);
    else await purgeStoredGroupProjectActions(id);
  });
  pendingPurge = operation.catch(() => {});
  await operation;
}
let presence: ActionPresence | null = null;
let changeTimer: ReturnType<typeof setTimeout> | null = null;

function syncPresence(): void {
  presence?.configure(engine?.list().flatMap((a) =>
    a.enabled && a.trigger.kind === 'event' && a.trigger.event === 'app.returned'
      ? [{ id: a.id, absenceMinutes: a.trigger.absenceMinutes }] : []) ?? []);
}

/** Returns how to stop listening. */
function listenTo(source: NodeJS.EventEmitter, event: string, fn: () => void): () => void {
  source.on(event, fn);
  return () => { source.removeListener(event, fn); };
}

function createPresence(): ActionPresence {
  let idleFailed = false;
  return new ActionPresence({
    clock: { now: () => uptime() * 1000, setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) },
    used: () => engine?.recordUse(Date.now()),
    returned: (actionIds) => publishAppEvent({ type: 'app.returned', actionIds }),
    signals: {
      focused: () => BrowserWindow.getFocusedWindow() !== null,
      idleSeconds: () => {
        try {
          const idle = powerMonitor.getSystemIdleTime();
          idleFailed = false;
          return idle;
        } catch (err) {
          // telemetry-exempt: logged; only explicit lock/suspend signals can qualify an absence
          if (!idleFailed) appLog('core:actions', 'warn', 'Could not read system idle time for return actions', { meta: { error: err instanceof Error ? err.message : String(err) } });
          idleFailed = true;
          return null;
        }
      },
      listen: (listener) => {
        const stops = [
          listenTo(app, 'browser-window-focus', () => listener('focus')),
          listenTo(app, 'browser-window-blur', () => listener('blur')),
          // Lock/unlock are macOS/Windows only; Linux uses focus, suspend/resume and idle time where reported.
          listenTo(powerMonitor, 'lock-screen', () => listener('lock')),
          listenTo(powerMonitor, 'unlock-screen', () => listener('unlock')),
          listenTo(powerMonitor, 'suspend', () => listener('suspend')),
          listenTo(powerMonitor, 'resume', () => listener('resume')),
        ];
        return () => { for (const stop of stops) stop(); };
      },
    },
  });
}

function broadcastChanged(): void {
  syncPresence();
  // Several changes in one tick reach the UI once.
  if (changeTimer) return;
  changeTimer = setTimeout(() => {
    changeTimer = null;
    broadcastToAllWindows(IPC.ACTIONS.CHANGED);
    publishAppEvent({ type: 'actions.changed' });
  }, 50);
}

function createEngine(): ActionsEngine {
  const canStartAgents = (id: string) => isOrchestrationEnabled(id) || knownAgent(id)?.orchestrates === true;
  const rights = createGrantRights({
    remoteSourceRefusal: (sender, target, event, deletionWitness) => sender && isDispatcherAgentId(sender) && !isDispatcherEnabled() ? 'The owning Dispatcher is off.' : remoteSourceRefusal(sender, target, event, deletionWitness),
    remoteMessageRefusal: (sender, target) => isDispatcherAgentId(sender) && !isDispatcherEnabled() ? 'The owning Dispatcher is off.' : remoteMessageRefusal(sender, target),
    agentName: facts.agentName,
    parentOf: facts.parentOf,
    agentProjectId: facts.agentProjectId,
    // The owner's permissions as the MCP gate works them out (callerGrants): the live gate while it
    // runs, else its saved settings, with its saved changes (#2960, D131). An off Dispatcher holds
    // only what any agent does.
    grantsOf: (id) => {
      const known = knownAgent(id);
      const orchestrates = !isDispatcherAgentId(id) && canStartAgents(id);
      return grantsFromFacts(id, {
        dispatcher: isDispatcherAgentId(id) && isDispatcherEnabled(),
        helper: !!known?.parentAgentId,
        orchestrates,
        crossProject: orchestrates && (isCrossProjectEnabled(id) || known?.crossProject === true),
        ...(orchestrates && { control: orchestrationControl(id) ?? known?.control }),
      });
    },
    agentProjectPath: (id) => knownAgent(id)?.projectPath,
    projectPath: (id) => projectById(id)?.path,
    isConnected: (from, to) => parseAgentAddress(to).machine ? remoteActionConnected(from, to) : bindingManager.getBindingsForAgent(from).some((b) => b.targetKind === 'agent' && b.targetId === to),
    wakeOn: localConnectionWakeOn,
    // The Dispatcher's wires exist only while it is on, so an off Dispatcher reaches no one.
    dispatcherAgentId: () => getDispatcherAgentId() ?? undefined,
    // The live gate for a running agent, else its saved switch (an asleep agent isn't synced to the gate).
    canStartAgents,
    agentAccess: (id) => knownAgent(id)?.access ?? 'ask',
    groupProject: (id) => {
      const project = groupProjectRegistry.getSync(id);
      if (!project || !groupProjectHost.isThisMachine(project.host)) return undefined;
      const members = new Set(bindingManager.getAllBindings().filter((binding) => binding.targetKind === 'group-project' && binding.targetId === id).map((binding) => binding.agentId));
      const projectIds = new Set([...members].map(facts.agentProjectId).filter((projectId): projectId is string => !!projectId));
      if (project.scope?.level === 'project') projectIds.add(project.scope.projectId);
      return {
        members, projectIds,
        actions: groupProjectMay(project, 'actions'), deliver: groupProjectMay(project, 'deliver'), wake: groupProjectMay(project, 'wake'),
      };
    },
  });
  const steps = createStepRunner({
    remoteMessage: sendRemoteActionMessage,
    dispatcherAvailable: isDispatcherEnabled,
    helperAutoRule: async (step, ctx, preview) => (await import('./helper-auto-step')).helperAutoStep(step, ctx, preview),
    failoverProvider: async (step, ctx, preview) => (await import('./quota-failover-host')).quotaFailoverStep(step, ctx, preview),
    agentExists: facts.agentExists,
    agentName: facts.agentName,
    agentWorktree: facts.agentWorktree,
    isRunning: facts.isRunning,
    inputReadiness: agentInputReadiness,
    project: (id) => {
      const p = projectById(id);
      return p ? { id: p.id, path: p.path, ...(p.orchestrator && { orchestrator: p.orchestrator }), name: projectLabel(p) } : undefined;
    },
    wake: async (req) => {
      // The Dispatcher's own helpers are in no project, so the usual search doesn't find them.
      const known = knownAgent(req.targetId);
      return parseToolResult(await wakeWiredAgent({ ...req, ...(known?.controllerHelper && { locate: (id: string) => durableAgentIn(known.projectPath, id) }) }));
    },
    wakeRefusal: (owner, agentId) => rights.checkStep(owner, { kind: 'wake', agentId }),
    groupPost: async (id, topic, text, chain) => { await groupProjectHost.post(id, 'Group project action', topic, text, { chain }); },
    // Compatibility for saved Actions: direct group messages now live on the board.
    groupTap: async (id, agentId, text) => {
      const member = (await groupProjectHost.resolveMembers(id)).find((m) => m.address === agentId);
      if (!member) return false;
      const inbox = await groupProjectHost.ensureInbox(id, member.name, member.address);
      await groupProjectHost.post(id, 'Group project Action', inbox, text, { urgent: true });
      return true;
    },
    // A person set this step up to put the agent to sleep: no mid-turn refusal after the wait.
    sleep: async (req) => parseToolResult(await sleepAgent({ ...req, force: true })),
    startQuick: (req) => startActionQuickAgent(req),
    notify: (title, body) => {
      const settings = notificationService.getSettings();
      if (!settings.enabled) return { shown: false, reason: 'notifications are off in Settings' };
      if (!settings.agentRequestedAttention) return { shown: false, reason: '“An agent asks for me” is off in Settings' };
      notificationService.sendNotification(title, body, !settings.playSound);
      return { shown: true };
    },
    // Messages to the Dispatcher take its one delivery path, which wakes it (#3037).
    dispatcher: {
      is: (id) => isDispatcherAgentId(id),
      deliver: deliverActionToDispatcher,
    },
  });
  return new ActionsEngine({
    clock: { now: () => Date.now(), setTimeout: (fn, ms) => setTimeout(fn, ms), clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) },
    storage: createActionsStorage(),
    history: createRunHistory(),
    facts,
    steps: {
      ...steps,
      auditFailoverRefusal: async (step, ctx) => (await import('./quota-failover-host')).auditQuotaFailoverRefusal(step, ctx),
    },
    rights,
    hooks: {
      changed: broadcastChanged,
      failed: (action, reason) => {
        const logRedactor = new LogRedactor();
        logRedactor.remember(action);
        appLog('core:actions', 'warn', 'An action couldn’t run', { meta: { actionId: action.id, reason: logRedactor.text(reason) } });
        postActionNotice({ actionId: action.id, name: action.name, message: `“${action.name}” couldn’t run. ${reason}`, exists: !!engine?.get(action.id) });
      },
      turnedOff: (action, reason) => {
        postActionNotice({ actionId: action.id, name: action.name, message: `“${action.name}”: ${reason}`, exists: true });
      },
      observe: observers.emit,
    },
  });
}

function postActionNotice(payload: ActionNotice): void {
  postNotice({ id: randomUUID(), text: payload.message, kind: 'error', once: false, action: { type: 'action', payload } });
}

let unsubs: Array<() => void> = [];

/** Start Actions. Call after the app event sources start and before "Clubhouse started" is published. */
export function startActions(): Promise<void> {
  if (engine) return Promise.resolve();
  if (starting) return starting;
  const beforeStart = pendingPurge;
  starting = (async () => { await beforeStart; await startActionsNow(); })().finally(() => { starting = null; });
  return starting;
}

async function startActionsNow(): Promise<void> {
  if (engine) return;
  await refreshProjects();
  // Load group identities before any saved Action is scheduled. Unknown or
  // remotely hosted projects fail closed in the rights check.
  await groupProjectHost.list().catch((err: unknown) => {
    appLog('core:actions', 'warn', 'Could not load group projects for Actions', { meta: { error: err instanceof Error ? err.message : String(err) } });
  });
  engine = createEngine();
  presence = createPresence();
  unsubs.push(projectStore.onProjectsChanged(() => { void refreshProjects(); }));
  unsubs.push(onAppEvent((event) => {
    // Project events need the new list first, so names and ids resolve.
    if (event.type === 'project.added' || event.type === 'project.removed') {
      void refreshProjects().then(() => engine?.handleEvent(event));
      return;
    }
    engine?.handleEvent(event);
  }));
  unsubs.push(onLocalQueueTransition((event) => withoutGroupWriteScope(() => {
    engine?.handleQueueTransition(event, currentAgentChain(event.agentId, event.at));
  })));
  unsubs.push(listenTo(powerMonitor, 'suspend', () => engine?.suspend()));
  unsubs.push(listenTo(powerMonitor, 'resume', () => engine?.resume()));
  engine.start();
  unsubs.push(onProviderQuotaSignal((signal) => withoutGroupWriteScope(() => {
    const chain = signal.kind === 'runtime_rate_limited' ? currentAgentChain(signal.agentId, signal.now) : [];
    engine?.handleQuotaSignal(signal.providerId, chain);
  })));
  unsubs.push(subscribeRemoteActionEvents((event, deletionWitness) => withoutGroupWriteScope(() => engine?.handleEvent(event, deletionWitness)),
    (id, value) => withoutGroupWriteScope(() => engine?.handleRemoteAgentState(id, value)),
    () => withoutGroupWriteScope(() => engine?.tick())));
  syncPresence();
  // A peer may have connected while persisted Actions were still loading.
  broadcastChanged();
  appLog('core:actions', 'info', 'Actions started', { meta: { count: engine.list().length } });
}

export function stopActions(): void {
  if (changeTimer !== null) clearTimeout(changeTimer);
  changeTimer = null;
  presence?.stop();
  presence = null;
  for (const u of unsubs) u();
  unsubs = [];
  engine?.stop();
  engine = null;
}

function requireEngine(): ActionsEngine {
  if (!engine) throw new ActionError('unavailable', 'Actions are still starting. Try again in a moment.');
  return engine;
}

function view(e: ActionsEngine, a: Action): ActionView {
  const runs = e.history(a.id);
  const lastRun = runs.sort((x, y) => y.startedAt - x.startedAt)[0];
  const next = e.nextRunAt(a.id);
  return { ...a, running: e.isRunning(a.id), ...(next !== undefined && { nextRunAt: next }), ...(lastRun && { lastRun }) };
}

// ── API (IPC and MCP) ───────────────────────────────────────────────────────

/** Every action people and agents can see: Clubhouse's own are left out. */
export function listActions(): ActionView[] {
  const e = requireEngine();
  return e.list().filter((a) => a.owner.kind !== 'app').map((a) => view(e, a));
}

/** Saved definition identity, excluding changing run/history projections. */
export function actionManagementRevision(action: ActionView): string {
  const { running: _running, lastRun: _lastRun, nextRunAt: _nextRunAt, revision: _revision, ...saved } = action as ActionView & { revision?: string };
  return createHash('sha256').update(JSON.stringify(saved)).digest('hex');
}
const managementView = (action: ActionView): RemoteActionView => ({ ...action, revision: actionManagementRevision(action) });

export async function humanActionsCatalog(): Promise<RemoteActionsCatalog> {
  const groupProjects = await groupProjectRegistry.list();
  return {
    actions: listActions().map(managementView), usage: actionUsage(),
    context: {
      projects: projects.map(p => ({ id: p.id, name: projectLabel(p) })),
      agents: [...knownAgents()].flatMap(([id, a]) => {
        const projectId = projectIdForPath(a.projectPath);
        return projectId ? [{ id, name: a.name ?? id, projectId, ...(a.worktreePath && { worktreePath: a.worktreePath }),
          ...(a.parentAgentId && { parentAgentId: a.parentAgentId }), ...(a.quick && { quick: true }) }] : [];
      }),
      groupProjects: groupProjects.filter(p => groupProjectHost.isThisMachine(p.host)).map(p => ({ id: p.id, name: p.name })),
      devices: listDevices().map(d => ({ fingerprint: d.fingerprint, alias: d.alias, role: d.role, kind: d.kind })),
      orchestrators: getAllProviders().map(p => ({ id: p.id, displayName: p.displayName })),
      dispatcherName: dispatcherDisplayName(),
    },
  };
}

/** Same human service calls as Settings IPC, with a final current-principal fence inside group locks. */
export async function changeHumanAction(change: HumanActionChange, current: () => void = () => {}) {
  const effect = () => {
    current();
    if (change.type !== 'create' && change.expected !== undefined) {
      const admitted = getAction(change.id);
      if (!admitted || actionManagementRevision(admitted) !== change.expected) throw new AnnexActionsError('action_changed');
    }
    switch (change.type) {
      case 'create': return { action: managementView(createAction(change.input, change.groupProjectId ? { kind: 'group_project', groupProjectId: change.groupProjectId } : { kind: 'user' })) };
      case 'update': return { action: managementView(updateAction(change.id, change.input)) };
      case 'enable': return { action: managementView(setActionEnabled(change.id, change.enabled)) };
      case 'delete': deleteAction(change.id); return {};
      case 'run': return runActionNow(change.id);
    }
  };
  try {
    current();
    return await (change.type === 'create' ? change.groupProjectId ? withGroupActionLock(change.groupProjectId, effect) : effect()
      : changeActionOnHost(change.id, effect));
  } catch (err) {
    if (err instanceof ActionError) throw new AnnexActionsError(`action_${err.code}`, err.message);
    throw err;
  }
}

/** Details never initializes the engine or refreshes/persists delivery receipts. */
export function readActionDetailsForAgent(agentId: string, projectId: string | undefined, dispatcher: boolean, names: ActionNames) {
  return projectActionDetails(requireEngine(), agentId, projectId, dispatcher, names);
}

/** A selected relationship page from the already-running engine; never initializes it. */
export function readSelectedActionDetailsPageForAgent(agentId: string, projectId: string | undefined, dispatcher: boolean, options: Omit<SelectedActionPageOptions, 'sourceCurrent'>) {
  try { if (!options.authorized() || !options.target.current()) return unavailableActionRelationshipPage(options.offset, 'changed'); }
  catch { // telemetry-exempt: an unavailable selected receipt never grants display access.
    return unavailableActionRelationshipPage(options.offset, 'changed');
  }
  const admittedEngine = engine;
  if (!admittedEngine) return unavailableActionRelationshipPage(options.offset, 'unreadable');
  return readSelectedActionRelationshipPage(admittedEngine, { agentId, projectId, dispatcher }, { ...options, sourceCurrent: () => engine === admittedEngine });
}

/** One visible action, or undefined (also for Clubhouse's own). */
export function getAction(id: string, options: { includeHistory?: boolean } = {}): ActionView | undefined {
  const e = requireEngine();
  const a = e.get(id);
  if (!a || a.owner.kind === 'app') return undefined;
  return options.includeHistory === false ? { ...a, running: e.isRunning(a.id) } : view(e, a);
}

function requireVisible(id: string): Action {
  const a = requireEngine().get(id);
  if (!a || a.owner.kind === 'app') throw new ActionError('not_found', 'No action with that id.');
  return a;
}

export function createAction(input: unknown, owner: ActionOwner, author?: ActionOwner): ActionView {
  const e = requireEngine();
  return view(e, e.create(input, owner, { author }));
}

/** Serialize a group Action mutation against the host's delete impact check and cascade. */
export async function withGroupActionLock<T>(id: string, run: () => T): Promise<T> {
  return groupProjectHost.exclusive(id, async () => run());
}

export async function createGroupProjectAction(input: unknown, groupProjectId: string): Promise<ActionView> {
  return withGroupActionLock(groupProjectId, () => createAction(input, { kind: 'group_project', groupProjectId }));
}

export async function changeActionOnHost<T>(id: string, run: () => T): Promise<T> {
  const current = requireVisible(id);
  return current.owner.kind === 'group_project' ? withGroupActionLock(current.owner.groupProjectId, () => { requireVisible(id); return run(); }) : run();
}

/**
 * Subscribe the owner to an event (#3042): it is told when it happens. The
 * subscription is an action it owns, listed with the others.
 */
export function subscribe(input: unknown, owner: ActionOwner): ActionView {
  const e = requireEngine();
  return view(e, e.subscribe(input, owner));
}

export function updateAction(id: string, input: unknown, author?: ActionOwner): ActionView {
  requireVisible(id);
  const e = requireEngine();
  return view(e, e.update(id, input, author));
}

export function setActionEnabled(id: string, enabled: boolean, author?: ActionOwner): ActionView {
  requireVisible(id);
  const e = requireEngine();
  return view(e, e.setEnabled(id, enabled, author));
}

export function deleteAction(id: string): void {
  requireVisible(id);
  requireEngine().remove(id);
}

export function dryRunAction(id: string, author?: ActionOwner) {
  requireVisible(id);
  return requireEngine().dryRun(id, author);
}

export function dryRunActionDraft(input: unknown, id?: string, groupProjectId?: string) {
  const existing = id === undefined ? undefined : requireVisible(id);
  const owner = existing?.owner ?? (groupProjectId ? { kind: 'group_project', groupProjectId } as const : { kind: 'user' } as const);
  return requireEngine().dryRunDraft(input, owner, existing);
}

export function runActionNow(id: string, options: { dryRun: true; author?: ActionOwner }): ReturnType<typeof dryRunAction>;
export function runActionNow(id: string, author?: ActionOwner): { runId: string };
export function runActionNow(id: string, author?: ActionOwner | { dryRun: true; author?: ActionOwner }) {
  if (author && 'dryRun' in author) return dryRunAction(id, author.author);
  requireVisible(id);
  return { runId: requireEngine().runNow(id, author && 'kind' in author ? author : undefined) };
}

export function actionHistory(id: string, reader?: ActionOwner): ActionRun[] {
  // History outlives one-time actions, so an id that is gone still reads.
  const e = requireEngine();
  const a = e.get(id);
  if (a?.owner.kind === 'app') return [];
  return e.history(id, reader).sort((x, y) => y.startedAt - x.startedAt);
}

/** Internal receipt ingestion only; never creates an Action or schedules work. */
export function recordExternalRun(run: ActionRun & { externalSource: NonNullable<ActionRun['externalSource']> }): Promise<void> {
  return requireEngine().recordExternalRun(run);
}

/** User-only Settings view. MCP history continues to use its reader-scoped path. */
export function actionUsage(): ActionOwnerUsage[] {
  const e = requireEngine();
  return summarizeActionUsage(e.list(), e.history());
}

export function canWatchAgentActivity(reader: ActionOwner): boolean {
  return requireEngine().canWatchAgentActivity(reader);
}

export function canReadDevices(reader: ActionOwner): boolean {
  return requireEngine().canReadDevices(reader);
}

/**
 * May this reader see what a board watcher has done (#3672)? True for an Action that
 * watches no group board. For one that does, an agent or the Dispatcher needs what the
 * board read tools need, the same check the engine's history uses: a current member on
 * the group's host holding group_project.read, Ask first counting as no. People read
 * everything. `reader` must come from the caller's authenticated binding, never its input.
 */
export function readsActionBoard(reader: ActionOwner, action: Pick<Action, 'trigger'>): boolean {
  const { trigger } = action;
  if (trigger.kind === 'quota') return requireEngine().canReadQuota(reader);
  if (trigger.kind !== 'event' || trigger.source.kind !== 'group_project') return true;
  if (reader.kind !== 'agent' && reader.kind !== 'dispatcher') return true;
  return requireEngine().readsBoard(reader, trigger.source.groupProjectId);
}

// ── Lookups for the Clubhouse MCP tools ─────────────────────────────────────

/** Display-only project label from already initialized cache; never refreshes it. */
export function peekActionProjectName(id: string): string | undefined {
  const project = projectById(id); return project ? projectLabel(project) : undefined;
}

/** Agent and project names, for describing actions in plain words. */
export function actionNames(): ActionNames {
  return {
    agent: (id) => facts.agentName(id), project: (id) => facts.projectName(id),
    device: (id) => listDevices().find((d) => d.fingerprint.toLowerCase() === id.toLowerCase())?.alias || undefined,
  };
}

/** The project an agent belongs to, from the last read. */
export function projectIdOfAgent(agentId: string): string | undefined {
  return facts.agentProjectId(agentId);
}

/**
 * A project by id, name or path, among the projects `usable` allows, or
 * undefined when none matches. Two with the same name are refused.
 */
export function findProjectId(ref: string, usable: (projectId: string) => boolean = () => true): string | undefined {
  return matchProjectRef(projects.filter((p) => usable(p.id)), ref, samePath);
}

/**
 * Make the Dispatcher's actions whose names start with `prefix` match
 * `wanted`: missing ones are created, changed ones updated, the rest removed.
 * One that already matches keeps its waits and next time, and one a person
 * turned off stays off. Each has its rights checked like any action of the
 * Dispatcher's; returns why any was refused, by name.
 */
export function setDispatcherActions(prefix: string, wanted: ReadonlyArray<ActionInput & { name: string }>): Map<string, string> {
  const e = requireEngine();
  const existing = new Map(e.list().filter((a) => a.owner.kind === 'dispatcher' && a.name.startsWith(prefix)).map((a) => [a.name, a]));
  const names = new Set(wanted.map((input) => input.name));
  for (const [name, action] of existing) if (!names.has(name)) e.remove(action.id);
  const refused = new Map<string, string>();
  for (const input of wanted) {
    const current = existing.get(input.name);
    try {
      if (!current) { e.create(input, { kind: 'dispatcher' }); continue; }
      const next = { ...input, enabled: current.enabled };
      if (!sameDefinition(current, assertActionInput(next))) e.update(current.id, next);
    } catch (err) {
      // telemetry-exempt: returned, and the caller says so
      if (!(err instanceof ActionError)) throw err;
      refused.set(input.name, err.message);
    }
  }
  return refused;
}

function actionNamesOf(owner: ActionOwner['kind'], prefix: string): string[] {
  return requireEngine().list().filter((a) => a.owner.kind === owner && a.name.startsWith(prefix)).map((a) => a.name);
}

/** The names of the Dispatcher's actions that start with `prefix`. */
export const dispatcherActionNames = (prefix: string): string[] => actionNamesOf('dispatcher', prefix);

/** The same for Clubhouse's own actions. */
export const appActionNames = (prefix: string): string[] => actionNamesOf('app', prefix);

// ── Clubhouse's own actions ─────────────────────────────────────────────────

function findAppAction(e: ActionsEngine, key: string): Action | undefined {
  return e.list().find((a) => a.owner.kind === 'app' && a.name === key);
}

/** Whether an action already says what valid input says, so replacing it would change nothing. */
function sameDefinition(a: Action, v: ValidActionInput): boolean {
  return a.name === v.name && a.overlap === v.overlap && a.enabled === v.enabled
    && a.endsAt === v.endsAt && a.maxRuns === v.maxRuns
    && JSON.stringify(a.trigger) === JSON.stringify(v.trigger) && JSON.stringify(a.steps) === JSON.stringify(v.steps);
}

/**
 * Create or replace one of Clubhouse's own actions (internal upkeep). They
 * run like any other, but never appear in lists, agent pages or history.
 * Input that matches what is there changes nothing, so a wait in progress
 * or the next scheduled time is kept.
 */
export function ensureAppAction(key: string, input: unknown): Action {
  const e = requireEngine();
  const existing = findAppAction(e, key);
  const named = { ...(input as Record<string, unknown>), name: key };
  if (existing && sameDefinition(existing, assertActionInput(named))) return existing;
  return existing ? e.update(existing.id, named) : e.create(named, { kind: 'app' });
}

/**
 * Create or replace one of Clubhouse's own subscriptions (#3040): an event
 * that messages the Dispatcher with `note`, made the way subscribe makes
 * one. Hidden like ensureAppAction's, and unchanged when it already matches.
 */
export function ensureAppSubscription(key: string, input: { trigger: EventTrigger; note?: string; enabled?: boolean }): Action {
  const e = requireEngine();
  const owner: ActionOwner = { kind: 'app' };
  const recipient = e.subscriberOf(owner);
  if (!recipient) throw new ActionError('not_allowed', 'There is no Dispatcher to tell yet.');
  let existing = findAppAction(e, key);
  // Saved by a build that lost the mark: put it back rather than replace the action (#4437).
  if (existing && !existing.subscription) existing = e.restoreSubscription(existing.id);
  if (existing?.subscription) {
    const named = { name: key, trigger: input.trigger, steps: [subscriptionStep(recipient, input.note)], overlap: 'queue', enabled: input.enabled !== false };
    if (sameDefinition(existing, assertActionInput(named))) return existing;
    return e.update(existing.id, named);
  }
  if (existing) e.remove(existing.id);
  return e.subscribe({ trigger: input.trigger, note: input.note, name: key, enabled: input.enabled !== false }, owner);
}

/** Remove one of Clubhouse's own actions, if there is one. Returns whether it was there. */
export function removeAppAction(key: string): boolean {
  const e = requireEngine();
  const existing = findAppAction(e, key);
  if (existing) e.remove(existing.id);
  return !!existing;
}

/** Whether Actions have started, so Clubhouse's own can be set up. */
export function actionsReady(): boolean {
  return engine !== null;
}
