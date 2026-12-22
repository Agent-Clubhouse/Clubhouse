/**
 * The Actions engine (#2918, #2958). It owns every action, decides when each
 * one runs, and runs its steps:
 *
 * 1. A trigger fires: a schedule time, a one-time time, an app event, or Run now.
 * 2. Delay and re-check: an event trigger can wait; when the wait ends the
 *    condition is checked again and the run is cancelled if it no longer
 *    holds. A new matching event restarts the wait. Waits survive a restart
 *    of the app and are re-checked on launch.
 * 3. Loop protection and the hourly limit.
 * 4. Overlap rule: skip, or queue behind the running run.
 * 5. Rights check for each step, then the steps in order, stopping at the
 *    first that couldn't run.
 * 6. Recorded in history.
 *
 * Everything outside (storage, clock, agents, steps, rights) is passed in, so
 * the rules here are tested without Electron.
 */

import type { RemoteDeletionWitness } from './remote-deletion-witness';
import type { LocalQueueTransition } from '../message-queue-events';
import {
  ActionError,
  DEFAULT_COALESCE_SECONDS,
  MAX_CHAIN_DEPTH,
  MAX_MISSED_RUNS,
  MAX_RUNS_PER_HOUR,
  assertActionInput,
  cronTimesBetween,
  eventPhrase,
  nextCronTime,
  parseCron,
  isSubscriptionShape,
  subscriptionStep,
  suggestActionName,
  suggestSubscriptionName,
  validateTrigger,
  type Action,
  type ActionEventKind,
  type ActionNames,
  type ActionOwner,
  type ActionRun,
  type ActionRunEvent,
  type ActionRunTrigger,
  type ActionStep,
  type ActionStepKind,
  type ActionStepResult,
  type ActionTrigger,
  type EventTrigger,
  type MissedRunRule,
} from '../../../shared/actions';
import { parseAgentAddress } from '../../../shared/agent-address';
import type { AnnexDeliveryStatus } from '../../../shared/annex-delivery';
import type { AgentSleepInfo } from '../../../shared/types';
import type { AppEvent } from '../app-event-bus';
import { deadlineTimer } from '../timing';
import type { ActionQueueSettlement, ActionQueueSettlementMeta } from '../../../shared/chat';
import { scrubInteractionText, scrubStructuredDetail, type PendingQuestionSummary, type PendingPermissionSummary } from '../agent-runtime/pending-interaction-summary';

/** Live read-only data; never part of a saved Action, wait or run. */
export interface StallPendingSummary {
  pendingQuestion?: PendingQuestionSummary;
  pendingPermission?: PendingPermissionSummary;
}

// Match Scribe's alert ceiling; actionMessage applies its tighter 1700-character envelope.
const MAX_ALERT_SUMMARY_CHARS = 2000;
function stallText(text: string, limit: number, structured = false): string {
  const scrub = structured ? scrubStructuredDetail : scrubInteractionText;
  const clean = scrub(text).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ');
  return clean.length <= limit ? clean : `${clean.slice(0, limit - 12)}…[truncated]`;
}

// ── Ports ───────────────────────────────────────────────────────────────────

export interface EngineClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

/** A wait for a delayed event trigger, kept across restarts. */
export interface PersistedWait {
  /** Evidence of an ordinary durable remote deletion, scoped to this wait's target and pairing. */
  deletionWitness?: RemoteDeletionWitness;
  actionId: string;
  /** The agent the event was about, when any: each agent has its own wait. */
  agentId?: string;
  /** Queue identity only; never message content. */
  messageId?: string;
  /** Keep per-agent source read checks across restarts and queued delivery. */
  sourceAgentId?: string;
  device?: NonNullable<ActionRunTrigger['device']>;
  /**
   * What a membership, project or branch event was about, for the re-check when the wait ends
   * (#5627). Waits saved before then have none of these, and fire on the event as before.
   */
  groupProjectId?: string;
  memberAddress?: string;
  projectId?: string;
  /** The removed project's folder: adding it back makes a new project id. */
  projectPath?: string;
  repoPath?: string;
  branch?: string;
  startedAt: number;
  dueAt: number;
  /** Remote computer downtime does not consume this countdown. */
  pausedAt?: number;
  pausedRemainingMs?: number;
  chain: string[];
  detail: string;
}

export interface EngineState {
  /** The next schedule time per schedule action. */
  nextAt: Record<string, number>;
  /** Consumed notices per current offline stretch, retained across restarts. */
  offlineDevices?: Record<string, { since: number; notifiedActionIds: string[] }>;
  waits: PersistedWait[];
  /** Last observed app use. A relaunch never replays a return. */
  lastUse?: number;
  /** Local-date high-water mark per action, consumed only by started event-action runs. */
  lastFiredDate?: Record<string, string>;
  /** Started runs retained independently of the short run history, for per-action throttles. */
  throttleStarts?: Record<string, number[]>;
  /** Run start times in the last hour per action, so MAX_RUNS_PER_HOUR holds across a restart. */
  hourlyStarts?: Record<string, number[]>;
  /** Latest quiet stretch already delivered by each board-idle Action. */
  idleFiredAt?: Record<string, number>;
}

export interface EngineStorage {
  load(): { actions: Action[]; state: EngineState };
  saveActions(actions: Action[]): void;
  saveState(state: EngineState): void;
  /** Both in one write, so a crash can't keep one without the other (#6133). */
  save?(actions: Action[], state: EngineState): void;
  flush?(): Promise<void>;
}

export interface RunHistory {
  /** Record a new run, or replace one with the same id. */
  put(run: ActionRun): void;
  /** Omit the id for all retained history, including deleted and one-time actions. */
  list(actionId?: string): ActionRun[];
  /** Await persistence when another durable service needs a receipt. */
  flush?(): Promise<void>;
  purgeGroupProject?(id: string): Promise<void>;
}

/** What the engine needs to know about agents and projects. Synchronous: answered from caches. */
export interface EngineFacts {
  canonicalAgentReference?(id: string): string;
  remoteSnapshotReady?(machine: string): boolean;
  remoteSleeping?(id: string): boolean;
  remoteIdle?(id: string): boolean;
  remoteMessageTarget?(id: string): boolean;
  remoteDelivery?(owner: ActionOwner | undefined, receipt: AnnexDeliveryStatus): AnnexDeliveryStatus | undefined;
  boardLatestActivity?(id: string): Promise<number | null>;
  /** Undefined during startup or while this computer is away. */
  deviceOnline?(deviceId: string): boolean | undefined;
  agentExists(agentId: string): boolean;
  isRunning(agentId: string): boolean;
  /** Only an affirmative live snapshot may release a queued-message wait. */
  isMessageStillQueued?(agentId: string, messageId: string): boolean | undefined;
  /** The agent has asked you something, or for permission, and is still waiting. */
  isWaiting?(agentId: string): boolean;
  /** Undefined means transcript unavailable: a still-waiting bus payload may be used instead. */
  pendingStallSummary?(agentId: string): Promise<StallPendingSummary | undefined>;
  /** Capture live request identities for a synchronous final input fence. */
  stallAdmission?(agentId: string): () => boolean;
  /**
   * Why a sleeping agent last went to sleep in this app session: `'idle'` is an
   * automatic idle sleep. Undefined if it is running or it isn't known.
   */
  sleepReason?(agentId: string): AgentSleepInfo['reason'] | undefined;
  agentName(agentId: string): string | undefined;
  /** An agent's project, including quick agents. */
  agentProjectId(agentId: string): string | undefined;
  /** The agents known in a project, for starting countdowns on a state that already holds (#5504). */
  agentsInProject?(projectId: string): string[];
  isQuickAgent?(agentId: string): boolean;
  projectName(projectId: string): string | undefined;
  projectIdForPath(projectPath: string): string | undefined;
  /** Which project and agent worktree a repo path belongs to. */
  repoOwner(repoPath: string): { projectId?: string; agentId?: string };
  /** Whether an agent is a member of a group project now; undefined when it can't be told (#5627). */
  isGroupMember?(groupProjectId: string, memberAddress: string): boolean | undefined;
  /** Whether a project is in the project list now (#5627). */
  projectExists?(projectId: string): boolean;
  /**
   * The branch a repo is on now, read from git (#5627): null when detached or it can't be read.
   * The only asynchronous re-check; it should not reject.
   */
  currentBranch?(repoPath: string): Promise<string | null>;
  /**
   * The Dispatcher's agent id: who the Dispatcher's subscriptions, and
   * Clubhouse's own (#3040), tell. Unset when there is no Dispatcher.
   */
  dispatcherAgentId?(): string | undefined;
  /** Both Dispatcher identities and their owned helpers, never watched by an any-agent source. */
  isDispatcherOwnedAgent?(agentId: string): boolean;
}

/** An immutable materialized summary and, only for pending text, its final input fence. */
export interface StallDeliverySummary {
  readonly summary: string;
  readonly admission?: () => boolean;
}

export interface StepContext {
  action: Action;
  runId: string;
  stepIndex?: number;
  dispatcherAgentId?: string;
  /** The chain this run's steps pass on: the run's chain plus this action. */
  chain: string[];
  /** What set the run off. An event's detail ("web is pushed (main)") goes into messages. */
  trigger?: ActionRunTrigger;
  /** Re-read and authorize immediately before delivery. Never copied into run history. */
  stallSummary?: () => Promise<StallDeliverySummary>;
  /** Remote transports cannot retain a source fence: send only these non-interactive details. */
  stallGenericSummary?: string;
  deliveryChanged?: (delivery: ActionQueueSettlement, meta?: ActionQueueSettlementMeta) => void;
}

export interface StepRunner {
  /** Run one step. Never throws: a step that couldn't run comes back failed. */
  run(step: ActionStep, ctx: StepContext): Promise<ActionStepResult>;
}

export interface ActionRights {
  /** Null when the owner may do this step, else the reason in plain words. */
  checkStep(owner: ActionOwner, step: ActionStep): string | null;
  /** Null when the owner may watch what this trigger watches, else the reason in plain words. */
  checkSource(owner: ActionOwner, trigger: ActionTrigger, deletionWitness?: RemoteDeletionWitness): string | null;
  /** The most actions this owner may have, or null for no limit. */
  maxActions(owner: ActionOwner): number | null;
  quickCeiling?(owner: ActionOwner): 'full_access' | 'none';
}

export interface EngineHooks {
  /** The actions or a run changed: the UI refreshes. */
  changed?(): void;
  /** A run couldn't do its job (a mechanical failure): toast. */
  failed?(action: Action, reason: string): void;
  /** Clubhouse turned an action off: toast. */
  turnedOff?(action: Action, reason: string): void;
  /** For telemetry. */
  observe?(event: EngineObservation): void;
}

/**
 * Why a run was skipped, cancelled or failed, as a closed code. The words
 * stay in history; telemetry takes only the code.
 */
export type RunReasonCode =
  | 'self_trigger'
  | 'chain_limit'
  | 'overlap'
  | 'hourly_limit'
  | 'throttled'
  | 'lifetime_limit'
  | 'event_filter'
  | 'missed'
  | 'condition_changed'
  | 'shutdown'
  | 'turned_off'
  | 'edited'
  | 'deleted'
  | 'rights_refused'
  | 'step_failed'
  | 'step_threw'
  | 'delivery_expired'
  | 'delivery_replaced'
  | 'delivery_dropped'
  | 'delivery_uncertain';

/** Every observation names the action and its owner. */
interface ObservedAction {
  actionId: string;
  owner: ActionOwner;
}

export type EngineObservation = ObservedAction & (
  | { type: 'trigger'; trigger: ActionRunTrigger['kind']; event?: ActionEventKind; delayed?: boolean }
  | { type: 'wait'; what: 'started' | 'restarted' | 'cancelled' | 'fired' | 'dropped'; event?: ActionEventKind }
  | { type: 'overlap'; what: 'skipped' | 'queued'; trigger: ActionRunTrigger['kind'] }
  | { type: 'limit'; what: 'chain' | 'self' | 'hourly'; chainDepth: number }
  | { type: 'catch_up'; missed: number; rule: MissedRunRule }
  | {
    type: 'run';
    outcome: ActionRun['outcome'];
    trigger: ActionRunTrigger['kind'];
    steps: number;
    stepResults: Array<{ kind: ActionStepKind; outcome: ActionStepResult['outcome'] }>;
    chainDepth: number;
    durationMs: number;
    reason?: string;
    reasonCode?: RunReasonCode;
  }
);

/** An observation without the fields every one carries, filled in from the action. */
type WithoutAction<O> = O extends unknown ? Omit<O, keyof ObservedAction> : never;
type ObservationBody = WithoutAction<EngineObservation>;

export interface EngineDeps {
  clock: EngineClock;
  storage: EngineStorage;
  history: RunHistory;
  facts: EngineFacts;
  steps: StepRunner;
  rights: ActionRights;
  hooks?: EngineHooks;
  newId?: () => string;
}

// ── Constants ───────────────────────────────────────────────────────────────

/** A schedule time this late still runs as itself, not as a missed time. */
export const SCHEDULE_GRACE_MS = 2 * 60 * 1000;
/** The longest single timer: also how soon a clock change is noticed. */
export const MAX_TIMER_MS = 60 * 1000;
/** Match Scribe’s bounded reconnect grace before trusting a fresh peer snapshot. */
export const REMOTE_RECONNECT_GRACE_MS = 90_000;
/** Match Scribe: ordinary timer lateness is not evidence of computer sleep. */
export const CLOCK_JUMP_TOLERANCE_MS = 60 * 1000;
const INACTIVITY_EVENTS: ReadonlySet<ActionEventKind> = new Set([
  'agent.idle', 'agent.no_progress', 'agent.message_queued', 'agent.waiting', 'group_project.board_idle', 'device.offline',
]);
/** Runs waiting behind a running one, at most. */
export const MAX_QUEUED_RUNS = 10;
const HOUR_MS = 60 * 60 * 1000;
/** The details only a group board event writes, for runs of a board watcher since deleted (#3672). */
const BOARD_DETAILS: ReadonlySet<string> = new Set((['group_project.message_posted', 'group_project.member_joined', 'group_project.member_left', 'group_project.board_idle'] as const)
  .map((kind) => `A group project ${eventPhrase(kind)}`));

// ── Event matching ──────────────────────────────────────────────────────────

/** One app event as the trigger kinds it can match. */
interface Occurrence {
  deletionWitness?: RemoteDeletionWitness;
  kind: ActionEventKind;
  /** The agent it is about (for agent sources and per-agent waits). */
  agentId?: string;
  /** Queue identity only; never message content. */
  messageId?: string;
  device?: NonNullable<ActionRunTrigger['device']>;
  projectId?: string;
  groupProjectId?: string;
  topic?: string;
  branch?: string;
  /** Who joined or left a group project, for the re-check (#5627). */
  memberAddress?: string;
  /** The folder of a project added or removed (#5627). */
  projectPath?: string;
  /** The repo a git event was in (#5627). */
  repoPath?: string;
  /** For the history line: "release-lead goes to sleep". */
  subject: string;
  actionIds?: string[];
  /** A finished turn or commit replaces a no-progress deadline; a turn start keeps it. */
  progress?: boolean;
}

