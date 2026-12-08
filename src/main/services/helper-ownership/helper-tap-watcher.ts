/**
 * Shoulder taps: reminders to the agent in charge of a helper, so a helper
 * never waits unnoticed and its owner doesn't forget it.
 *
 * Watches the app event bus and chat events (nothing polls a CLI) and taps
 * the owner when a helper:
 *
 * - waits on a permission prompt or a question for WAITING_TAP_MS;
 * - runs with no output for SILENT_TAP_MS;
 * - finished a turn FINISHED_TAP_MS ago and has no hand_off and isn't disposed;
 * - fell asleep with uncommitted or unpushed work (checked when it sleeps).
 *
 * A tap is one message naming the helper, what it waits on, and the owner's
 * options. While the state lasts, taps repeat after TAP_BACKOFF_MS (5, 15,
 * 45 min), then every TAP_REPEAT_MS; a change of state starts over. Taps for
 * a sleeping owner wait for its wake (owner-delivery). The thresholds are
 * constants, not settings.
 *
 * It never answers a prompt and never sleeps, disposes or deletes anything.
 * Scribes are left out: their passes are managed by the scribe service.
 */

import type { ChatEvent } from '../../../shared/chat';
import type { DurableAgentConfig, WorktreeStatus } from '../../../shared/types';
import type { HelperOwnershipState, HelperOwnershipStatus } from '../../../shared/helper-ownership';
import { isDisposedAgent } from '../../../shared/agent-helpers';
import * as agentConfig from '../agent-config';
import { getAgentRuntime } from '../agent-runtime';
import { onChatEvent } from '../agent-runtime/chat-event-bus';
import { onAppEvent, type AppEvent } from '../app-event-bus';
import { knownAgent } from '../app-event-sources';
import { appLog } from '../log-service';
import { deliverToOwner, resolveHelperOwner, type HelperOwner, type OwnerDelivery } from './owner-delivery';
import { listPending, listRoutedQuestions } from './owner-inbox';

const MIN = 60_000;

/** Waiting on a prompt or a question this long taps the owner. */
export const WAITING_TAP_MS = 5 * MIN;
/** In a turn with no output this long taps the owner. */
export const SILENT_TAP_MS = 15 * MIN;
/** Finished this long with no hand_off taps the owner. */
export const FINISHED_TAP_MS = 10 * MIN;
/** Gaps after the first, second and third tap about the same state. */
export const TAP_BACKOFF_MS: readonly number[] = [5 * MIN, 15 * MIN, 45 * MIN];
/** The gap after that, for as long as the state lasts. */
export const TAP_REPEAT_MS = 120 * MIN;

/** The gap before the tap after `taps` taps. */
export function tapGap(taps: number): number {
  return TAP_BACKOFF_MS[taps - 1] ?? TAP_REPEAT_MS;
}

type WatchState = 'working' | 'waiting_permission' | 'waiting_owner' | 'finished' | 'idle' | 'asleep';

interface Watch {
  helperId: string;
  state: WatchState;
  since: number;
  lastOutputAt: number;
  taps: number;
  timer?: ReturnType<typeof setTimeout>;
  task?: string;
}

export interface TapWatcherDeps {
  now(): number;
  /** The helper's record, or null. */
  readHelper(helperId: string): Promise<DurableAgentConfig | null>;
  resolveOwner(helperId: string): Promise<HelperOwner | null>;
  deliver(ownerId: string, text: string, helper: { id: string; name: string }): Promise<OwnerDelivery>;
  /** Its chat or terminal state, or null when it isn't running. */
  liveState(helperId: string): string | null;
  /** A question routed to its owner is still open. */
  hasOpenRoutedQuestion(helperId: string): boolean;
  worktreeStatus(helperId: string): Promise<WorktreeStatus | null>;
  /** A parented agent this watches (not a scribe). */
  isWatchedHelper(agentId: string): boolean;
}

function projectPathOf(agentId: string): string | undefined {
  return knownAgent(agentId)?.projectPath;
}

