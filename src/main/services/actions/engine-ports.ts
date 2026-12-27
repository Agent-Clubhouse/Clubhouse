/**
 * What the Actions engine needs from outside, and what it keeps and reports: the clock, storage,
 * facts about agents and projects, the step runner, rights, and hooks. Types only.
 */
import type { QuotaTriggerState } from './quota-trigger';
import type { QuotaWindow } from '../../../shared/helper-routing';
import type { OrchestratorId } from '../../../shared/types';
import type { RemoteDeletionWitness } from './remote-deletion-witness';
import type {
  Action, ActionEventKind, ActionOwner, ActionRun, ActionRunTrigger, ActionStep, ActionStepKind, ActionStepResult, ActionTrigger, MissedRunRule,
} from '../../../shared/actions';
import type { AnnexDeliveryStatus } from '../../../shared/annex-delivery';
import type { ActionQueueSettlement, ActionQueueSettlementMeta } from '../../../shared/chat';
import type { AgentSleepInfo } from '../../../shared/types';
import type { PendingPermissionSummary, PendingQuestionSummary } from '../agent-runtime/pending-interaction-summary';

/** Live read-only data; never part of a saved Action, wait or run. */
export interface StallPendingSummary {
  pendingQuestion?: PendingQuestionSummary;
  pendingPermission?: PendingPermissionSummary;
}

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

export interface FailoverLedgerEntry {
  lastFailoverAt: number;
  recentProviders: Array<{ provider: OrchestratorId; at: number }>;
}

export interface FailoverLedger {
  get(target: string): FailoverLedgerEntry | undefined;
  record(target: string, provider: OrchestratorId, now: number): Promise<void>;
}

export interface EngineState {
  quotaState?: Record<string, QuotaTriggerState>;
  failoverLedger?: Record<string, FailoverLedgerEntry>;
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
  saveState(state: EngineState): void;
  /** Both in one write, so a crash can't keep one without the other (#6133). */
  save(actions: Action[], state: EngineState): void;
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
  quota?: { windows(provider: string): readonly QuotaWindow[]; staleMs: number };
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
  failoverLedger?: FailoverLedger;
  stillAllowed?: () => boolean;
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
  dryRun?(step: ActionStep, ctx: StepContext): Promise<ActionStepResult>;
  auditFailoverRefusal?(step: Extract<ActionStep, { kind: 'failover_provider' }>, ctx: StepContext): Promise<void>;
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
export type ObservationBody = WithoutAction<EngineObservation>;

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