/** Whether two owners are the same person, Dispatcher, agent or Clubhouse. */
function sameOwner(a: ActionOwner, b: ActionOwner): boolean {
  if (a.kind === 'agent' || b.kind === 'agent') return a.kind === 'agent' && b.kind === 'agent' && a.agentId === b.agentId;
  if (a.kind === 'group_project' || b.kind === 'group_project') return a.kind === 'group_project' && b.kind === 'group_project' && a.groupProjectId === b.groupProjectId;
  return a.kind === b.kind;
}

function hasStepTarget(step: ActionStep, agentId: string): boolean {
  if (step.kind === 'quick') return step.worktreeAgentId === agentId;
  return 'agentId' in step && step.agentId === agentId;
}

/** Whether an action names this agent anywhere: trigger source or a step. */
export function actionReferencesAgent(action: Action, agentId: string): boolean {
  const t = action.trigger;
  // "When X is deleted" is about X going: that isn't a reason to turn it off.
  if (t.kind === 'event' && t.source.kind === 'agent' && t.source.agentId === agentId && t.event !== 'agent.deleted') return true;
  return action.steps.some((s) => hasStepTarget(s, agentId));
}

/**
 * The latest `n` schedule times in [due, now], oldest first. Searches back
 * from now in growing windows, so a long closure doesn't walk every time.
 */
export function latestMissedTimes(spec: Parameters<typeof cronTimesBetween>[0], due: number, now: number, n: number): number[] {
  const WINDOWS = [HOUR_MS, 24 * HOUR_MS, 7 * 24 * HOUR_MS, 31 * 24 * HOUR_MS, 366 * 24 * HOUR_MS, 5 * 366 * 24 * HOUR_MS];
  for (const w of WINDOWS) {
    const from = Math.max(due - 1, now - w);
    const times = cronTimesBetween(spec, from, now, 10_000);
    if (times.length >= n || from === due - 1) return times.slice(-n);
  }
  return cronTimesBetween(spec, due - 1, now, n);
}

// ── Engine ──────────────────────────────────────────────────────────────────

interface QueuedRun {
  trigger: ActionRunTrigger;
  chain: string[];
  runId: string;
  stopEpoch: number;
}

interface EventBatch {
  actionId: string;
  device?: NonNullable<ActionRunTrigger['device']>;
  startedAt: number;
  dueAt: number;
  /** Keep each member's causes so revoking its read access also removes its causes. */
  members: Map<string, { event: ActionRunEvent; causes: Set<string> }>;
}

export class ActionsEngine {
  private actions = new Map<string, Action>();
  private state: EngineState = { nextAt: {}, waits: [] };
  private readonly timer: ReturnType<typeof deadlineTimer>;
  private started = false;
  private lastClockAt = 0;
  private timerExpectedWakeAt: number | null = null;
  private suspendedAt: number | null = null;
  private stopEpoch = 0;
  /** Actions with a run going, and what waits behind it. */
  private running = new Map<string, QueuedRun[]>();
  /** When each agent last started a turn, for the idle re-check. */
  private lastTurnStart = new Map<string, number>();
  /**
   * This session's awake/asleep state per agent and online/offline state per device, and since when
   * (#5501). Unknown after a relaunch, so the first report then restarts a wait, as before.
   */
  private stateSince = new Map<string, { value: string; at: number }>();
  /** When each agent's last turn ended in this session: with lastTurnStart, whether it is idle now (#5504). */
  private lastTurnEnd = new Map<string, number>();
  private lastAgentEvent = new Map<string, string>();
  /** Includes repo-owner commits for the opt-in trigger, without changing existing idle summaries. */
  private lastNoProgressEvent = new Map<string, string>();
  private waitingSummaries = new Map<string, StallPendingSummary>();
  private deletionWitnesses = new WeakMap<ActionRunTrigger | ActionRunEvent, RemoteDeletionWitness>();
  private stallDeliveries = new WeakMap<ActionRunTrigger, { agentId: string; summary: string }>();
  /** Live-only fixed windows. Ordinary events are never replayed after relaunch. */
  private turnBatches = new Map<string, EventBatch>();
  private idleVersions = new Map<string, number>();
  /** Waits whose branch is being read (#5627), each with the read that owns it. */
  private branchChecks = new Map<PersistedWait, number>();
  private branchCheckSeq = 0;
  private idCounter = 0;
  /** Writes of actions and state together, so a tick can tell that one already happened. */
  private fullWrites = 0;

  constructor(private readonly deps: EngineDeps) {
    this.timer = deadlineTimer(() => {
      if (this.suspendedAt !== null) this.resume();
      else this.tick();
    }, { clock: deps.clock, maxStepMs: MAX_TIMER_MS, wakeEachStep: true });
  }

  private now(): number { return this.deps.clock.now(); }

  /** Tell the observer (telemetry). It never affects a run. */
  private observe(action: Action, body: ObservationBody): void {
    const observe = this.deps.hooks?.observe;
    if (!observe) return;
    try {
      observe({ ...body, actionId: action.id, owner: action.owner } as EngineObservation);
    } catch {
      // telemetry-exempt: an observer can't break the engine
    }
  }

  private newId(prefix: string): string {
    if (this.deps.newId) return `${prefix}_${this.deps.newId()}`;
    this.idCounter++;
    return `${prefix}_${this.now().toString(36)}${this.idCounter.toString(36)}${Math.random().toString(36).slice(2, 7)}`;
  }

  private names(): ActionNames {
    return { agent: (id) => this.deps.facts.agentName(id), project: (id) => this.deps.facts.projectName(id) };
  }

  // ── Lifecycle ──