const defaultDeps: TapWatcherDeps = {
  now: () => Date.now(),
  readHelper: async (helperId) => {
    const projectPath = projectPathOf(helperId);
    return projectPath ? agentConfig.getDurableConfig(projectPath, helperId).catch((): null => null) : null;
  },
  resolveOwner: (helperId) => resolveHelperOwner(helperId),
  deliver: (ownerId, text, helper) => deliverToOwner(ownerId, {
    kind: 'tap', text, routed: [{ fromClubhouse: true, text }], helperId: helper.id, helperName: helper.name,
  }),
  liveState: (helperId) => {
    const runtime = getAgentRuntime(helperId);
    return runtime?.isRunning() ? runtime.getState() : null;
  },
  hasOpenRoutedQuestion: (helperId) => listRoutedQuestions().some((q) => {
    if (q.helperId !== helperId) return false;
    const runtime = getAgentRuntime(helperId);
    return !!runtime?.isRunning() && runtime.hasPendingQuestion?.(q.requestId) !== false;
  }),
  worktreeStatus: async (helperId) => {
    const projectPath = projectPathOf(helperId);
    return projectPath ? agentConfig.getWorktreeStatus(projectPath, helperId).catch((): null => null) : null;
  },
  isWatchedHelper: (agentId) => {
    const known = knownAgent(agentId);
    return !!known?.parentAgentId && known.scribe !== true;
  },
};

let deps: TapWatcherDeps = defaultDeps;
const watches = new Map<string, Watch>();

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function minutes(ms: number): string {
  const m = Math.max(1, Math.round(ms / MIN));
  return m < 120 ? `${m} min` : `${Math.round(m / 60)} h`;
}

const WRAP_UP = 'or wrap it up: check its work in progress first (nothing uncommitted or unpushed), then hand_off and dispose_helper';

// ── State ───────────────────────────────────────────────────────────────────

function watchFor(helperId: string): Watch {
  let watch = watches.get(helperId);
  if (!watch) {
    const now = deps.now();
    watch = { helperId, state: 'idle', since: now, lastOutputAt: now, taps: 0 };
    watches.set(helperId, watch);
  }
  return watch;
}

function clearTimer(watch: Watch): void {
  if (watch.timer) clearTimeout(watch.timer);
  watch.timer = undefined;
}

function schedule(watch: Watch, at: number): void {
  clearTimer(watch);
  watch.timer = setTimeout(() => {
    watch.timer = undefined;
    void evaluate(watch.helperId);
  }, Math.max(0, at - deps.now()));
}

/** Enter a state: the tap count starts over, and its first check is scheduled. */
function enter(helperId: string, state: WatchState): void {
  const watch = watchFor(helperId);
  const now = deps.now();
  if (watch.state === state && state !== 'finished' && state !== 'asleep') return;
  watch.state = state;
  watch.since = now;
  watch.taps = 0;
  if (state === 'working') watch.lastOutputAt = now;
  clearTimer(watch);
  switch (state) {
    case 'working': schedule(watch, now + SILENT_TAP_MS); break;
    case 'waiting_permission':
    case 'waiting_owner': schedule(watch, now + WAITING_TAP_MS); break;
    case 'finished': schedule(watch, now + FINISHED_TAP_MS); break;
    case 'asleep': schedule(watch, now); break;
    case 'idle': break;
  }
}

function forget(helperId: string): void {
  const watch = watches.get(helperId);
  if (watch) clearTimer(watch);
  watches.delete(helperId);
}

// ── Checks ──────────────────────────────────────────────────────────────────

/** What a due check finds: a tap's text, a new state, or nothing to do. */
type Finding = { tap: string } | { become: WatchState } | { recheckAt: number } | null;

async function check(watch: Watch, helper: DurableAgentConfig): Promise<Finding> {
  const now = deps.now();
  const live = deps.liveState(watch.helperId);
  const name = helper.name;
  switch (watch.state) {
    case 'waiting_permission':
    case 'waiting_owner': {
      const stillWaiting = live === 'waiting_permission' || live === 'waiting_input' || deps.hasOpenRoutedQuestion(watch.helperId);
      if (!stillWaiting) return { become: live === null ? 'asleep' : live === 'idle' ? 'idle' : 'working' };
      if (live === 'waiting_permission') {
        return { tap: `has been waiting on a permission prompt for ${minutes(now - watch.since)}. Only a person can answer a permission prompt: it is in ${name}'s chat and the Helpers row. `
          + `Tell the person, redirect ${name} with send_message, ${WRAP_UP}.` };
      }
      return { tap: `has been waiting on a question for ${minutes(now - watch.since)}. Answer it with answer_helper_question (its requestId is in the question message), `
        + `pass it to the person with escalate: true, redirect ${name} with send_message, ${WRAP_UP}.` };
    }
    case 'working': {
      if (live === null) return { become: 'asleep' };
      // Its turn ended without the event being seen: idle, not silent.
      if (live === 'idle') return { become: 'idle' };
      if (live === 'waiting_permission') return { become: 'waiting_permission' };
      if (live === 'waiting_input') return { become: 'waiting_owner' };
      const silent = now - watch.lastOutputAt;
      if (silent < SILENT_TAP_MS) return { recheckAt: watch.lastOutputAt + SILENT_TAP_MS };
      return { tap: `has been running for ${minutes(silent)} with no output. Check on it (get_status, or read its chat), redirect it with send_message, ${WRAP_UP}.` };
    }
    case 'finished': {
      const handedOff = !!helper.handoff && Date.parse(helper.handoff.at) >= watch.since - 1000;
      if (handedOff) return null;
      return { tap: `finished ${minutes(now - watch.since)} ago and has no hand_off yet. Review its work, then record it with hand_off and dispose_helper, or give it more work.` };
    }
    case 'asleep': {
      if (live !== null) return null;
      const status = await deps.worktreeStatus(watch.helperId);
      const dirty = status?.uncommittedFiles.length ?? 0;
      const unpushed = status?.unpushedCommits.length ?? 0;
      if (dirty === 0 && unpushed === 0) return null;
      const parts = [
        dirty > 0 && `${dirty} uncommitted file${dirty === 1 ? '' : 's'}`,
        unpushed > 0 && `${unpushed} unpushed commit${unpushed === 1 ? '' : 's'}`,
      ].filter(Boolean).join(' and ');
      return { tap: `is asleep with ${parts}. Wake it to finish, take its changes and hand_off, or leave it as it is on purpose. Nothing is deleted automatically.` };
    }
    case 'idle':
      return null;
  }
}

/** Run a due check: tap the owner, move to the state found, or wait again. */
export async function evaluate(helperId: string): Promise<void> {
  const watch = watches.get(helperId);
  if (!watch) return;
  const state = watch.state;
  try {
    const helper = await deps.readHelper(helperId);
    if (!helper || isDisposedAgent(helper) || !helper.parentAgentId) { forget(helperId); return; }
    if (!watch.task && helper.pendingTask) watch.task = oneLine(helper.pendingTask);
    const finding = await check(watch, helper);
    // The state moved on while this checked: its own check is scheduled.
    if (watches.get(helperId) !== watch || watch.state !== state) return;
    if (!finding) return;
    if ('become' in finding) { enter(helperId, finding.become); return; }
    if ('recheckAt' in finding) { schedule(watch, finding.recheckAt); return; }
    const owner = await deps.resolveOwner(helperId);
    if (!owner) return;
    const text = `[Clubhouse] Shoulder tap: your helper ${helper.name} (${helper.id}) ${finding.tap}`;
    const delivery = await deps.deliver(owner.ownerId, text, { id: helper.id, name: helper.name });
    if (watches.get(helperId) !== watch || watch.state !== state) return;
    watch.taps++;
    schedule(watch, deps.now() + tapGap(watch.taps));
    appLog('core:orchestration', 'info', 'Shoulder tap', {
      meta: { helperId, ownerId: owner.ownerId, state, taps: watch.taps, delivery },
    });
  } catch (err) {
    // telemetry-exempt: logged; the next state change or event checks again
    appLog('core:orchestration', 'warn', 'Shoulder tap check failed', { meta: { helperId, error: errorText(err) } });
    if (watches.get(helperId) === watch && watch.state === state) schedule(watch, deps.now() + tapGap(Math.max(1, watch.taps)));
  }
}