  /** Load actions and waits, catch up on what was missed, and start the clock. */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.lastClockAt = this.now();
    this.suspendedAt = null;
    const loaded = this.deps.storage.load();
    for (const a of loaded.actions) this.actions.set(a.id, a);
    this.state = {
      ...loaded.state, nextAt: { ...loaded.state.nextAt }, waits: loaded.state.waits.map((wait) => ({ ...wait })),
      ...(loaded.state.offlineDevices && { offlineDevices: Object.fromEntries(Object.entries(loaded.state.offlineDevices).map(([id, stretch]) => [id, { ...stretch, notifiedActionIds: [...stretch.notifiedActionIds] }])) }),
      ...(loaded.state.lastFiredDate && { lastFiredDate: { ...loaded.state.lastFiredDate } }),
      ...(loaded.state.throttleStarts && { throttleStarts: Object.fromEntries(Object.entries(loaded.state.throttleStarts).map(([id, times]) => [id, [...times]])) }),
      ...(loaded.state.hourlyStarts && { hourlyStarts: Object.fromEntries(Object.entries(loaded.state.hourlyStarts).map(([id, times]) => [id, [...times]])) }),
      ...(loaded.state.idleFiredAt && { idleFiredAt: { ...loaded.state.idleFiredAt } }),
    };
    const dates = this.state.lastFiredDate;
    for (const id of Object.keys(dates ?? {})) {
      if (dates && !this.actions.has(id)) delete dates[id];
    }
    for (const id of Object.keys(this.state.throttleStarts ?? {})) {
      if (!this.actions.has(id)) delete this.state.throttleStarts![id];
    }
    for (const id of Object.keys(this.state.hourlyStarts ?? {})) {
      if (!this.actions.has(id)) delete this.state.hourlyStarts![id];
    }
    for (const id of Object.keys(this.state.idleFiredAt ?? {})) {
      if (!this.actions.has(id)) delete this.state.idleFiredAt![id];
    }
    // Waits for actions that are gone or off are dropped.
    this.state.waits = this.state.waits.filter((w) => this.actions.get(w.actionId)?.enabled);
    for (const id of Object.keys(this.state.nextAt)) {
      const a = this.actions.get(id);
      if (!a || a.trigger.kind !== 'schedule' || !a.enabled) delete this.state.nextAt[id];
    }
    for (const a of this.actions.values()) {
      if (a.enabled && this.enforceLifetime(a)) continue;
      if (a.enabled && a.trigger.kind === 'schedule' && this.state.nextAt[a.id] === undefined) this.armSchedule(a);
    }
    // Re-read board activity before restoring idle waits: a post may have arrived while this host was closed.
    if (this.deps.facts.boardLatestActivity) this.state.waits = this.state.waits.filter((wait) => {
      const trigger = this.actions.get(wait.actionId)?.trigger;
      return trigger?.kind !== 'event' || trigger.event !== 'group_project.board_idle';
    });
    for (const id of Object.keys(this.state.offlineDevices ?? {})) {
      if (this.deps.facts.deviceOnline?.(id) === true) delete this.state.offlineDevices![id];
    }
    this.syncRemoteWaits();
    this.restoreWaits();
    for (const action of this.actions.values()) this.armBoardIdle(action);
    this.saveState();
    this.tick();
  }

  stop(): void {
    this.timer.clear();
    this.timerExpectedWakeAt = null;
    this.suspendedAt = null;
    this.started = false;
    this.stopEpoch++;
    this.turnBatches.clear();
    this.branchChecks.clear();
    this.waitingSummaries.clear();
    this.lastAgentEvent.clear();
    for (const id of this.running.keys()) {
      this.cancelQueued(id, 'shutdown', 'Clubhouse closed before it started');
    }
    this.flushHistory();
  }

  /** Start persistence now rather than leaving shutdown records on the history debounce. */
  private flushHistory(): void {
    void this.deps.history.flush?.().catch(() => {
      // telemetry-exempt: the history store reports persistence failures
    });
  }

  /** Record the exact start of OS sleep; timers must not consume countdowns meanwhile. */
  suspend(): void {
    if (!this.started || this.suspendedAt !== null) return;
    this.reconcileClock();
    this.suspendedAt = this.now();
    // Keep the bounded timer: its first callback after wake also recovers a missing resume event.
  }

  /** Exclude sleep from inactivity waits, then catch up schedules and one-time actions as before. */
  resume(): void {
    if (!this.started) return;
    const beforeSleep = this.suspendedAt ?? this.lastClockAt;
    this.suspendedAt = null;
    this.reconcileClock(beforeSleep);
    this.tick();
  }

  /**
   * A bounded timer firing over a minute late is a silent sleep/clock jump (as in Scribe).
   * Preserve the countdown at the last observation, conservatively excluding at most one
   * extra timer step when no suspend event supplied the exact sleep start. Nothing is saved
   * about the clock itself: relaunch keeps the existing restore/missed-run rules.
   */
  private reconcileClock(beforeSleep?: number): void {
    if (!this.started || this.suspendedAt !== null) return;
    const now = this.now();
    const jumped = this.timerExpectedWakeAt !== null && now - this.timerExpectedWakeAt > CLOCK_JUMP_TOLERANCE_MS;
    if (beforeSleep !== undefined || jumped) {
      const since = Math.min(now, beforeSleep ?? this.lastClockAt);
      // Consume the gap before notifying observers, which may re-enter the engine.
      this.lastClockAt = now;
      this.timerExpectedWakeAt = null;
      for (const wait of [...this.state.waits]) {
        const action = this.actions.get(wait.actionId);
        const machine = this.remoteWaitMachine(wait);
        if (wait.pausedAt !== undefined || (machine && this.deps.facts.remoteSnapshotReady?.(machine) === false)) continue;
        if (!action || action.trigger.kind !== 'event' || !INACTIVITY_EVENTS.has(action.trigger.event)) continue;
        if (!this.canReadProjectWait(action, wait)) {
          this.settleWait(wait, false);
          continue;
        }
        // Re-check even waits whose deadline is still ahead: a cleared condition ends on wake.
        // Unknown device presence is not evidence of a change (the usual finishWait rule).
        if (!(wait.device && this.deps.facts.deviceOnline?.(wait.device.id) === undefined)
          && !this.conditionHolds(action, wait)) {
          this.settleWait(wait, false);
          continue;
        }
        wait.dueAt += Math.max(0, now - Math.max(since, wait.startedAt));
      }
      this.saveState();
    }
    // A backwards jump cannot subtract from a deadline or introduce a negative duration.
    this.lastClockAt = now;
  }

  // ── Reads ──

  list(): Action[] {
    return [...this.actions.values()].sort((a, b) => a.createdAt - b.createdAt);
  }

  get(id: string): Action | undefined {
    return this.actions.get(id);
  }

  canWatchAgentActivity(reader: ActionOwner): boolean {
    return this.deps.rights.checkSource(reader, { kind: 'event', event: 'agent.turn_ended', source: { kind: 'any' } }) === null;
  }

  canReadDevices(reader: ActionOwner): boolean {
    return this.deps.rights.checkSource(reader, { kind: 'event', event: 'device.online', source: { kind: 'device' } }) === null;
  }

  /** Passive recorded fields only. No receipt refresh, mutation, timers or put. */
  lastRunForDisplay(id: string): Pick<ActionRun, 'outcome' | 'startedAt'> | undefined {
    let latest: ActionRun | undefined;
    for (const run of this.deps.history.list(id)) if (!latest || run.startedAt > latest.startedAt) latest = run;
    return latest ? { outcome: latest.outcome, startedAt: latest.startedAt } : undefined;
  }

  history(id?: string, reader?: ActionOwner): ActionRun[] {
    const runs = this.deps.history.list(id);
    for (const run of runs) {
      for (const step of run.steps) {
        if (!step.remoteDelivery) continue;
        const receipt = this.deps.facts.remoteDelivery?.(run.owner, step.remoteDelivery);
        if (!receipt || receipt.updatedAt === step.remoteDelivery.updatedAt && receipt.state === step.remoteDelivery.state) continue;
        step.remoteDelivery = receipt;
        step.detail = receipt.state === 'delivered' ? 'Message accepted by the remote runtime (model processing is not confirmed)' : `Remote delivery ${receipt.state}${receipt.reason ? `: ${receipt.reason}` : ''}. delivery_id=${receipt.callId}`;
        if (['refused', 'expired', 'indeterminate'].includes(receipt.state)) { step.outcome = 'failed'; run.outcome = 'failed'; run.reason = step.detail; }
        run.deliveryUpdatedAt = this.now();
        this.deps.history.put(run);
      }
    }
    if (!reader) return runs;
    return runs.flatMap((stored) => {
      // A board's activity, and what it set off, only for a reader who may read that board now (#3672).
      const board = this.boardOfRun(stored);
      if (board !== undefined && !this.readsBoard(reader, board)) return [];
      const chain = stored.chain.filter((cause) => !this.hidesBoardCause(reader, cause));
      const run = chain.length === stored.chain.length ? stored : { ...stored, chain };
      if (run.externalSource === 'handoff_secret' && reader.kind !== 'user') return [];
      if (run.externalSource === 'annex_delivery' && reader.kind === 'agent'
        && (run.owner?.kind !== 'agent' || run.owner.agentId !== reader.agentId)) return [];
      if (run.trigger.sourceAgentId && this.deps.rights.checkSource(reader, {
        kind: 'event', event: 'agent.quick_finished', source: { kind: 'agent', agentId: run.trigger.sourceAgentId },
      })) return [];
      if (run.trigger.device !== undefined && !this.canReadDevices(reader)) return [];
      // Redacted to an empty agent list when it was recorded (a refused manual run, a queued run
      // cancelled, a run cut short): it names no source. A person reads it, as on the person
      // surfaces, which list history without a reader. No other reader gets a row through an
      // empty list (#3672). `reader` is the caller's authenticated scope: the MCP and remote
      // readers are only ever an agent or the Dispatcher. Redacted event lists are unchanged.
      if (run.trigger.agentIds?.length === 0 && run.trigger.events === undefined) {
        if (reader.kind !== 'user') return [];
        const steps = run.steps.filter((step) => !step.agentId || this.readsAgentTurns(reader, step.agentId));
        return [steps.length === run.steps.length ? run : { ...run, steps }];
      }
      if (run.trigger.events !== undefined) {
        const events = run.trigger.events.filter((event) => this.readableEvent(reader, event));
        if (!events.length) return [];
        if (events.length === run.trigger.events.length) return [run];
        const { reason: _reason, ...rest } = run;
        const steps = run.steps.filter((step) => !step.agentId || this.readableEvent(reader, {
          at: run.startedAt, event: 'agent.turn_ended', source: { kind: 'agent', agentId: step.agentId }, detail: '',
        }));
        return [{ ...rest, steps, chain: [], trigger: { ...run.trigger, at: run.startedAt, events, detail: this.eventDetail(events) } }];
      }

      if (run.trigger.agentIds === undefined) return [run];
      if (!this.canWatchAgentActivity(reader)) return [];
      const canRead = (agentId: string) => this.readsAgentTurns(reader, agentId);
      const agentIds = run.trigger.agentIds.filter(canRead);
      if (!agentIds.length) return [];
      const partial = agentIds.length !== run.trigger.agentIds.length;
      const steps = partial ? run.steps.filter((step) => !step.agentId || canRead(step.agentId)) : run.steps;
      const { reason, ...rest } = run;
      return [{
        ...rest, steps, chain: partial ? [] : run.chain,
        ...(steps.length === run.steps.length && reason !== undefined && { reason }),
        trigger: {
          ...run.trigger, agentIds, ...(partial && { at: run.startedAt }),
          detail: this.turnDetail(agentIds, run.trigger.detail?.startsWith('Failed turns:'), run.trigger.detail?.startsWith('Finished quick runs:')),
        },
      }];
    });
  }

  /** Whether the reader may read that agent's turns: it still exists, and its source check passes. */
  private readsAgentTurns(reader: ActionOwner, agentId: string): boolean {
    return this.deps.facts.agentExists(agentId)
      && !this.deps.rights.checkSource(reader, { kind: 'event', event: 'agent.turn_ended', source: { kind: 'agent', agentId } });
  }

  /**
   * The group board a run reports on (#3672): its Action's own source, or for an Action since
   * deleted, a run whose detail only a board event writes. '' when that board can't be known.
   */
  private boardOfRun(run: ActionRun): string | undefined {
    const action = this.actions.get(run.actionId);
    if (action) return action.trigger.kind === 'event' && action.trigger.source.kind === 'group_project' ? action.trigger.source.groupProjectId : undefined;
    return run.trigger.detail !== undefined && BOARD_DETAILS.has(run.trigger.detail) ? '' : undefined;
  }

  /**
   * An agent or the Dispatcher reads a board's activity only as the board read tools allow:
   * a current member on the group's host holding group_project.read, Ask first counting as no
   * (rights.ts). See Actions is no membership. People read everything, as before.
   */
  private readsBoard(reader: ActionOwner, groupProjectId: string): boolean {
    if (reader.kind !== 'agent' && reader.kind !== 'dispatcher') return true;
    return !!groupProjectId && this.deps.rights.checkSource(reader, {
      kind: 'event', event: 'group_project.message_posted', source: { kind: 'group_project', groupProjectId },
    }) === null;
  }

  /** A run's cause the reader may not see: a board watcher on a board it can't read. */
  private hidesBoardCause(reader: ActionOwner, actionId: string): boolean {
    const action = this.actions.get(actionId);
    return !!action && action.trigger.kind === 'event' && action.trigger.source.kind === 'group_project'
      && !this.readsBoard(reader, action.trigger.source.groupProjectId);
  }

  async recordExternalRun(run: ActionRun & { externalSource: NonNullable<ActionRun['externalSource']> }): Promise<void> {
    const prefix = run.externalSource === 'annex_delivery' ? 'annex-delivery:' : run.externalSource === 'handoff_secret' ? 'handoff-secret:' : undefined;
    if (!prefix || !run.actionId.startsWith(prefix) || run.id !== run.actionId || run.outcome === 'running' || this.get(run.actionId)
      || run.externalSource === 'handoff_secret' && run.owner?.kind !== 'user') {
      throw new Error('An external delivery receipt cannot create or replace an executable Action.');
    }
    if (!this.deps.history.flush) throw new Error('External receipts require durable history persistence.');
    this.deps.history.put(run);
    await this.deps.history.flush();
    this.deps.hooks?.changed?.();
  }

  /** The next time a schedule or one-time action runs, for the UI. */
  nextRunAt(id: string): number | undefined {
    const a = this.actions.get(id);
    if (!a?.enabled) return undefined;
    if (a.trigger.kind === 'once') return a.trigger.at;
    return this.state.nextAt[id];
  }

  isRunning(id: string): boolean {
    return this.running.has(id);
  }

  lastUse(): number | undefined { return this.state.lastUse; }

  recordUse(at: number): void {
    this.state.lastUse = at;
    this.saveState();
  }

  // ── Writes ──

  /** The agents and projects an action names must exist when it is saved. */
  private checkTargets(trigger: Action['trigger'], steps: ActionStep[]): void {
    const f = this.deps.facts;
    const agent = (id: string) => {
      if (!f.agentExists(id)) throw new ActionError('invalid_input', 'One of the agents it names isn’t in Clubhouse.');
    };
    const project = (id: string) => {
      if (!f.projectName(id)) throw new ActionError('invalid_input', 'One of the projects it names isn’t in Clubhouse.');
    };
    if (trigger.kind === 'event') {
      // A "when X is deleted" trigger may name an agent that is about to go.
      if (trigger.source.kind === 'agent' && trigger.event !== 'agent.deleted') agent(trigger.source.agentId);
      if (trigger.source.kind === 'project') project(trigger.source.projectId);
    }
    for (const s of steps) {
      if (s.kind === 'quick') {
        project(s.projectId);
        if (s.worktreeAgentId) agent(s.worktreeAgentId);
      } else if (s.kind === 'message' && parseAgentAddress(s.agentId).machine) {
        if (!f.remoteMessageTarget?.(s.agentId)) throw new ActionError('invalid_input', 'The remote message target is offline, unknown, or unsupported.');
      } else if (s.kind !== 'notify' && s.kind !== 'group_post') agent(s.agentId);
    }
  }

  /** Why the owner may not have this trigger and these steps, or null. */
  private refusal(owner: ActionOwner, trigger: ActionTrigger, steps: ActionStep[]): string | null {
    const source = this.deps.rights.checkSource(owner, trigger);
    if (source) return source;
    for (const step of steps) {
      const reason = this.deps.rights.checkStep(owner, step);
      if (reason) return reason;
    }
    return null;
  }

  /** Checked before the targets exist, so a refusal reads the same either way. */
  private checkRights(owner: ActionOwner, trigger: ActionTrigger, steps: ActionStep[]): void {
    const reason = this.refusal(owner, trigger, steps);
    if (reason) throw new ActionError('not_allowed', reason);
  }

  private checkCount(owner: ActionOwner): void {
    const max = this.deps.rights.maxActions(owner);
    if (max === null) return;
    const count = this.list().filter((a) => sameOwner(a.owner, owner)).length;
    if (count >= max) throw new ActionError('not_allowed', `That’s ${max} actions already, the most this owner can have. Delete one first.`);
  }

  create(input: unknown, owner: ActionOwner, opts: { subscription?: boolean; author?: ActionOwner } = {}): Action {
    const valid = assertActionInput(input, this.now());
    const canonical = this.deps.facts.canonicalAgentReference;
    if (canonical) {
      if (valid.trigger.kind === 'event' && valid.trigger.source.kind === 'agent') valid.trigger.source.agentId = canonical(valid.trigger.source.agentId);
      for (const step of valid.steps) {
        if ('agentId' in step) step.agentId = canonical(step.agentId);
        if (step.kind === 'quick' && step.worktreeAgentId) step.worktreeAgentId = canonical(step.worktreeAgentId);
      }
    }
    this.checkRights(owner, valid.trigger, valid.steps);
    const quickAccess = owner.kind === 'group_project' ? this.checkGroupAuthor(opts.author ?? { kind: 'user' }, valid.steps) : undefined;
    this.checkTargets(valid.trigger, valid.steps);
    this.checkCount(owner);
    if (opts.subscription && !isSubscriptionShape(valid, this.subscriberOf(owner))) {
      throw new ActionError('invalid_input', 'A subscription waits for an event and messages its owner.');
    }
    const now = this.now();
    const action: Action = {
      id: this.newId('act'),
      name: valid.name ?? suggestActionName(valid, this.names()),
      trigger: valid.trigger,
      steps: valid.steps,
      overlap: valid.overlap,
      owner,
      ...(quickAccess && { quickAccess }),
      enabled: valid.enabled,
      ...(valid.endsAt !== undefined && { endsAt: valid.endsAt }),
      ...(valid.maxRuns !== undefined && { maxRuns: valid.maxRuns }),
      ...(opts.subscription && { subscription: true as const }),
      createdAt: now,
      updatedAt: now,
    };
    this.actions.set(action.id, action);
    if (action.enabled && action.trigger.kind === 'schedule') this.armSchedule(action);
    this.armBoardIdle(action);
    this.armHeldState(action);
    this.persist();
    return action;
  }

  /**
   * Who an owner's subscriptions tell (#3042): an agent tells itself; the
   * Dispatcher, and Clubhouse's own upkeep (#3040), tell the Dispatcher. A
   * person has no inbox, so people use a notify step instead.
   */
  subscriberOf(owner: ActionOwner): string | undefined {
    if (owner.kind === 'agent') return owner.agentId;
    if (owner.kind === 'dispatcher' || owner.kind === 'app') return this.deps.facts.dispatcherAgentId?.();
    return undefined;
  }

  /**
   * Create a subscription (#3042): the owner is told when the event in
   * `trigger` happens, with its note. It is an ordinary action with one
   * message step to the owner, checked and counted like any other. Several
   * events in a row each tell the owner: runs queue, never skip.
   */
  subscribe(input: unknown, owner: ActionOwner): Action {
    const raw = (typeof input === 'object' && input !== null ? input : {}) as { trigger?: unknown; note?: unknown; name?: unknown; enabled?: unknown };
    const recipient = this.subscriberOf(owner);
    if (!recipient) throw new ActionError('not_allowed', 'Only agents and the Dispatcher can subscribe. Use a notify step to be told yourself.');
    const trigger = validateTrigger(raw.trigger);
    if (!trigger.ok) throw new ActionError('invalid_input', trigger.error);
    if (trigger.value.kind !== 'event') throw new ActionError('invalid_input', 'A subscription waits for something to happen, so it needs an event trigger. Use create_action for schedules.');
    if (raw.note !== undefined && raw.note !== null && typeof raw.note !== 'string') throw new ActionError('invalid_input', 'note must be text.');
    const names = this.names();
    const name = typeof raw.name === 'string' && raw.name.trim()
      ? raw.name
      : suggestSubscriptionName(trigger.value, names.agent(recipient) ?? 'you', names);
    return this.create({
      name,
      trigger: trigger.value,
      steps: [subscriptionStep(recipient, raw.note as string | undefined)],
      overlap: 'queue',
      ...(typeof raw.enabled === 'boolean' && { enabled: raw.enabled }),
    }, owner, { subscription: true });
  }

  /**
   * Give back the mark that builds before #4437 dropped on load, to an action
   * that still has a subscription's shape. Nothing else changes, so a wait in
   * progress is kept.
   */
  restoreSubscription(id: string): Action {
    const current = this.require(id);
    if (current.subscription || !isSubscriptionShape(current, this.subscriberOf(current.owner))) return current;
    const next: Action = { ...current, subscription: true };
    this.actions.set(id, next);
    this.persist();
    return next;
  }

  /** Replace an action's definition. The owner stays; rights are checked against it. */
  update(id: string, input: unknown, author: ActionOwner = { kind: 'user' }): Action {
    const current = this.require(id);
    const valid = assertActionInput(input, this.now());
    const canonical = this.deps.facts.canonicalAgentReference;
    if (canonical) {
      if (valid.trigger.kind === 'event' && valid.trigger.source.kind === 'agent') valid.trigger.source.agentId = canonical(valid.trigger.source.agentId);
      for (const step of valid.steps) {
        if ('agentId' in step) step.agentId = canonical(step.agentId);
        if (step.kind === 'quick' && step.worktreeAgentId) step.worktreeAgentId = canonical(step.worktreeAgentId);
      }
    }
    this.checkRights(current.owner, valid.trigger, valid.steps);
    this.checkPersonBoardAuthor(current.owner, [current.trigger, valid.trigger], author);
    const authorCeiling = current.owner.kind === 'group_project' ? this.checkGroupAuthor(author, valid.steps) : undefined;
    if (current.owner.kind === 'group_project' && current.quickAccess !== 'full_access' && valid.steps.some((step) => step.kind === 'quick')) throw new ActionError('not_allowed', 'This Action was not authorized to start quick agents.');
    this.checkTargets(valid.trigger, valid.steps);
    // An edit that doesn't say keeps the on/off state: it never quietly turns back on.
    const saysEnabled = typeof input === 'object' && input !== null && typeof (input as { enabled?: unknown }).enabled === 'boolean';
    const next: Action = {
      ...current,
      ...(authorCeiling && { quickAccess: current.quickAccess === 'full_access' && authorCeiling === 'full_access' ? 'full_access' as const : 'none' as const }),
      name: valid.name ?? suggestActionName(valid, this.names()),
      trigger: valid.trigger,
      steps: valid.steps,
      overlap: valid.overlap,
      endsAt: valid.endsAt,
      maxRuns: valid.maxRuns,
      enabled: saysEnabled ? valid.enabled : current.enabled,
      updatedAt: this.now(),
    };
    // A subscription stays one while it still waits for an event and tells its owner.
    if (current.subscription && !isSubscriptionShape(next, this.subscriberOf(current.owner))) delete next.subscription;
    // Edited: the old failure and the reason it was turned off no longer apply.
    delete next.problem;
    if (next.enabled) delete next.offReason;
    this.actions.set(id, next);
    if (next.enabled && this.enforceLifetime(next)) return this.require(id);
    this.dropWaits(id);
    this.cancelQueued(id, 'edited', 'The action was edited before this run started');
    delete this.state.nextAt[id];
    if (next.enabled && next.trigger.kind === 'schedule') this.armSchedule(next);
    this.armBoardIdle(next);
    if (next.trigger.kind === 'event' && next.trigger.event === 'agent.no_progress') this.armHeldState(next);
    this.persist();
    return next;
  }

  setEnabled(id: string, enabled: boolean, author: ActionOwner = { kind: 'user' }): Action {
    const current = this.require(id);
    // Turning it on checks rights again: what was allowed may not be now.
    if (enabled) this.checkRights(current.owner, current.trigger, current.steps);
    if (enabled) this.checkPersonBoardAuthor(current.owner, [current.trigger], author);
    if (enabled && current.owner.kind === 'group_project') {
      this.checkGroupAuthor(author, current.steps);
      if (current.quickAccess !== 'full_access' && current.steps.some((step) => step.kind === 'quick')) throw new ActionError('not_allowed', 'This Action was not authorized to start quick agents.');
    }
    const next: Action = { ...current, enabled, updatedAt: this.now() };
    if (enabled) {
      delete next.offReason;
      delete next.problem;
    }
    this.actions.set(id, next);
    if (enabled && this.enforceLifetime(next)) return this.require(id);
    if (!enabled) {
      this.dropWaits(id);
      this.cancelQueued(id, 'turned_off', 'The action was turned off before this run started');
      delete this.state.nextAt[id];
    } else if (next.trigger.kind === 'schedule') {
      // Turning it back on doesn't run the times it was off for.
      this.armSchedule(next);
    }
    this.armBoardIdle(next);
    if (enabled && !current.enabled) this.armHeldState(next);
    this.persist();
    return next;
  }

  /**
   * A person's watcher on a group board is made, edited and turned on only by a person
   * (#3672). An agent or the Dispatcher passes itself as the author, so it can't use a
   * person's reach to watch a board it can't read. Turning one off needs no one.
   */
  private checkPersonBoardAuthor(owner: ActionOwner, triggers: ActionTrigger[], author: ActionOwner): void {
    if (owner.kind !== 'user' || author.kind === 'user') return;
    if (triggers.some((t) => t.kind === 'event' && t.source.kind === 'group_project')) {
      throw new ActionError('not_allowed', 'Only a person can change a watcher a person set up on a group board.');
    }
  }

  private checkGroupAuthor(author: ActionOwner, steps: ActionStep[]): 'full_access' | 'none' {
    const ceiling = this.deps.rights.quickCeiling?.(author) ?? 'none';
    for (const step of steps) if (step.kind === 'quick') {
      const reason = this.deps.rights.checkStep(author, step);
      if (reason) throw new ActionError('not_allowed', reason);
      if (ceiling !== 'full_access') throw new ActionError('not_allowed', 'The author cannot authorize Full access quick agents.');
    }
    return ceiling;
  }

  remove(id: string): void {
    const action = this.require(id);
    this.actions.delete(id);
    if (this.state.lastFiredDate) delete this.state.lastFiredDate[id];
    if (this.state.throttleStarts) delete this.state.throttleStarts[id];
    if (this.state.hourlyStarts) delete this.state.hourlyStarts[id];
    if (this.state.idleFiredAt) delete this.state.idleFiredAt[id];
    this.idleVersions.delete(id);
    this.dropWaits(id);
    delete this.state.nextAt[id];
    // A run going now finishes; nothing queued behind it starts. The action is
    // gone, so these are observed as cancelled but not written to history.
    const queue = this.running.get(id);
    for (const q of queue?.splice(0) ?? []) {
      this.observe(action, {
        type: 'run', outcome: 'cancelled', trigger: q.trigger.kind, steps: 0, stepResults: [],
        chainDepth: q.chain.length, durationMs: 0, reasonCode: 'deleted',
      });
    }
    this.persist();
  }

  /** Delete this project's Actions and wait for durable storage before a deletion journal commits. */
  async removeGroupProjectActions(groupProjectId: string): Promise<void> {
    for (const action of this.list()) if (action.owner.kind === 'group_project' && action.owner.groupProjectId === groupProjectId) this.remove(action.id);
    await this.deps.storage.flush?.();
    await this.deps.history.purgeGroupProject?.(groupProjectId);
  }

  /** Drop runs waiting behind a running one, recording them as cancelled. */
  private cancelQueued(id: string, reasonCode: RunReasonCode, reason: string): void {
    const queue = this.running.get(id);
    const action = this.actions.get(id);
    if (!queue?.length || !action) return;
    for (const q of queue.splice(0)) this.recordOnly(action, q.trigger, q.chain, 'cancelled', reasonCode, reason, q.runId);
  }

  /** Run now, as a normal run. Works on an action that is off. Returns the run id. */
  runNow(id: string, author?: ActionOwner): string {
    const action = this.require(id);
    if (author && action.owner.kind === 'group_project') this.checkGroupAuthor(author, action.steps);
    this.observe(action, { type: 'trigger', trigger: 'manual' });
    return this.fire(action, { kind: 'manual', at: this.now(), detail: 'Run now' }, []);
  }

  private require(id: string): Action {
    const a = this.actions.get(id);
    if (!a) throw new ActionError('not_found', 'No action with that id.');
    return a;
  }

  private turnOff(action: Action, reason: string): void {
    if (!action.enabled && action.offReason === reason) return;
    const next: Action = { ...action, enabled: false, offReason: reason, updatedAt: this.now() };
    this.actions.set(action.id, next);
    // No save of its own: persist() below writes the dropped waits with the rest.
    this.dropWaits(action.id, false);
    this.cancelQueued(action.id, 'turned_off', reason);
    delete this.state.nextAt[action.id];
    this.persist();
    if (action.enabled && action.owner.kind !== 'app') this.deps.hooks?.turnedOff?.(next, reason);
  }

  private lifetimeReason(action: Action): string | null {
    if (action.trigger.kind === 'once') return null;
    if (action.endsAt !== undefined && this.now() >= action.endsAt) return 'Ended at the set time';
    if (action.maxRuns !== undefined && (action.runsUsed ?? 0) >= action.maxRuns) return `Reached its ${action.maxRuns}-run limit`;
    return null;
  }

  private enforceLifetime(action: Action): string | null {
    const reason = this.lifetimeReason(action);
    if (reason) this.turnOff(action, reason);
    return reason;
  }

  private localDate(): string {
    const date = new Date(this.now());
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  }

  private eventFilterReason(action: Action, includeDailyLimit = true): string | null {
    const t = action.trigger;
    if (t.kind !== 'event') return null;
    if (t.afterLocalTime) {
      const [hour, minute] = t.afterLocalTime.split(':').map(Number);
      const now = new Date(this.now());
      if (now.getHours() * 60 + now.getMinutes() < hour * 60 + minute) return `Before ${t.afterLocalTime} local time`;
    }
    const lastDate = this.state.lastFiredDate?.[action.id];
    if (includeDailyLimit && t.oncePerDay && lastDate && this.localDate() <= lastDate) return 'This calendar day or a later one already had a started run';
    return null;
  }

  // ── Persistence ──

  private persist(): void {
    this.writeAll();
    this.deps.hooks?.changed?.();
    if (this.started) this.armTimer();
  }

  private writeAll(): void {
    const { storage } = this.deps;
    if (storage.save) storage.save(this.list(), this.snapshotState());
    else {
      storage.saveActions(this.list());
      this.saveState();
    }
    this.fullWrites++;
  }

  private saveState(): void {
    this.deps.storage.saveState(this.snapshotState());
  }

  /** The state as it is now, detached from later changes. */
  private snapshotState(): EngineState {
    this.trimHourlyStarts();
    return {
      ...this.state, nextAt: { ...this.state.nextAt }, waits: this.state.waits.map((wait) => ({ ...wait })),
      ...(this.state.offlineDevices && { offlineDevices: Object.fromEntries(Object.entries(this.state.offlineDevices).map(([id, stretch]) => [id, { ...stretch, notifiedActionIds: [...stretch.notifiedActionIds] }])) }),
      ...(this.state.lastFiredDate && { lastFiredDate: { ...this.state.lastFiredDate } }),
      ...(this.state.throttleStarts && { throttleStarts: Object.fromEntries(Object.entries(this.state.throttleStarts).map(([id, times]) => [id, [...times]])) }),
      ...(this.state.hourlyStarts && { hourlyStarts: Object.fromEntries(Object.entries(this.state.hourlyStarts).map(([id, times]) => [id, [...times]])) }),
    };
  }

  /** Drop starts the hourly limit no longer counts, so the saved file doesn't grow. */
  private trimHourlyStarts(): void {
    const now = this.now();
    const starts = this.state.hourlyStarts ?? {};
    for (const [id, times] of Object.entries(starts)) {
      starts[id] = times.filter((t) => now - t < HOUR_MS);
      if (!starts[id].length) delete starts[id];
    }
  }

  // ── Clock ──

  private armSchedule(action: Action): void {
    if (action.trigger.kind !== 'schedule' || !this.actions.get(action.id)?.enabled) return;
    const parsed = parseCron(action.trigger.cron);
    const next = parsed.ok ? nextCronTime(parsed.spec, this.now()) : null;
    if (next && (action.endsAt === undefined || next.getTime() < action.endsAt)) this.state.nextAt[action.id] = next.getTime();
    else delete this.state.nextAt[action.id];
  }

  private armTimer(): void {
    if (!this.started || this.suspendedAt !== null) return;
    this.reconcileClock();
    this.timer.clear();
    this.timerExpectedWakeAt = null;
    let earliest = Infinity;
    for (const a of this.actions.values()) {
      if (!a.enabled) continue;
      if (a.endsAt !== undefined) earliest = Math.min(earliest, a.endsAt);
      if (a.trigger.kind === 'once') earliest = Math.min(earliest, a.trigger.at);
      const at = this.state.nextAt[a.id];
      if (at !== undefined) earliest = Math.min(earliest, at);
    }
    for (const w of this.state.waits) if (w.pausedAt === undefined && !this.branchChecks.has(w)) earliest = Math.min(earliest, w.dueAt);
    for (const batch of this.turnBatches.values()) earliest = Math.min(earliest, batch.dueAt);
    if (earliest === Infinity) return;
    const delay = this.timer.restart(earliest - this.now());
    this.timerExpectedWakeAt = this.now() + delay;
  }

  /** Run whatever is due: schedule times (with catch-up), one-time actions, and waits. */
  tick(): void {
    if (this.suspendedAt !== null) return;
    this.reconcileClock();
    const now = this.now();
    let dirty = false;
    for (const action of this.list()) {
      if (!action.enabled) continue;
      if (this.enforceLifetime(action)) continue;
      const t = action.trigger;
      if (t.kind === 'once' && t.at <= now) {
        // One-time actions delete themselves as they fire; the run stays in history.
        this.actions.delete(action.id);
        if (this.state.lastFiredDate) delete this.state.lastFiredDate[action.id];
        this.dropWaits(action.id);
        this.observe(action, { type: 'trigger', trigger: 'once' });
        this.fire(action, { kind: 'once', at: t.at, ...(now - t.at > SCHEDULE_GRACE_MS && { detail: 'Ran late: Clubhouse was closed or asleep at the set time' }) }, []);
        dirty = true;
        continue;
      }
      if (t.kind !== 'schedule') continue;
      const due = this.state.nextAt[action.id];
      if (due === undefined || due > now) continue;
      // Move on first, so a run's own write already holds the next time.
      this.armSchedule(action);
      const writes = this.fullWrites;
      this.runScheduleTimes(action, due, now);
      if (writes === this.fullWrites) dirty = true;
    }
    this.syncRemoteWaits();
    for (const wait of [...this.state.waits]) {
      if (wait.pausedAt === undefined && wait.dueAt <= now && !this.branchChecks.has(wait)) {
        const writes = this.fullWrites;
        this.finishWait(wait);
        if (writes === this.fullWrites) dirty = true;
      }
    }
    for (const [id, batch] of this.turnBatches) {
      if (batch.dueAt <= now) this.finishTurnBatch(id, batch);
    }
    if (dirty) {
      this.writeAll();
      this.deps.hooks?.changed?.();
    }
    if (this.started) this.armTimer();
  }

  private runScheduleTimes(action: Action, due: number, now: number): void {
    if (action.trigger.kind !== 'schedule') return;
    if (now - due <= SCHEDULE_GRACE_MS) {
      this.observe(action, { type: 'trigger', trigger: 'schedule' });
      this.fire(action, { kind: 'schedule', at: due }, []);
      return;
    }
    // Missed while the app was closed or the machine slept.
    const parsed = parseCron(action.trigger.cron);
    // The most recent missed times, newest last: "once" runs the latest, "each" the last 10.
    const missed = parsed.ok ? latestMissedTimes(parsed.spec, due, now, MAX_MISSED_RUNS) : [due];
    const rule = action.trigger.missed;
    this.observe(action, { type: 'catch_up', missed: missed.length, rule });
    if (rule === 'skip') {
      const n = missed.length;
      this.recordOnly(action, { kind: 'catch_up', at: missed[missed.length - 1] ?? due }, [], 'skipped', 'missed',
        `Skipped ${n === 1 ? 'a scheduled time' : `${n >= MAX_MISSED_RUNS ? `${MAX_MISSED_RUNS} or more` : n} scheduled times`} missed while Clubhouse was closed or asleep`);
      return;
    }
    const times = rule === 'once' ? missed.slice(-1) : missed;
    for (const at of times) {
      this.observe(action, { type: 'trigger', trigger: 'catch_up' });
      this.fire(action, { kind: 'catch_up', at, detail: 'Missed while Clubhouse was closed or asleep' }, [], { forceQueue: true });
    }
  }

  // ── Events ──

  /** Feed an app event in. Returns nothing; runs start asynchronously. */
  handleEvent(event: AppEvent, deletionWitness?: RemoteDeletionWitness): void {
    if (!this.started) return;
    this.reconcileClock();
    if (event.type === 'device.offline' || event.type === 'device.online') {
      const id = event.device.id.toLowerCase();
      if (event.type === 'device.offline') (this.state.offlineDevices ??= {})[id] ??= { since: this.now(), notifiedActionIds: [] };
      else {
        if (this.state.offlineDevices) delete this.state.offlineDevices[id];
        this.dropWaitsWhere((wait) => wait.device?.id.toLowerCase() === id && this.actions.get(wait.actionId)?.trigger.kind === 'event'
          && (this.actions.get(wait.actionId)?.trigger as EventTrigger).event === 'device.offline', true);
      }
      if (event.device.kind === 'computer') this.syncRemoteWaits({ id, online: event.type === 'device.online' });
      this.saveState();
      this.armTimer();
    }
    this.noteState(event);
    if ('agentId' in event && typeof event.agentId === 'string') {
      this.lastAgentEvent.set(event.agentId, event.type);
      this.lastNoProgressEvent.set(event.agentId, event.type);
      if (event.type === 'agent.waiting') {
        this.waitingSummaries.set(event.agentId, {
          ...(event.pendingQuestion && { pendingQuestion: event.pendingQuestion }),
          ...(event.pendingPermission && { pendingPermission: event.pendingPermission }),
        });
      } else if (event.type === 'turn.started' || event.type === 'turn.ended' || event.type === 'agent.asleep' || event.type === 'agent.deleted') {
        this.waitingSummaries.delete(event.agentId);
      }
    }
    if (event.type === 'turn.ended') this.lastTurnEnd.set(event.agentId, event.at);
    if (event.type === 'turn.started') {
      this.lastTurnStart.set(event.agentId, event.at);
      // A new turn cancels an idle wait quietly; the next turn end starts it again.
      this.dropWaitsWhere((w) => w.agentId === event.agentId && this.isIdleAction(w.actionId), true);
    }
    if (event.type === 'agent.asleep' || event.type === 'agent.deleted') {
      this.dropWaitsWhere((w) => w.agentId === event.agentId && this.isQueuedMessageAction(w.actionId), true);
    }
    if (event.type === 'agent.asleep' || event.type === 'agent.deleted' || event.type === 'agent.quick_finished') {
      this.dropWaitsWhere((w) => w.agentId === event.agentId && this.isNoProgressAction(w.actionId), false);
    }
    const occurrences = this.occurrencesFor(event);
    const chain = event.chain ?? [];
    for (const occ of occurrences) {
      if (event.type === 'agent.deleted' && deletionWitness?.target === event.agentId) occ.deletionWitness = deletionWitness;
      for (const action of this.list()) {
        if (!action.enabled || action.trigger.kind !== 'event') continue;
        if (action.trigger.event !== occ.kind) continue;
        if (occ.actionIds && !occ.actionIds.includes(action.id)) continue;
        if (!this.matchesSource(action.trigger, occ)) continue;
        this.onMatch(action, action.trigger, occ, chain);
      }
    }
    if (event.type === 'agent.deleted') this.agentDeleted(event.agentId, event.name);
  }

  /** Snapshot state is an observation, never a fabricated turn end or outcome. */
  handleRemoteAgentState(agentId: string, value: { status: string; detailed?: string }): void {
    if (!this.started || !parseAgentAddress(agentId).machine || !this.deps.facts.agentExists(agentId)) return;
    if (value.status !== 'running' || value.detailed !== 'idle') this.dropWaitsWhere((wait) => wait.agentId === agentId && this.isIdleAction(wait.actionId), true);
    if (value.status !== 'running' || !['needs_permission', 'waiting_input'].includes(value.detailed ?? '')) this.dropWaitsWhere((wait) => wait.agentId === agentId && this.actions.get(wait.actionId)?.trigger.kind === 'event'
      && (this.actions.get(wait.actionId)?.trigger as EventTrigger).event === 'agent.waiting', true);
    if (value.status !== 'running') return;
    if (value.detailed === 'needs_permission' || value.detailed === 'waiting_input') {
      this.handleEvent({ type: 'agent.waiting', agentId, via: 'hook', reason: value.detailed === 'needs_permission' ? 'permission' : 'question', at: this.now() });
    } else if (value.detailed === 'idle') {
      for (const action of this.list()) {
        const trigger = action.trigger;
        const occ: Occurrence = { kind: 'agent.idle', agentId, subject: this.agentSubject(agentId) };
        if (action.enabled && trigger.kind === 'event' && trigger.event === occ.kind && this.matchesSource(trigger, occ)) this.onMatch(action, trigger, occ, []);
      }
    } else if (value.detailed === 'tool_error') {
      this.handleEvent({ type: 'agent.error', agentId, via: 'hook', message: 'The paired computer reports a tool error.', at: this.now() });
    }
    this.armTimer();
  }

  private remoteWaitMachine(wait: PersistedWait): string | undefined {
    const trigger = this.actions.get(wait.actionId)?.trigger;
    const id = wait.agentId ?? wait.sourceAgentId ?? (trigger?.kind === 'event' && trigger.source.kind === 'agent' ? trigger.source.agentId : undefined);
    return id ? parseAgentAddress(id).machine : undefined;
  }

  /** Also repairs legacy waits and startup with unknown presence, without another poller. */
  private syncRemoteWaits(change?: { id: string; online: boolean }): void {
    let changed = false;
    for (const wait of this.state.waits) {
      const machine = this.remoteWaitMachine(wait);
      if (!machine) continue;
      const present = change?.id === machine ? change.online : this.state.offlineDevices?.[machine] ? false : this.deps.facts.deviceOnline?.(machine);
      const online = present === true && this.deps.facts.remoteSnapshotReady?.(machine) !== false;
      if (online !== true && wait.pausedAt === undefined) {
        wait.pausedAt = this.now();
        wait.pausedRemainingMs = Math.max(0, wait.dueAt - this.now());
        changed = true;
      } else if (online === true && wait.pausedAt !== undefined) {
        wait.dueAt = this.now() + (wait.pausedRemainingMs ?? Math.max(0, wait.dueAt - wait.pausedAt)) + REMOTE_RECONNECT_GRACE_MS;
        delete wait.pausedAt;
        delete wait.pausedRemainingMs;
        changed = true;
      }
    }
    if (changed) this.saveState();
  }

  /** Local queue facts carry identifiers and timing, never message bodies. */
  handleQueueTransition(event: LocalQueueTransition, chain: string[] = []): void {
    if (!this.started) return;
    this.reconcileClock();
    if (event.status !== 'queued') {
      const all = event.reason === 'clearContext' || event.reason === 'session_close';
      this.dropWaitsWhere((w) => this.isQueuedMessageAction(w.actionId) && w.agentId === event.agentId
        && (all || w.messageId === event.messageId), true);
      this.armTimer();
      return;
    }
    if (!event.messageId.trim() || event.messageId.length > 512 || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(event.messageId) || !this.deps.facts.agentExists(event.agentId)) return;
    const occ: Occurrence = {
      kind: 'agent.message_queued', agentId: event.agentId, messageId: event.messageId,
      projectId: this.deps.facts.agentProjectId(event.agentId), subject: this.agentSubject(event.agentId),
    };
    for (const action of this.list()) {
      if (!action.enabled || action.trigger.kind !== 'event' || action.trigger.event !== occ.kind) continue;
      if (this.matchesSource(action.trigger, occ)) this.onMatch(action, action.trigger, occ, chain);
    }
  }

  private isQueuedMessageAction(actionId: string): boolean {
    const trigger = this.actions.get(actionId)?.trigger;
    return trigger?.kind === 'event' && trigger.event === 'agent.message_queued';
  }

  private noteState(event: AppEvent): void {
    const next = event.type === 'agent.awake' || event.type === 'agent.asleep' ? { key: `agent:${event.agentId}`, value: event.type }
      : event.type === 'device.online' || event.type === 'device.offline' ? { key: `device:${event.device.id}`, value: event.type }
        : undefined;
    if (next && this.stateSince.get(next.key)?.value !== next.value) this.stateSince.set(next.key, { value: next.value, at: this.now() });
  }

  /**
   * A repeated report of a state that has held since its wait began keeps the first deadline, so
   * repeats can't postpone the run (#5501). Event-like kinds (turns, errors, posts, git, app and
   * project events) restart the wait on each one, as a trailing debounce. No-progress waits keep
   * the first deadline on turn starts and repeated wakes; only finished turns and commits reset it.
   */
  private keepsFirstDeadline(action: Action, wait: PersistedWait, occ: Occurrence): boolean {
    if (action.trigger.kind !== 'event') return false;
    const kind = action.trigger.event;
    const heldSince = (key: string, value: string) => {
      const since = this.stateSince.get(key);
      return !!since && since.value === value && since.at <= wait.startedAt;
    };
    switch (kind) {
      case 'agent.message_queued':
        return true;
      case 'agent.no_progress':
        return !occ.progress && this.conditionHolds(action, wait);
      // A new turn already drops an idle wait. Nothing reports the end of a wait on you, so its
      // current state decides.
      case 'agent.idle':
      case 'agent.waiting':
        return this.conditionHolds(action, wait);
      case 'agent.slept':
      case 'agent.woke':
        return !!wait.agentId && heldSince(`agent:${wait.agentId}`, kind === 'agent.slept' ? 'agent.asleep' : 'agent.awake')
          && this.conditionHolds(action, wait);
      case 'device.online':
      case 'device.offline':
        return !!wait.device && heldSince(`device:${wait.device.id}`, kind) && this.conditionHolds(action, wait);
      default:
        return false;
    }
  }

  private isIdleAction(actionId: string): boolean {
    const a = this.actions.get(actionId);
    return a?.trigger.kind === 'event' && a.trigger.event === 'agent.idle';
  }

  private isNoProgressAction(actionId: string): boolean {
    const a = this.actions.get(actionId);
    return a?.trigger.kind === 'event' && a.trigger.event === 'agent.no_progress';
  }

  private agentSubject(agentId: string, fallbackName?: string): string {
    return this.deps.facts.agentName(agentId) ?? fallbackName ?? 'An agent';
  }

  private occurrencesFor(event: AppEvent): Occurrence[] {
    const f = this.deps.facts;
    const agentOcc = (kind: ActionEventKind, agentId: string, name?: string): Occurrence => ({
      kind, agentId, projectId: f.agentProjectId(agentId), subject: this.agentSubject(agentId, name),
    });
    const noProgress = (agentId: string | undefined, progress = false): Occurrence[] =>
      agentId && f.agentExists(agentId) && f.isRunning(agentId)
        ? [{ ...agentOcc('agent.no_progress', agentId), progress }] : [];
    switch (event.type) {
      case 'agent.awake':
        return f.agentExists(event.agentId) ? [agentOcc('agent.woke', event.agentId), ...noProgress(event.agentId)] : [];
      case 'agent.asleep':
        return f.agentExists(event.agentId) ? [agentOcc('agent.slept', event.agentId)] : [];
      case 'agent.created':
      case 'agent.deleted': {
        const kind = event.type === 'agent.created' ? 'agent.created' : 'agent.deleted';
        return [{ kind, agentId: event.agentId, projectId: f.projectIdForPath(event.projectPath), subject: this.agentSubject(event.agentId, event.name) }];
      }
      case 'turn.started':
        return noProgress(event.agentId);
      case 'turn.ended': {
        if (!f.agentExists(event.agentId)) return [];
        const out = [agentOcc('agent.turn_ended', event.agentId), agentOcc('agent.idle', event.agentId), ...noProgress(event.agentId, true)];
        if (event.outcome === 'failed') out.push(agentOcc('agent.turn_failed', event.agentId));
        return out;
      }
      case 'agent.waiting':
        return f.agentExists(event.agentId) ? [agentOcc('agent.waiting', event.agentId)] : [];
      case 'agent.error':
        return f.agentExists(event.agentId) ? [agentOcc('agent.error', event.agentId)] : [];
      case 'agent.compacted':
        return f.agentExists(event.agentId) ? [agentOcc('agent.compacted', event.agentId)] : [];
      case 'agent.quick_finished':
        return f.agentExists(event.agentId) ? [agentOcc('agent.quick_finished', event.agentId, event.name)] : [];
      case 'helper.finished':
        // "A helper finishes" is about the parent.
        return f.agentExists(event.parentAgentId) ? [agentOcc('helper.finished', event.parentAgentId)] : [];
      case 'group_project.message_posted':
        return [{ kind: event.type, groupProjectId: event.groupProjectId, topic: event.topic, subject: 'A group project' }, { kind: 'group_project.board_idle', groupProjectId: event.groupProjectId, subject: 'A group project' }];
      case 'group_project.member_joined':
      case 'group_project.member_left':
        return [{ kind: event.type, groupProjectId: event.groupProjectId, memberAddress: event.memberAddress, subject: 'A group project' }];
      case 'git.commit':
      case 'git.branch_switched':
      case 'git.remote_updated': {
        const owner = f.repoOwner(event.repoPath);
        const agentId = event.type === 'git.commit' ? event.agentId ?? owner.agentId : undefined;
        if (agentId) this.lastNoProgressEvent.set(agentId, event.type);
        const progress = event.type === 'git.commit' ? noProgress(agentId, true) : [];
        if (!owner.projectId && !owner.agentId) return progress;
        const subject = owner.agentId ? `${this.agentSubject(owner.agentId)}’s worktree` : f.projectName(owner.projectId!) ?? 'A project';
        return [{ kind: event.type, agentId: owner.agentId, projectId: owner.projectId, branch: event.branch, repoPath: event.repoPath, subject }, ...progress];
      }
      case 'app.started':
        return [{ kind: 'app.started', subject: 'Clubhouse' }];
      case 'device.online':
      case 'device.offline':
        return [{ kind: event.type, device: event.device, subject: event.device.name }];
      case 'app.returned':
        return [{ kind: 'app.returned', subject: 'Clubhouse', actionIds: event.actionIds }];
      case 'project.added':
      case 'project.removed':
        return [{ kind: event.type, projectId: event.projectId, projectPath: event.projectPath, subject: f.projectName(event.projectId) ?? 'A project' }];
      default:
        return [];
    }
  }

  private matchesSource(trigger: EventTrigger, occ: Occurrence): boolean {
    // A fetch that moved many branches arrives as one event with branch `*`
    // (#2955): it can't satisfy a filter for one branch.
    if (trigger.branch && occ.branch !== trigger.branch) return false;
    const src = trigger.source;
    if (src.kind === 'group_project') return occ.groupProjectId === src.groupProjectId && (!src.topic || src.topic === occ.topic);
    if (src.kind === 'device') return !!occ.device
      && (!src.deviceId || src.deviceId.toLowerCase() === occ.device.id.toLowerCase())
      && (!src.deviceKind || src.deviceKind === occ.device.kind);
    if (src.kind === 'app') return true;
    if (src.kind === 'any') return !!occ.agentId;
    if (src.kind === 'agent') return occ.agentId === src.agentId;
    return occ.projectId === src.projectId;
  }

  private onMatch(action: Action, trigger: EventTrigger, occ: Occurrence, chain: string[]): void {
    const machine = occ.agentId ? parseAgentAddress(occ.agentId).machine : undefined;
    if (machine && (this.state.offlineDevices?.[machine] || this.deps.facts.deviceOnline?.(machine) === false)) return;
    if (machine && this.deps.rights.checkSource(action.owner, trigger, occ.deletionWitness)) return;
    // A post ends any quiet stretch being read, refused or not: a read begun earlier never arms later (#3672).
    if (trigger.event === 'group_project.board_idle') this.idleVersions.set(action.id, (this.idleVersions.get(action.id) ?? 0) + 1);
    // A refused board watch must not reveal activity through runs, coalescing records or waits (#3672).
    if (this.refusedBoardWatch(action, trigger)) return;
    const delayMs = trigger.delaySeconds !== undefined ? trigger.delaySeconds * 1000 : (trigger.delayMinutes ?? 0) * 60_000;
    if (occ.agentId && (this.deps.facts.isQuickAgent?.(occ.agentId) || (delayMs > 0 && trigger.source.kind === 'project'))
      && !this.canReadAgent(action.owner, occ.agentId)) return;
    // A refused device watch must not reveal activity through skipped runs or pending waits.
    if (trigger.source.kind === 'device' && this.deps.rights.checkSource(action.owner, trigger)) return;
    if (this.enforceLifetime(action)) return;
    if (this.eventFilterReason(action, !trigger.throttle)) return;
    if (trigger.event === 'device.offline' && occ.device) {
      const stretch = this.state.offlineDevices?.[occ.device.id.toLowerCase()];
      if (stretch?.notifiedActionIds.includes(action.id)) return;
      if (stretch) { stretch.notifiedActionIds.push(action.id); this.saveState(); }
    }
    if (trigger.source.kind === 'any' || trigger.coalesceSeconds !== undefined) {
      this.collectTurn(action, trigger, occ, chain);
      return;
    }
    const branchText = occ.branch === '*' ? 'many branches' : occ.branch;
    const detail = `${occ.subject} ${eventPhrase(occ.kind)}${branchText ? ` (${branchText})` : ''}`;
    this.observe(action, { type: 'trigger', trigger: 'event', event: trigger.event, delayed: delayMs > 0 });
    if (!delayMs) {
      const runTrigger: ActionRunTrigger = { kind: 'event', at: this.now(), detail,
        ...(occ.agentId && this.deps.facts.isQuickAgent?.(occ.agentId) && { sourceAgentId: occ.agentId }),
        ...(occ.device && { device: occ.device }),
      };
      if (occ.deletionWitness) this.deletionWitnesses.set(runTrigger, occ.deletionWitness);
      this.fire(action, runTrigger, chain);
      return;
    }
    const now = this.now();
    const existing = this.state.waits.find((w) => w.actionId === action.id && w.agentId === occ.agentId && w.messageId === occ.messageId && w.device?.id === occ.device?.id);
    if (existing && (existing.pausedAt !== undefined || this.keepsFirstDeadline(action, existing, occ))) return;
    const wait: PersistedWait = {
      actionId: action.id,
      ...(trigger.event === 'agent.deleted' && occ.deletionWitness && { deletionWitness: { ...occ.deletionWitness } }),
      ...(occ.agentId && { agentId: occ.agentId }),
      ...(occ.messageId && { messageId: occ.messageId }),
      ...(occ.agentId && (trigger.source.kind === 'project' || this.deps.facts.isQuickAgent?.(occ.agentId)) && { sourceAgentId: occ.agentId }),
      ...(occ.device && { device: occ.device }),
      ...this.recheckFields(trigger.event, occ),
      startedAt: now,
      dueAt: now + delayMs,
      chain,
      detail,
    };
    this.state.waits = this.state.waits.filter((w) => w !== existing);
    this.state.waits.push(wait);
    this.syncRemoteWaits();
    this.observe(action, { type: 'wait', what: existing ? 'restarted' : 'started', event: trigger.event });
    this.saveState();
    this.armTimer();
  }

  /**
   * A board watch whose owner isn't the group itself and may not read the board now:
   * not a current member on the host, or group_project.read isn't Allow (#3672).
   * Group-owned Actions keep their own checks and their recorded refusals.
   */
  private refusedBoardWatch(action: Action, trigger: ActionTrigger = action.trigger): boolean {
    return trigger.kind === 'event' && trigger.source.kind === 'group_project' && action.owner.kind !== 'group_project'
      && this.deps.rights.checkSource(action.owner, trigger) !== null;
  }

  private readableTurnAgent(action: Action, agentId: string): boolean {
    const facts = this.deps.facts;
    if (!facts.agentExists(agentId) || agentId === this.subscriberOf(action.owner)) return false;
    if (agentId === facts.dispatcherAgentId?.() || facts.isDispatcherOwnedAgent?.(agentId)) return false;
    return this.canReadAgent(action.owner, agentId);
  }

  private canReadAgent(owner: ActionOwner, agentId: string): boolean {
    return this.deps.rights.checkSource(owner, {
      kind: 'event', event: 'agent.turn_ended', source: { kind: 'agent', agentId },
    }) === null;
  }

  private turnDetail(agentIds: string[], failed = false, quick = false): string {
    const names = agentIds.slice(0, 20).map((id) => this.agentSubject(id).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').trim().slice(0, 80));
    const more = agentIds.length > names.length ? ` and ${agentIds.length - names.length} more agents` : '';
    const what = quick ? 'Finished quick runs' : failed ? 'Failed turns' : 'Finished turns';
    return `${what}: ${names.join(', ')}${more}`;
  }

  private eventDetail(events: ActionRunEvent[]): string {
    const details = events.slice(0, 20).map((event) => event.detail.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').trim().slice(0, 80));
    return `Events: ${details.join('; ')}${events.length > details.length ? ` and ${events.length - details.length} more events` : ''}`;
  }

  private readableEvent(owner: ActionOwner, event: ActionRunEvent): boolean {
    if (event.source.kind === 'agent' && event.event !== 'agent.deleted' && !this.deps.facts.agentExists(event.source.agentId)) return false;
    return this.deps.rights.checkSource(owner, { kind: 'event', event: event.event, source: event.source }, this.deletionWitnesses.get(event)) === null;
  }

  private deletionWitnessFor(trigger: ActionRunTrigger): RemoteDeletionWitness | undefined {
    const witness = this.deletionWitnesses.get(trigger);
    if (witness) return witness;
    for (const event of trigger.events ?? []) {
      const value = this.deletionWitnesses.get(event);
      if (value) return value;
    }
    return undefined;
  }

  /** Rebuild details from current rights, including after a queued handoff or an async step. */
  private readableTurnTrigger(action: Action, trigger: ActionRunTrigger): ActionRunTrigger | null {
    if (trigger.sourceAgentId && !this.canReadAgent(action.owner, trigger.sourceAgentId)) return null;
    if (action.trigger.kind === 'event' && action.trigger.source.kind === 'agent' && parseAgentAddress(action.trigger.source.agentId).machine
      && this.deps.rights.checkSource(action.owner, action.trigger, this.deletionWitnessFor(trigger))) return null;
    if (this.refusedBoardWatch(action)) return null;
    if (action.trigger.kind === 'event' && action.trigger.source.kind === 'device'
      && this.deps.rights.checkSource(action.owner, action.trigger)) return null;
    if (trigger.events !== undefined) {
      if (this.deps.rights.checkSource(action.owner, action.trigger, this.deletionWitnessFor(trigger))) return null;
      const events = trigger.events.filter((event) => this.readableEvent(action.owner, event));
      return events.length ? { ...trigger, events, detail: this.eventDetail(events) } : null;
    }
    if (trigger.kind !== 'event' || action.trigger.kind !== 'event' || action.trigger.source.kind !== 'any') return trigger;
    if (this.deps.rights.checkSource(action.owner, action.trigger)) return null;
    const agentIds = (trigger.agentIds ?? []).filter((id) => this.readableTurnAgent(action, id));
    return agentIds.length ? { ...trigger, agentIds, detail: this.turnDetail(agentIds, action.trigger.event === 'agent.turn_failed', action.trigger.event === 'agent.quick_finished') } : null;
  }

  private collectTurn(action: Action, trigger: EventTrigger, occ: Occurrence, chain: string[]): void {
    const batchKey = JSON.stringify([action.id, occ.device?.id ?? null]);
    const pending = this.turnBatches.get(batchKey);
    if (pending && pending.dueAt <= this.now()) {
      this.finishTurnBatch(batchKey, pending);
      action = this.actions.get(action.id) ?? action;
      if (!action.enabled || this.enforceLifetime(action) || this.eventFilterReason(action, !trigger.throttle)) return;
    }
    const refused = this.deps.rights.checkSource(action.owner, trigger, occ.deletionWitness);
    // Without the activity grant, even a per-turn skipped history entry would reveal activity.
    if (refused) return;
    const anyAgent = trigger.source.kind === 'any';
    const branchText = occ.branch === '*' ? 'many branches' : occ.branch;
    const event: ActionRunEvent = {
      at: this.now(), event: occ.kind,
      source: occ.device ? { kind: 'device', deviceId: occ.device.id, deviceKind: occ.device.kind }
        : occ.groupProjectId ? { kind: 'group_project', groupProjectId: occ.groupProjectId, ...(occ.topic && { topic: occ.topic }) }
        : occ.agentId ? { kind: 'agent', agentId: occ.agentId }
        : occ.projectId ? { kind: 'project', projectId: occ.projectId } : { kind: 'app' },
      detail: `${occ.subject} ${eventPhrase(occ.kind)}${branchText ? ` (${branchText})` : ''}`,
      ...(occ.device && { device: occ.device }),
    };
    if (occ.deletionWitness) this.deletionWitnesses.set(event, occ.deletionWitness);
    if (anyAgent ? !occ.agentId || !this.readableTurnAgent(action, occ.agentId) : !this.readableEvent(action.owner, event)) return;
    if (chain.includes(action.id) || chain.length >= MAX_CHAIN_DEPTH) {
      this.fire(action, {
        kind: 'event', at: this.now(), ...(occ.device && { device: occ.device }),
        ...(anyAgent ? { agentIds: [occ.agentId!] } : { events: [event] }),
      }, chain);
      return;
    }
    let batch = this.turnBatches.get(batchKey);
    if (!batch) {
      batch = {
        actionId: action.id, ...(occ.device && { device: occ.device }),
        startedAt: this.now(), dueAt: this.now() + (trigger.coalesceSeconds ?? DEFAULT_COALESCE_SECONDS) * 1000, members: new Map(),
      };
      this.turnBatches.set(batchKey, batch);
    }
    const key = anyAgent ? occ.agentId! : String(batch.members.size);
    const causes = batch.members.get(key)?.causes ?? new Set<string>();
    for (const id of chain) {
      if (causes.size >= MAX_CHAIN_DEPTH) break;
      causes.add(id);
    }
    batch.members.set(key, { event, causes });
    this.observe(action, { type: 'trigger', trigger: 'event', event: trigger.event, delayed: true });
    this.armTimer();
  }

  private finishTurnBatch(id: string, batch: EventBatch): void {
    this.turnBatches.delete(id);
    const action = this.actions.get(batch.actionId);
    if (!action?.enabled || action.trigger.kind !== 'event') return;
    // Refused since the batch began: it ends with no run and no record (#3672).
    if (this.refusedBoardWatch(action)) return;
    const anyAgent = action.trigger.source.kind === 'any';
    const members = [...batch.members.values()].filter(({ event }) => anyAgent
      ? event.source.kind === 'agent' && this.readableTurnAgent(action, event.source.agentId)
      : this.readableEvent(action.owner, event));
    const chain = [...new Set(members.flatMap((member) => [...member.causes]))];
    this.fire(action, {
      kind: 'event', at: batch.startedAt,
      ...(batch.device && { device: batch.device }),
      ...(anyAgent ? { agentIds: members.flatMap(({ event }) => event.source.kind === 'agent' ? [event.source.agentId] : []) }
        : { events: members.map((member) => member.event) }),
    }, chain);
  }

  /**
   * Whether a delayed trigger's condition still holds when its wait ends. Every
   * event kind is listed, so a new one has to choose. The rest fire on what
   * happened. Group membership and project add or remove are checked against
   * what the wait recorded (#5627); a branch switch is read from git, outside
   * this synchronous check (see finishWait). A quiet board needs no check: a new
   * post restarts its wait.
   */
  private conditionHolds(action: Action, wait: PersistedWait): boolean {
    if (action.trigger.kind !== 'event') return false;
    const f = this.deps.facts;
    const agentId = wait.agentId;
    const kind = action.trigger.event;
    switch (kind) {
      case 'device.online': return !!wait.device && f.deviceOnline?.(wait.device.id) === true;
      case 'device.offline': return !!wait.device && f.deviceOnline?.(wait.device.id) === false;
      case 'agent.message_queued': return !!agentId && !!wait.messageId && f.agentExists(agentId)
        && f.isMessageStillQueued?.(agentId, wait.messageId) === true;
      case 'agent.no_progress': return !!agentId && f.agentExists(agentId) && f.isRunning(agentId);
      case 'agent.slept': return !!agentId && (parseAgentAddress(agentId).machine && f.remoteSleeping ? f.remoteSleeping(agentId) : !f.isRunning(agentId));
      case 'agent.woke': return !!agentId && f.isRunning(agentId);
      // Still idle: no newer turn, and running or asleep only because it was idle (an automatic idle
      // sleep keeps e.g. the Dispatcher's idle upkeep). A Stop, another agent's sleep, a crash, an
      // exit or a deletion ends it; so does a sleep whose reason isn't known, as after a restart (#5506).
      case 'agent.idle': return !!agentId && f.agentExists(agentId)
        && (!parseAgentAddress(agentId).machine || f.remoteIdle?.(agentId) === true)
        && (this.lastTurnStart.get(agentId) ?? 0) <= wait.startedAt
        && (f.isRunning(agentId) || f.sleepReason?.(agentId) === 'idle');
      case 'agent.created': return !!agentId && f.agentExists(agentId);
      case 'agent.deleted': return !!agentId && !f.agentExists(agentId);
      case 'agent.waiting': return !!agentId && f.isWaiting?.(agentId) === true;
      case 'agent.turn_ended':
      case 'agent.turn_failed':
      case 'agent.error':
      case 'agent.compacted':
      case 'agent.quick_finished':
      case 'helper.finished':
      case 'group_project.message_posted':
      case 'group_project.board_idle':
      case 'git.commit':
      case 'git.branch_switched':
      case 'git.remote_updated':
      case 'app.started':
      case 'app.returned':
        return true;
      // Still a member after a join, still gone after a leave. A wait saved before #5627 names no
      // member, and a membership that can't be told now is no evidence it changed: both fire.
      case 'group_project.member_joined':
      case 'group_project.member_left': {
        if (!wait.groupProjectId || !wait.memberAddress) return true;
        const member = f.isGroupMember?.(wait.groupProjectId, wait.memberAddress);
        return member === undefined || member === (kind === 'group_project.member_joined');
      }
      // Still listed after an add; after a remove, neither the project nor its folder is back
      // (adding the folder again makes a new project id). Older waits name no project and fire.
      case 'project.added':
      case 'project.removed': {
        if (!wait.projectId || !f.projectExists) return true;
        if (kind === 'project.added') return f.projectExists(wait.projectId);
        return !f.projectExists(wait.projectId) && !(wait.projectPath && f.projectIdForPath(wait.projectPath));
      }
    }
    // Without strictNullChecks a missing case would fall through unnoticed; this makes it a type error.
    const unhandled: never = kind;
    return unhandled;
  }

  /**
   * The re-check fields for a new wait (#5627). A fetch that moved many branches (`*`) names no
   * branch to stay on, so it records none.
   */
  private recheckFields(kind: ActionEventKind, occ: Occurrence): Pick<PersistedWait, 'groupProjectId' | 'memberAddress' | 'projectId' | 'projectPath' | 'repoPath' | 'branch'> {
    switch (kind) {
      case 'group_project.member_joined':
      case 'group_project.member_left':
        return occ.groupProjectId && occ.memberAddress ? { groupProjectId: occ.groupProjectId, memberAddress: occ.memberAddress } : {};
      case 'project.added':
      case 'project.removed':
        return occ.projectId ? { projectId: occ.projectId, ...(occ.projectPath && { projectPath: occ.projectPath }) } : {};
      case 'git.branch_switched':
        return occ.repoPath && occ.branch && occ.branch !== '*' ? { repoPath: occ.repoPath, branch: occ.branch } : {};
      default:
        return {};
    }
  }

  /** Authorize before any live condition or worktree read, including legacy persisted waits. */
  private canReadProjectWait(action: Action, wait: PersistedWait): boolean {
    const agentId = wait.agentId ?? wait.sourceAgentId;
    return action.trigger.kind !== 'event' || action.trigger.source.kind !== 'project'
      || !agentId || this.canReadAgent(action.owner, agentId);
  }

  private finishWait(wait: PersistedWait, atLaunch = false): void {
    this.syncRemoteWaits();
    if (wait.pausedAt !== undefined) return;
    const action = this.actions.get(wait.actionId);
    if (action && !this.canReadProjectWait(action, wait)) {
      this.settleWait(wait, atLaunch);
      return;
    }
    if (wait.device && this.deps.facts.deviceOnline?.(wait.device.id) === undefined) {
      // Local sleep or reconnect is not evidence that the remote condition changed.
      wait.dueAt = this.now() + MAX_TIMER_MS;
      return;
    }
    if (this.branchChecks.has(wait)) return;
    if (action?.enabled && action.trigger.kind === 'event' && action.trigger.event === 'git.branch_switched'
      && wait.repoPath && wait.branch && this.deps.facts.currentBranch) {
      this.checkBranch(wait, wait.repoPath, wait.branch, atLaunch);
      return;
    }
    this.settleWait(wait, atLaunch);
  }

  /**
   * A branch switch's wait ends once git says which branch the repo is on (#5627). The wait stays
   * saved while the read runs, so a quit mid-read re-checks it at launch; the timer skips it. A
   * read whose wait was dropped (the Action edited, turned off, deleted or its wait restarted) or
   * that outlived an engine stop ends with nothing. Detached or unreadable is no evidence the
   * branch changed: it fires, as before.
   */
  private checkBranch(wait: PersistedWait, repoPath: string, branch: string, atLaunch: boolean): void {
    const token = ++this.branchCheckSeq;
    this.branchChecks.set(wait, token);
    void Promise.resolve()
      .then(() => {
        const action = this.actions.get(wait.actionId);
        if (!this.started || !this.state.waits.includes(wait) || !action || !this.canReadProjectWait(action, wait)) return null;
        return this.deps.facts.currentBranch?.(repoPath) ?? null;
      })
      .catch((): string | null => {
        // telemetry-exempt: the facts port reports its own read failures; an unread branch keeps the event's answer.
        return null;
      })
      .then((current) => {
        if (this.branchChecks.get(wait) !== token) return;
        this.branchChecks.delete(wait);
        if (!this.started || !this.state.waits.includes(wait)) return;
        this.settleWait(wait, atLaunch, current === null || current === branch);
        this.persist();
      });
  }

  private settleWait(wait: PersistedWait, atLaunch: boolean, branchHolds = true): void {
    this.state.waits = this.state.waits.filter((w) => w !== wait);
    const action = this.actions.get(wait.actionId);
    if (!action?.enabled) return;
    // Refused since the wait began: it ends with no run, no record and no idle time (#3672).
    if (this.refusedBoardWatch(action)) return;
    // Legacy waits have only agentId. Check before condition reads or history, and carry the
    // identity into fire/queued-delivery checks even when sourceAgentId was never saved (#5502).
    const sourceAgentId = action.trigger.kind === 'event' && action.trigger.source.kind === 'project'
      ? wait.agentId ?? wait.sourceAgentId : wait.sourceAgentId;
    if (action.trigger.kind === 'event' && action.trigger.event === 'group_project.board_idle') {
      (this.state.idleFiredAt ??= {})[action.id] = wait.startedAt;
      this.saveState();
    }
    const trigger: ActionRunTrigger = { kind: 'event', at: wait.startedAt, detail: wait.detail,
      ...(sourceAgentId && { sourceAgentId }),
      ...(wait.device && { device: wait.device }),
    };
    if (action.trigger.kind === 'event' && action.trigger.event === 'agent.deleted' && action.trigger.source.kind === 'agent'
      && action.trigger.source.agentId === wait.agentId && wait.deletionWitness) this.deletionWitnesses.set(trigger, wait.deletionWitness);
    if (!this.canReadProjectWait(action, wait)) {
      this.fire(action, trigger, wait.chain); // Records only a redacted rights refusal.
      return;
    }
    if (!branchHolds || !this.conditionHolds(action, wait)) {
      if (atLaunch || this.isNoProgressAction(action.id)) {
        this.observe(action, { type: 'wait', what: 'dropped', ...(action.trigger.kind === 'event' && { event: action.trigger.event }) });
        return;
      }
      this.observe(action, { type: 'wait', what: 'cancelled', ...(action.trigger.kind === 'event' && { event: action.trigger.event }) });
      this.recordOnly(action, trigger, wait.chain, 'cancelled', 'condition_changed',
        'What set it off no longer held when the wait ended');
      return;
    }
    this.observe(action, { type: 'wait', what: 'fired', ...(action.trigger.kind === 'event' && { event: action.trigger.event }) });
    if (wait.agentId && action.trigger.kind === 'event' && (action.trigger.event === 'agent.idle' || action.trigger.event === 'agent.no_progress' || action.trigger.event === 'agent.waiting')) {
      const delay = action.trigger.delaySeconds !== undefined ? action.trigger.delaySeconds * 1000 : (action.trigger.delayMinutes ?? 0) * 60_000;
      // #5505 moves dueAt across sleep while startedAt stays fixed. Recover active elapsed
      // from the remaining countdown, including ordinary timer lateness, without saved fields.
      const quietMs = Math.max(0, delay + this.now() - wait.dueAt);
      const id = stallText(wait.agentId, 200);
      const name = this.deps.facts.agentName(wait.agentId);
      const who = name ? `${stallText(name, 200)} (${id})` : id;
      const context = action.trigger.event === 'agent.waiting' ? 'waiting on user input or permission' : action.trigger.event === 'agent.no_progress' ? 'no progress' : 'idle';
      const last = (action.trigger.event === 'agent.no_progress' ? this.lastNoProgressEvent : this.lastAgentEvent).get(wait.agentId);
      const summary = `${who} has been quiet for ${Math.floor(quietMs / 60_000)}m (${context}; trigger: ${action.trigger.event}).${last ? ` Last observed: ${last}.` : ''}`;
      this.stallDeliveries.set(trigger, { agentId: wait.agentId, summary });
    }
    this.fire(action, trigger, wait.chain);
  }

  private async stallSummary(owner: ActionOwner, agentId: string, summary: string): Promise<StallDeliverySummary> {
    const allowed = () => this.started && this.canReadAgent(owner, agentId) && this.deps.facts.isWaiting?.(agentId) === true;
    if (!allowed()) return { summary };
    const sourceCurrent = this.deps.facts.stallAdmission?.(agentId) ?? (() => true);
    const cached = this.waitingSummaries.get(agentId);
    let pending: StallPendingSummary | undefined;
    try {
      pending = await this.deps.facts.pendingStallSummary?.(agentId);
    } catch {
      // telemetry-exempt: a transcript failure keeps the generic alert and still-waiting cached fallback.
    }
    // The transcript read may cross a permission change or a resolved question.
    if (!allowed() || !sourceCurrent()) return { summary };
    pending ??= this.waitingSummaries.get(agentId);
    const question = pending?.pendingQuestion?.questions[0];
    const permission = pending?.pendingPermission;
    const admission = question || permission ? () => allowed() && sourceCurrent() && this.waitingSummaries.get(agentId) === cached : undefined;
    if (question) {
      summary += ` Pending question: ${question.header ? `${stallText(question.header, 200)}: ` : ''}${stallText(question.prompt, 1000)}`;
      if (question.options?.length) summary += ` Options: ${question.options.slice(0, 4).map((option) => stallText(option.label, 200)).join(' | ')}`;
    } else if (permission) {
      summary += ` Pending permission: ${stallText(permission.title, 300, true)}${permission.detail ? ` — ${stallText(permission.detail, 600, true)}` : ''}`;
    }
    return { summary: stallText(summary, MAX_ALERT_SUMMARY_CHARS), ...(admission && { admission }) };
  }

  /**
   * A delayed Action watching an agent state that already holds starts its countdown when it is
   * created or turned on, as if the state had just been reported (#5504). It goes through onMatch,
   * so the same rights, lifetime and time checks apply. Not at app start: nothing records whether a
   * countdown already ran for the current stretch, so arming then could run twice for one stretch.
   * Only agent and project sources: any-agent sources group instead of waiting, and device presence
   * details aren't known here.
   */
  private armHeldState(action: Action): void {
    const trigger = action.trigger;
    if (!action.enabled || trigger.kind !== 'event' || trigger.coalesceSeconds !== undefined) return;
    if (!(trigger.delaySeconds || trigger.delayMinutes)) return;
    const f = this.deps.facts;
    const agentIds = trigger.source.kind === 'agent' ? [trigger.source.agentId]
      : trigger.source.kind === 'project' ? f.agentsInProject?.(trigger.source.projectId) ?? [] : [];
    for (const agentId of agentIds) {
      if (trigger.source.kind === 'project' && !this.canReadAgent(action.owner, agentId)) continue;
      if (!f.agentExists(agentId) || !this.agentStateHoldsNow(trigger.event, agentId)) continue;
      // The state holds now: with none seen this session, it counts from now, so a repeated report
      // keeps this countdown's deadline (#5501) rather than restarting it.
      if (trigger.event === 'agent.slept' || trigger.event === 'agent.woke') {
        const key = `agent:${agentId}`;
        if (!this.stateSince.has(key)) this.stateSince.set(key, { value: trigger.event === 'agent.slept' ? 'agent.asleep' : 'agent.awake', at: this.now() });
      }
      this.onMatch(action, trigger, { kind: trigger.event, agentId, projectId: f.agentProjectId(agentId), subject: this.agentSubject(agentId) }, []);
    }
  }

  /** Whether an agent is in the state an event kind reports, right now. False when it can't be told. */
  private agentStateHoldsNow(kind: ActionEventKind, agentId: string): boolean {
    const f = this.deps.facts;
    switch (kind) {
      case 'agent.slept': return parseAgentAddress(agentId).machine && f.remoteSleeping ? f.remoteSleeping(agentId) : !f.isRunning(agentId);
      case 'agent.woke':
      case 'agent.no_progress': return f.isRunning(agentId);
      case 'agent.waiting': return f.isWaiting?.(agentId) === true;
      case 'agent.idle': {
        if (parseAgentAddress(agentId).machine) return f.remoteIdle?.(agentId) === true;
        // #5506's idle: running, or asleep only because it went idle. And only if a turn ended in this
        // session after the last one started, so an agent asleep since launch arms after its next turn.
        const ended = this.lastTurnEnd.get(agentId);
        return (f.isRunning(agentId) || f.sleepReason?.(agentId) === 'idle')
          && ended !== undefined && ended >= (this.lastTurnStart.get(agentId) ?? 0);
      }
      default: return false;
    }
  }

  private armBoardIdle(action: Action): void {
    const trigger = action.trigger;
    if (!action.enabled || trigger.kind !== 'event' || trigger.event !== 'group_project.board_idle' || trigger.source.kind !== 'group_project' || !this.deps.facts.boardLatestActivity) return;
    // Checked before reading the board's activity and again after: no wait for a refused watch (#3672).
    if (this.refusedBoardWatch(action)) return;
    const version = this.idleVersions.get(action.id) ?? 0;
    void this.deps.facts.boardLatestActivity(trigger.source.groupProjectId).then((latest) => {
      if (!this.started || this.actions.get(action.id) !== action || (this.idleVersions.get(action.id) ?? 0) !== version) return;
      if (this.refusedBoardWatch(action)) return;
      const start = latest ?? action.createdAt;
      if ((this.state.idleFiredAt?.[action.id] ?? -1) >= start) return;
      this.state.waits = this.state.waits.filter((wait) => wait.actionId !== action.id);
      const delay = trigger.delaySeconds !== undefined ? trigger.delaySeconds * 1000 : (trigger.delayMinutes ?? 0) * 60_000;
      this.state.waits.push({ actionId: action.id, startedAt: start, dueAt: start + delay, chain: [], detail: 'A group project has a quiet board' });
      this.saveState();
      this.tick();
    }).catch(() => { /* telemetry-exempt: unavailable boards fail closed; a later post retries. */ });
  }

  /** On launch: waits that ended while the app was closed run once if they still hold, else are dropped. */
  private restoreWaits(): void {
    const now = this.now();
    for (const wait of [...this.state.waits]) {
      const action = this.actions.get(wait.actionId);
      if (action && !this.canReadProjectWait(action, wait)) {
        this.settleWait(wait, true);
      } else if (action && this.isQueuedMessageAction(wait.actionId) && !this.conditionHolds(action, wait)) {
        this.dropWaitsWhere((w) => w === wait, true);
      } else if (wait.pausedAt === undefined && wait.dueAt <= now) this.finishWait(wait, true);
    }
  }

  private dropWaits(actionId: string, save = true): void {
    for (const [key, batch] of this.turnBatches) {
      if (batch.actionId === actionId) this.turnBatches.delete(key);
    }
    this.dropWaitsWhere((w) => w.actionId === actionId, false, save);
  }

  private dropWaitsWhere(pred: (w: PersistedWait) => boolean, observe: boolean, save = true): void {
    const before = this.state.waits.length;
    const kept = this.state.waits.filter((w) => {
      if (!pred(w)) return true;
      const action = observe ? this.actions.get(w.actionId) : undefined;
      if (action) this.observe(action, { type: 'wait', what: 'cancelled', ...(action.trigger.kind === 'event' && { event: action.trigger.event }) });
      return false;
    });
    if (kept.length === before) return;
    this.state.waits = kept;
    if (save) this.saveState();
  }

  // ── Agent lifecycle ──

  private agentDeleted(agentId: string, name?: string): void {
    const label = this.deps.facts.agentName(agentId) ?? name ?? 'An agent';
    for (const action of this.list()) {
      const owner = action.owner;
      if (owner.kind === 'agent' && owner.agentId === agentId) {
        if (owner.helper) {
          // A helper's own actions go with it.
          this.remove(action.id);
          continue;
        }
        this.turnOff(action, `Turned off: ${label} was deleted`);
        continue;
      }
      if (action.enabled && actionReferencesAgent(action, agentId)) this.turnOff(action, `Turned off: ${label} was deleted`);
    }
  }

  // ── Runs ──

  private recordOnly(action: Action, trigger: ActionRunTrigger, chain: string[], outcome: 'skipped' | 'cancelled' | 'throttled', reasonCode: RunReasonCode, reason: string, runId = this.newId('run')): string {
    trigger = this.readableTurnTrigger(action, trigger) ?? this.redactedTrigger(trigger);
    const now = this.now();
    const run: ActionRun = { id: runId, actionId: action.id, owner: action.owner, trigger, chain, startedAt: now, endedAt: now, outcome, reason, steps: [] };
    if (action.owner.kind !== 'app') this.deps.history.put(run);
    this.observe(action, { type: 'run', outcome, trigger: trigger.kind, steps: 0, stepResults: [], chainDepth: chain.length, durationMs: 0, reason, reasonCode });
    this.deps.hooks?.changed?.();
    return run.id;
  }

  private underHourlyLimit(actionId: string): boolean {
    const now = this.now();
    return (this.state.hourlyStarts?.[actionId] ?? []).filter((t) => now - t < HOUR_MS).length < MAX_RUNS_PER_HOUR;
  }

  private recordHourlyStart(actionId: string): void {
    ((this.state.hourlyStarts ??= {})[actionId] ??= []).push(this.now());
  }

  private redactedTrigger(trigger: ActionRunTrigger): ActionRunTrigger {
    return {
      kind: trigger.kind, at: trigger.at,
      ...(trigger.device !== undefined && { device: null }),
      ...(trigger.events !== undefined ? { events: [] } : trigger.device === undefined ? { agentIds: [] } : {}),
    };
  }

  private throttleReason(action: Action): string | null {
    if (action.trigger.kind !== 'event' || !action.trigger.throttle) return null;
    const { maxRuns, perMinutes } = action.trigger.throttle;
    const starts = this.state.throttleStarts ??= {};
    starts[action.id] = (starts[action.id] ?? []).filter((at) => this.now() - at < perMinutes * 60_000);
    return starts[action.id].length >= maxRuns ? `Throttled: started ${maxRuns} runs in the last ${perMinutes} minutes` : null;
  }

  /** Start a run, or skip or queue it. Returns the run id. */
  private fire(action: Action, trigger: ActionRunTrigger, chain: string[], opts: { forceQueue?: boolean } = {}): string {
    if (action.trigger.kind === 'event' && action.trigger.source.kind === 'device' && trigger.device === undefined) {
      trigger = { ...trigger, device: null };
    }
    action = this.actions.get(action.id) ?? action;
    const readable = this.readableTurnTrigger(action, trigger);
    if (!readable) return this.recordOnly(action, this.redactedTrigger(trigger), [], 'skipped', 'rights_refused', 'The source permission or read access is no longer available');
    trigger = readable;
    if (chain.includes(action.id)) {
      this.observe(action, { type: 'limit', what: 'self', chainDepth: chain.length });
      return this.recordOnly(action, trigger, chain, 'skipped', 'self_trigger', 'It can’t set itself off');
    }
    if (chain.length >= MAX_CHAIN_DEPTH) {
      this.observe(action, { type: 'limit', what: 'chain', chainDepth: chain.length });
      return this.recordOnly(action, trigger, chain, 'skipped', 'chain_limit', `Stopped a chain of ${MAX_CHAIN_DEPTH} actions setting each other off`);
    }
    const throttled = this.throttleReason(action);
    if (throttled) return this.recordOnly(action, trigger, chain, 'throttled', 'throttled', throttled);
    const ended = this.enforceLifetime(action);
    if (ended) return this.recordOnly(action, trigger, chain, 'skipped', 'lifetime_limit', ended);
    const filtered = this.eventFilterReason(action);
    if (filtered) return this.recordOnly(action, trigger, chain, 'skipped', 'event_filter', filtered);
    const runId = this.newId('run');
    const queue = this.running.get(action.id);
    if (queue) {
      if ((action.overlap === 'queue' || opts.forceQueue) && queue.length < MAX_QUEUED_RUNS) {
        queue.push({ trigger, chain, runId, stopEpoch: this.stopEpoch });
        this.observe(action, { type: 'overlap', what: 'queued', trigger: trigger.kind });
        return runId;
      }
      this.observe(action, { type: 'overlap', what: 'skipped', trigger: trigger.kind });
      return this.recordOnly(action, trigger, chain, 'skipped', 'overlap', 'The last run was still going');
    }
    if (!this.underHourlyLimit(action.id)) {
      this.observe(action, { type: 'limit', what: 'hourly', chainDepth: chain.length });
      return this.recordOnly(action, trigger, chain, 'skipped', 'hourly_limit', `Ran ${MAX_RUNS_PER_HOUR} times in the last hour`);
    }
    this.running.set(action.id, []);
    this.execute(action, trigger, chain, runId, this.stopEpoch).catch(() => {
      // telemetry-exempt: execute settles its own run; this only keeps a rejection from going unhandled
    });
    return runId;
  }

  /** Run, then the next queued run. Whatever happens, the action never stays marked as running. */
  private async execute(action: Action, trigger: ActionRunTrigger, chain: string[], runId: string, runEpoch: number, queued = false): Promise<void> {
    let next: { action: Action; run: QueuedRun } | null = null;
    try {
      next = await this.runOnce(action, trigger, chain, runId, runEpoch, queued);
      // Recheck synchronously before finally deletes running so a microtask
      // enqueued while settling runOnce — or a synchronous observer re-entry
      // during a non-recursive nextQueued branch — cannot be dropped.
      let rechecks = 0;
      while (!next && (this.running.get(action.id)?.length ?? 0) > 0 && rechecks++ < MAX_QUEUED_RUNS) {
        next = this.nextQueued(action.id);
      }
    } finally {
      if (!next) this.running.delete(action.id);
    }
    if (next) await this.execute(next.action, next.run.trigger, next.run.chain, next.run.runId, next.run.stopEpoch, true);
  }

  /** One run. Returns the queued run to start next, if any. */
  private async runOnce(action: Action, trigger: ActionRunTrigger, chain: string[], runId: string, runEpoch: number, queued: boolean): Promise<{ action: Action; run: QueuedRun } | null> {
    const actionId = action.id;
    // A queued handoff can cross an await just before stop() drains the queue.
    if (queued && this.stopEpoch !== runEpoch) {
      this.recordOnly(action, trigger, chain, 'cancelled', 'shutdown', 'Clubhouse closed before it started', runId);
      this.flushHistory();
      return this.nextQueued(actionId);
    }
    action = this.actions.get(actionId) ?? action;
    const readable = this.readableTurnTrigger(action, trigger);
    if (!readable) {
      const reason = 'The source permission or read access is no longer available';
      this.recordOnly(action, this.redactedTrigger(trigger), [], 'cancelled', 'rights_refused', reason);
      return this.nextQueued(actionId);
    }
    trigger = readable;
    if (action.trigger.kind !== 'once' && this.actions.has(actionId)) {
      // A queued handoff crosses an await: edits and expiry can happen before it starts.
      action = this.require(actionId);
      const throttled = this.throttleReason(action);
      if (throttled) {
        this.recordOnly(action, trigger, chain, 'throttled', 'throttled', throttled);
        return this.nextQueued(actionId);
      }
      const ended = this.enforceLifetime(action);
      if (ended) {
        this.recordOnly(action, trigger, chain, 'cancelled', 'lifetime_limit', ended);
        return null;
      }
      const filtered = this.eventFilterReason(action);
      if (filtered) {
        this.recordOnly(action, trigger, chain, 'cancelled', 'event_filter', filtered);
        this.cancelQueued(actionId, 'event_filter', filtered);
        return null;
      }
      if (action.trigger.kind === 'event') {
        const date = this.localDate();
        const dates = this.state.lastFiredDate ??= {};
        if (!dates[actionId] || date > dates[actionId]) dates[actionId] = date;
        if (action.trigger.throttle) (this.state.throttleStarts![actionId] ??= []).push(this.now());
      }
      action = { ...action, runsUsed: (action.runsUsed ?? 0) + 1 };
      this.actions.set(actionId, action);
      this.recordHourlyStart(actionId);
      // One write for the whole start. Reaching a lifetime limit writes it while turning off.
      const writes = this.fullWrites;
      this.enforceLifetime(action);
      if (writes === this.fullWrites) this.persist();
    } else {
      this.recordHourlyStart(actionId);
      this.saveState();
    }
    const hidden = action.owner.kind === 'app';
    const run: ActionRun = { id: runId, actionId, owner: action.owner, trigger, chain, startedAt: this.now(), outcome: 'running', steps: [] };
    if (!hidden) this.deps.history.put(run);
    this.deps.hooks?.changed?.();

    let failure: string | undefined;
    let failureCode: RunReasonCode | undefined;
    let deliveryLoss: { outcome: 'uncertain' | 'expired' | 'cancelled'; reason: string; code: RunReasonCode } | undefined;
    // What it watches is checked again on every run too: a mechanical failure, like a step.
    const sourceRefused = this.deps.rights.checkSource(action.owner, action.trigger, this.deletionWitnessFor(trigger));
    if (sourceRefused) {
      failure = `Couldn’t run: ${sourceRefused}`;
      failureCode = 'rights_refused';
    }
    for (const step of sourceRefused ? [] : action.steps) {
      const currentTrigger = this.readableTurnTrigger(action, trigger);
      if (!currentTrigger) {
        run.trigger = this.redactedTrigger(trigger);
        failure = 'The source permission or read access is no longer available';
        failureCode = 'rights_refused';
        break;
      }
      trigger = currentTrigger;
      run.trigger = trigger;
      // Rights are checked again on every run: what was allowed may not be now.
      const refused = this.deps.rights.checkStep(action.owner, step);
      if (step.kind === 'quick' && action.owner.kind === 'group_project' && action.quickAccess !== 'full_access') {
        failure = 'Couldn’t run: This Action was not authorized to start quick agents.';
        failureCode = 'rights_refused';
        run.steps.push({ kind: step.kind, outcome: 'failed', detail: failure, refusal: 'rights_refused' });
        break;
      }
      if (refused) {
        failure = `Couldn’t run: ${refused}`;
        failureCode = 'rights_refused';
        run.steps.push({ kind: step.kind, outcome: 'failed', detail: refused, refusal: 'rights_refused' });
        break;
      }
      let result: ActionStepResult;
      let threw = false;
      const stepIndex = run.steps.length;
      let settlement: { delivery: ActionQueueSettlement; meta?: ActionQueueSettlementMeta } | undefined;
      const deliveryChanged = (delivery: ActionQueueSettlement, meta?: ActionQueueSettlementMeta) => {
        const receipt = run.steps[stepIndex];
        // Terminal 'uncertain' is immutable: ignore any later delivery callback for this step.
        if (receipt?.delivery === 'uncertain') return;
        if (settlement?.delivery === 'uncertain' && delivery !== 'uncertain') return;
        settlement = { delivery, ...(meta && { meta }) };
        if (!receipt) return;
        receipt.delivery = delivery;
        if (meta?.attemptId && !receipt.attemptId) receipt.attemptId = meta.attemptId;
        receipt.detail = delivery === 'delivered' ? 'Delivered the queued message'
          : delivery === 'uncertain' ? 'Delivery could not be confirmed'
            : delivery === 'expired' ? 'Queued message expired before delivery'
              : delivery === 'replaced' ? 'Queued message replaced by a newer message from this action'
                : 'Queued message dropped before delivery';
        run.deliveryUpdatedAt = this.now();
        if (delivery !== 'delivered') {
          const nextLoss: { outcome: 'uncertain' | 'expired' | 'cancelled'; reason: string; code: RunReasonCode } = delivery === 'uncertain'
            ? { outcome: 'uncertain', reason: receipt.detail, code: 'delivery_uncertain' }
            : delivery === 'expired'
              ? { outcome: 'expired', reason: receipt.detail, code: 'delivery_expired' }
              : {
                outcome: 'cancelled',
                reason: receipt.detail,
                code: delivery === 'replaced' ? 'delivery_replaced' : 'delivery_dropped',
              };
          const rank = (outcome: 'uncertain' | 'expired' | 'cancelled') => (outcome === 'uncertain' ? 3 : outcome === 'expired' ? 2 : 1);
          if (!deliveryLoss || rank(nextLoss.outcome) > rank(deliveryLoss.outcome)) {
            deliveryLoss = nextLoss;
          }
          if (run.outcome !== 'running' && run.outcome !== 'failed') {
            run.outcome = deliveryLoss.outcome;
            run.reason = deliveryLoss.reason;
            this.observe(action, {
              type: 'run', outcome: run.outcome, trigger: trigger.kind, steps: run.steps.length,
              stepResults: run.steps.map((s) => ({ kind: s.kind, outcome: s.outcome })),
              chainDepth: chain.length, durationMs: this.now() - run.startedAt, reasonCode: deliveryLoss.code,
            });
          }
        }
        if (!hidden) this.deps.history.put({ ...run, steps: [...run.steps] });
        this.deps.hooks?.changed?.();
      };
      try {
        const stall = this.stallDeliveries.get(trigger);
        result = await this.deps.steps.run(step, { action, runId, stepIndex, dispatcherAgentId: this.deps.facts.dispatcherAgentId?.(), chain: [...chain, actionId], trigger, deliveryChanged,
          ...(stall && {
            stallSummary: () => this.stallSummary(action.owner, stall.agentId, stall.summary),
            stallGenericSummary: stall.summary,
          }),
        });
      } catch (err) {
        // telemetry-exempt: recorded on the run and reported as a mechanical failure below
        threw = true;
        result = { kind: step.kind, outcome: 'failed', detail: err instanceof Error ? err.message : String(err) };
      }
      run.steps.push(result);
      if (settlement) deliveryChanged(settlement.delivery, settlement.meta);
      if (!hidden) this.deps.history.put({ ...run, steps: [...run.steps] });
      if (result.outcome === 'failed') {
        failure = result.detail;
        failureCode = result.refusal === 'rights_refused' ? 'rights_refused' : threw ? 'step_threw' : 'step_failed';
        break;
      }
    }

    run.endedAt = this.now();
    run.outcome = failure ? 'failed' : deliveryLoss?.outcome ?? 'done';
    if (failureCode === 'rights_refused') run.refusal = 'rights_refused';
    if (failure) run.reason = failure;
    else if (deliveryLoss) run.reason = deliveryLoss.reason;
    if (!hidden) this.deps.history.put({ ...run, steps: [...run.steps] });
    this.observe(action, {
      type: 'run',
      outcome: run.outcome,
      trigger: trigger.kind,
      steps: run.steps.length,
      stepResults: run.steps.map((s) => ({ kind: s.kind, outcome: s.outcome })),
      chainDepth: chain.length,
      durationMs: run.endedAt - run.startedAt,
      ...(failure && { reason: failure }),
      ...((failureCode ?? deliveryLoss?.code) && { reasonCode: failureCode ?? deliveryLoss?.code }),
    });

    const current = this.actions.get(actionId);
    if (!current) {
      // A one-time action, or one deleted during the run.
      if (failure && !hidden) this.deps.hooks?.failed?.(action, failure);
      this.deps.hooks?.changed?.();
    } else if (failure) {
      this.actions.set(actionId, { ...current, problem: failure });
      this.persist();
      if (!hidden) this.deps.hooks?.failed?.(current, failure);
    } else if (current.problem) {
      const next = { ...current };
      delete next.problem;
      this.actions.set(actionId, next);
      this.persist();
    } else {
      this.deps.hooks?.changed?.();
    }

    return this.nextQueued(actionId);
  }

  private nextQueued(actionId: string): { action: Action; run: QueuedRun } | null {
    const queue = this.running.get(actionId);
    const nextRun = queue?.shift();
    const latest = this.actions.get(actionId);
    if (!nextRun || !latest) return null;
    if (nextRun.stopEpoch !== this.stopEpoch) {
      this.recordOnly(latest, nextRun.trigger, nextRun.chain, 'cancelled', 'shutdown', 'Clubhouse closed before it started', nextRun.runId);
      this.flushHistory();
      return this.nextQueued(actionId);
    }
    const throttled = this.throttleReason(latest);
    if (throttled) {
      this.recordOnly(latest, nextRun.trigger, nextRun.chain, 'throttled', 'throttled', throttled);
      return this.nextQueued(actionId);
    }
    const ended = this.enforceLifetime(latest);
    if (ended) {
      this.recordOnly(latest, nextRun.trigger, nextRun.chain, 'cancelled', 'lifetime_limit', ended);
      return null;
    }
    if (!latest.enabled && nextRun.trigger.kind !== 'manual') {
      this.recordOnly(latest, nextRun.trigger, nextRun.chain, 'cancelled', 'turned_off', 'The action was turned off before this run started');
      for (const rest of queue?.splice(0) ?? []) this.recordOnly(latest, rest.trigger, rest.chain, 'cancelled', 'turned_off', 'The action was turned off before this run started');
      return null;
    }
    if (!this.underHourlyLimit(actionId)) {
      const reason = `Ran ${MAX_RUNS_PER_HOUR} times in the last hour`;
      for (const dropped of [nextRun, ...(queue?.splice(0) ?? [])]) {
        this.observe(latest, { type: 'limit', what: 'hourly', chainDepth: dropped.chain.length });
        this.recordOnly(latest, dropped.trigger, dropped.chain, 'skipped', 'hourly_limit', reason);
      }
      return null;
    }
    return { action: latest, run: nextRun };
  }
}