// ── Events ──────────────────────────────────────────────────────────────────

function oneLine(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > 160 ? `${line.slice(0, 157)}...` : line;
}

export function handleAppEvent(event: AppEvent): void {
  if (!('agentId' in event) || typeof event.agentId !== 'string') return;
  const id = event.agentId;
  if (event.type === 'agent.deleted') { forget(id); return; }
  if (!deps.isWatchedHelper(id)) return;
  switch (event.type) {
    case 'turn.started': enter(id, 'working'); break;
    case 'agent.waiting': enter(id, event.reason === 'permission' ? 'waiting_permission' : 'waiting_owner'); break;
    case 'turn.ended': enter(id, 'idle'); break;
    case 'helper.finished': enter(id, 'finished'); break;
    case 'agent.asleep': enter(id, 'asleep'); break;
    case 'agent.awake': enter(id, 'idle'); break;
    default: break;
  }
}

export function handleChatEvent(event: ChatEvent): void {
  const watch = watches.get(event.agentId);
  if (!watch) {
    if (event.type === 'user_message' && deps.isWatchedHelper(event.agentId)) captureTask(watchFor(event.agentId), event);
    return;
  }
  if (event.type === 'user_message') captureTask(watch, event);
  if (event.type === 'permission_resolved' || event.type === 'question_resolved') {
    if (watch.state === 'waiting_permission' || watch.state === 'waiting_owner') enter(event.agentId, 'working');
    return;
  }
  // Output: the silence starts over, and a stuck helper's taps with it.
  watch.lastOutputAt = deps.now();
  if (watch.state === 'working' && watch.taps > 0) {
    watch.taps = 0;
    watch.since = watch.lastOutputAt;
    schedule(watch, watch.lastOutputAt + SILENT_TAP_MS);
  }
}

function captureTask(watch: Watch, event: Extract<ChatEvent, { type: 'user_message' }>): void {
  if (watch.task) return;
  const text = event.data.content.map((b) => (b.type === 'text' ? b.text : '')).join(' ');
  if (text.trim()) watch.task = oneLine(text);
}

// ── Reading ─────────────────────────────────────────────────────────────────

/** A helper's state as the Helpers row and Annex show it. */
export function helperOwnershipStatus(helperId: string, running: boolean): HelperOwnershipStatus {
  const watch = watches.get(helperId);
  const pendingTaps = listPending().filter((i) => i.kind === 'tap' && i.helperId === helperId).length;
  if (!running) return { state: 'asleep', since: watch?.state === 'asleep' ? watch.since : null, taps: watch?.state === 'asleep' ? watch.taps : 0, pendingTaps };
  if (!watch) return { state: 'idle', since: null, taps: 0, pendingTaps };
  let state: HelperOwnershipState;
  let since = watch.since;
  switch (watch.state) {
    case 'working':
      if (deps.now() - watch.lastOutputAt >= SILENT_TAP_MS) { state = 'stuck'; since = watch.lastOutputAt; }
      else state = 'working';
      break;
    case 'waiting_permission': state = 'waiting_permission'; break;
    case 'waiting_owner': state = 'waiting_owner'; break;
    default: state = 'idle';
  }
  return { state, since, taps: watch.taps, pendingTaps };
}

/** What it was asked to do, when seen this run. */
export function helperTask(helperId: string): string | null {
  return watches.get(helperId)?.task ?? null;
}

// ── Lifecycle ───────────────────────────────────────────────────────────────

let stop: (() => void) | null = null;

export function startHelperTapWatcher(): void {
  if (stop) return;
  const unsubs = [onAppEvent(handleAppEvent), onChatEvent(handleChatEvent)];
  stop = () => { for (const u of unsubs) u(); };
}

export function stopHelperTapWatcher(): void {
  stop?.();
  stop = null;
  for (const watch of watches.values()) clearTimer(watch);
  watches.clear();
}

export function _setTapWatcherDepsForTesting(next: Partial<TapWatcherDeps> | null): void {
  deps = next ? { ...defaultDeps, ...next } : defaultDeps;
}
