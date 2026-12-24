/**
 * Who is in charge of a helper, and getting things to them.
 *
 * Whoever starts a helper owns it. A helper's questions, its reports and
 * Clubhouse's shoulder taps about it go to that owner, not straight to the
 * person:
 *
 * - An owner that is running gets them now (busy owners in a batch, #2414).
 * - An owner that is asleep gets them when it next wakes: they wait in the
 *   owner inbox, which survives a restart. Only the Dispatcher is woken for
 *   them, as any agent's message to it already does (#3037). No other owner
 *   is woken.
 * - An owner whose terminal waits for an answer gets them when that is over,
 *   or with its next turn. A new question goes to the person instead.
 * - An owner that may already have an item (its terminal didn't confirm the
 *   send, or a chat Restart cut it off) gets it again, marked as a possible repeat: a lost report is worse.
 *   After MAX_UNCONFIRMED_SENDS it waits for the owner's next wake.
 * - An owner that is gone (disposed, or its record unreadable) or can't use
 *   Clubhouse tools hands its helpers' items to its own owner, and from the
 *   top of the chain to the Dispatcher.
 * - When an owner stays asleep with items waiting for OWNER_ASLEEP_REPORT_MS,
 *   the Dispatcher gets one message naming it, so it can wake it (if it holds
 *   the grant) or tell the person.
 *
 * Nothing here answers a prompt, or sleeps, disposes or deletes an agent.
 */

import { randomUUID } from 'crypto';
import type { RoutedMessagePart } from '../../../shared/chat';
import type { DurableAgentConfig } from '../../../shared/types';
import { isDisposedAgent } from '../../../shared/agent-helpers';
import * as agentConfig from '../agent-config';
import { agentRegistry } from '../agent-registry';
import { getAgentRuntime } from '../agent-runtime';
import { isAgentStoppingError } from '../agent-runtime/agent-stopping';
import { isAgentWaitingError, MAY_REPEAT, mayHaveLanded, onWaitOver } from '../agent-runtime/terminal-input-guard';
import { onAppEvent } from '../app-event-bus';
import { knownAgent } from '../app-event-sources';
import { findParent } from '../helper-index';
import { appLog } from '../log-service';
import { mcpCallAccess } from '../clubhouse-mcp/mcp-call-gate';
import { holdsGrant } from '../clubhouse-mcp/grant-check';
import { deliverHelperUpdate } from '../clubhouse-mcp/tools/helper-delivery';
import { isDispatcherCoordinatorId as isDispatcherAgentId } from '../clubhouse-mcp/dispatcher-gate';
import { isDispatcherEnabled } from '../dispatcher/dispatcher-settings';
import {
  countUnconfirmed, enqueueForOwner, inboxNow, listPending, markReported, pendingForOwner, removePending, wasReported,
  getRoutedQuestion, deleteRoutedQuestion, type InboxItem, type InboxItemKind,
} from './owner-inbox';
import { errorText } from '../../../shared/error-text';

/** An owner asleep this long with items waiting is named to the Dispatcher, once. */
export const OWNER_ASLEEP_REPORT_MS = 2 * 60 * 60 * 1000;
/** Unconfirmed sends of one item before turns stop sending it again: the first and two repeats. */
export const MAX_UNCONFIRMED_SENDS = 3;
/** Tries of one item in one drain that is asked again while it runs. */
const MAX_DRAIN_TRIES = 3;
/** How far up an owner chain is followed before the Dispatcher takes over. */
const MAX_CHAIN = 8;

export interface HelperOwner {
  ownerId: string;
  ownerName: string;
  /** The Dispatcher took it: the helper's own owner chain had nobody who could. */
  fallback?: 'dispatcher';
}

/**
 * The Dispatcher's service and delivery are loaded when used: they import
 * agent-system, which reaches this module through chat-spawn's question
 * router, so a static import would be a cycle (see dispatcher-gate).
 */
const dispatcherService = () => import('../dispatcher/dispatcher-service');
const dispatcherDelivery = () => import('../clubhouse-mcp/tools/dispatcher-delivery');

function projectPathOf(agentId: string): string | undefined {
  return agentRegistry.get(agentId)?.projectPath ?? knownAgent(agentId)?.projectPath;
}

function isRunning(agentId: string): boolean {
  return !!getAgentRuntime(agentId)?.isRunning();
}

/**
 * Whether this owner can take a helper's items. A running owner must be able
 * to call Clubhouse tools and message its helpers. A sleeping one is checked
 * when it wakes: its items wait for it.
 */
function canAnswer(ownerId: string, projectPath: string): boolean {
  return !isRunning(ownerId) || canAnswerNow(ownerId, projectPath);
}

/**
 * Whether a running owner can answer its helpers' questions now: it can call
 * Clubhouse tools and holds answer_helper_question's grant (agent.message on
 * its helpers). A sleeping owner's queued questions are held to this on wake.
 */
function canAnswerNow(ownerId: string, projectPath?: string): boolean {
  if (isDispatcherAgentId(ownerId)) return true;
  if (mcpCallAccess(ownerId, agentRegistry.get(ownerId)?.projectPath ?? projectPath ?? projectPathOf(ownerId)) !== 'open') return false;
  return holdsGrant(ownerId, 'agent.message', { kind: 'agent', relations: ['my_helper'] });
}

/**
 * How queued questions join the helper-question lifecycle. helper-question-tools
 * registers it (it imports this module, so this one can't import it back).
 */
export interface QueuedQuestionLifecycle {
  /** The owner woke unable to answer: its open questions go to the next owner up, or the person. */
  passUp(ownerId: string, why: string): Promise<void>;
  /** The owner now holds questions: if it stops before answering, they go up. */
  watch(ownerId: string): void;
}

let questionLifecycle: QueuedQuestionLifecycle | null = null;

export function setQueuedQuestionLifecycle(next: QueuedQuestionLifecycle | null): void {
  questionLifecycle = next;
}

async function dispatcherOwner(): Promise<HelperOwner | null> {
  if (!isDispatcherEnabled()) return null;
  const { getDispatcherAgentId, dispatcherDisplayName } = await dispatcherService();
  const id = getDispatcherAgentId();
  if (!id) return null;
  return { ownerId: id, ownerName: dispatcherDisplayName('work'), fallback: 'dispatcher' };
}

/**
 * The agent in charge of a helper now: its parent, else the nearest owner up
 * its chain that can take it, else the Dispatcher. Null when the agent has no
 * parent, or nobody can take it (the Dispatcher is off).
 * `skip`: owners known not to answer (one that just exited, say).
 */
export async function resolveHelperOwner(helperId: string, skip: ReadonlySet<string> = new Set()): Promise<HelperOwner | null> {
  const projectPath = projectPathOf(helperId);
  if (!projectPath) return null;
  const helper = await agentConfig.getDurableConfig(projectPath, helperId).catch((): null => null);
  if (!helper?.parentAgentId) return null;
  return resolveFrom(projectPath, helper, skip);
}

/** As resolveHelperOwner, starting from a config already read. */
export async function resolveFrom(projectPath: string, helper: DurableAgentConfig, skip: ReadonlySet<string> = new Set()): Promise<HelperOwner | null> {
  let path = projectPath;
  let current: DurableAgentConfig = helper;
  for (let depth = 0; depth < MAX_CHAIN; depth++) {
    if (!current.parentAgentId) break;
    if (isDispatcherAgentId(current.parentAgentId) && !skip.has(current.parentAgentId)) {
      const d = await dispatcherOwner();
      if (d) return { ownerId: d.ownerId, ownerName: d.ownerName };
      break;
    }
    const found = await findParent(path, current).catch((): null => null);
    if (!found) break;
    const parent = found.config;
    if (!isDisposedAgent(parent) && !skip.has(parent.id) && canAnswer(parent.id, found.projectPath)) {
      return { ownerId: parent.id, ownerName: parent.name };
    }
    path = found.projectPath;
    current = parent;
  }
  const d = await dispatcherOwner();
  return d && !skip.has(d.ownerId) ? d : null;
}

// ── Delivery ────────────────────────────────────────────────────────────────

/** Kept like `queued`: `unconfirmed`, but the owner may already have it; `failed`, as sending it to a running owner went wrong. */
export type OwnerDelivery = 'delivered' | 'queued' | 'unconfirmed' | 'failed';

export interface OwnerMessage {
  kind: InboxItemKind;
  text: string;
  routed?: RoutedMessagePart[];
  helperId?: string;
  helperName?: string;
  questionId?: string;
}

/**
 * Wake-and-deliver to the Dispatcher, as the Dispatcher itself (waking yourself needs no grant).
 * `admission`: checked right before delivery and before a wake.
 */
async function deliverToTheDispatcher(dispatcherId: string, message: OwnerMessage, admission?: () => boolean): Promise<boolean> {
  const [{ deliverToDispatcher }, { dispatcherDisplayName }] = await Promise.all([dispatcherDelivery(), dispatcherService()]);
  const delivery = await deliverToDispatcher({
    senderId: dispatcherId,
    targetId: dispatcherId,
    targetName: dispatcherDisplayName('work'),
    text: message.text,
    routed: message.routed ?? [{ fromClubhouse: true, text: message.text }],
    taskId: `helper_owner_${message.kind}_${randomUUID().slice(0, 8)}`,
    submit: true,
    toolName: `helper_owner_${message.kind}`,
    args: {},
    fromAction: true,
    ...(admission && { admission }),
    ...(message.kind === 'tap' && { messageOptions: { delivery: 'queued' as const } }),
  });
  return delivery.delivered;
}

/**
 * Send something to an owner now, or keep it for its next wake. The
 * Dispatcher is woken for it; any other owner is not. Never throws.
 */
export async function deliverToOwner(ownerId: string, message: OwnerMessage): Promise<OwnerDelivery> {
  let kept: OwnerDelivery = 'queued';
  try {
    if (isRunning(ownerId)) {
      // Running: batched with its other helper updates (#2414), the Dispatcher too.
      const delivery = await deliverHelperUpdate(ownerId, message.text, message.routed?.[0]);
      if (delivery === 'delivered') return 'delivered';
    }
    if (isDispatcherAgentId(ownerId) && await deliverToTheDispatcher(ownerId, message)) return 'delivered';
  } catch (err) {
    // telemetry-exempt: logged; the message waits for the owner instead
    kept = mayHaveLanded(err) ? 'unconfirmed' : isAgentWaitingError(err) || isAgentStoppingError(err) ? 'queued' : 'failed';
    appLog('core:orchestration', 'warn', 'Could not deliver to a helper owner; keeping it for its next wake', {
      meta: { ownerId, kind: message.kind, error: errorText(err) },
    });
  }
  keepForOwner(ownerId, message, kept === 'unconfirmed');
  return kept;
}

/** Keep something for an owner that is asleep, or whose delivery failed. `unconfirmed`: it may already have it. */
export function keepForOwner(ownerId: string, message: OwnerMessage, unconfirmed = false): void {
  enqueueForOwner({ id: `oi_${randomUUID().replace(/-/g, '').slice(0, 12)}`, ownerId, ...message, ...(unconfirmed && { unconfirmed: 1 }) });
  scheduleAsleepReport(ownerId);
  appLog('core:orchestration', 'info', 'Kept a helper item for its sleeping owner', {
    meta: { ownerId, kind: message.kind, helperId: message.helperId },
  });
}

/** A queued question no longer open is not worth asking. */
function stillOpen(item: InboxItem): boolean {
  if (item.kind !== 'question' || !item.questionId) return true;
  const record = getRoutedQuestion(item.questionId);
  if (!record) return false;
  const runtime = getAgentRuntime(record.helperId);
  // A helper that isn't running (after a restart) still told its owner what it needed.
  if (!runtime?.isRunning()) return true;
  if (runtime.hasPendingQuestion && !runtime.hasPendingQuestion(record.requestId)) {
    deleteRoutedQuestion(item.questionId);
    return false;
  }
  return true;
}

const draining = new Set<string>();
/** Owners that could take their items again while a drain ran, and whether they had just woken. */
const drainAgain = new Map<string, boolean>();

const sendsLeft = (item: InboxItem) => (item.unconfirmed ?? 0) < MAX_UNCONFIRMED_SENDS;

/**
 * Give an owner what waited for it, oldest first, as one message. An item out
 * of unconfirmed sends goes only when the owner has just woken (`woke`). Asked
 * again meanwhile, it runs again, for what was kept or refused since: each item
 * is tried at most MAX_DRAIN_TRIES times, so a send that asks again can't loop.
 */
export async function drainOwner(ownerId: string, woke = false): Promise<void> {
  if (draining.has(ownerId)) {
    drainAgain.set(ownerId, woke || !!drainAgain.get(ownerId));
    return;
  }
  draining.add(ownerId);
  try {
    const tries = new Map<string, number>();
    for (let next: boolean | undefined = woke; next !== undefined; next = drainAgain.get(ownerId)) {
      drainAgain.delete(ownerId);
      await drainOnce(ownerId, next, tries);
    }
  } finally {
    draining.delete(ownerId);
    drainAgain.delete(ownerId);
  }
}

/** `tries` counts what this drain tried; an item the owner may have got without confirming is not tried again. */
async function drainOnce(ownerId: string, woke: boolean, tries: Map<string, number>): Promise<void> {
  let items = pendingForOwner(ownerId).filter((i) => (tries.get(i.id) ?? 0) < MAX_DRAIN_TRIES && (woke || sendsLeft(i)));
  // Kept items never wake their owner, the Dispatcher included: they go to one that runs.
  if (items.length === 0 || !isRunning(ownerId)) return;
  for (const { id } of items) tries.set(id, (tries.get(id) ?? 0) + 1);
  let sending: InboxItem[] = [];
  try {
    const queuedQuestions = items.filter((i) => i.kind === 'question');
    if (queuedQuestions.length && questionLifecycle && !canAnswerNow(ownerId)) {
      // It slept able to answer and woke unable (a grant revoked, tools off):
      // its questions go to the next owner up rather than to it.
      appLog('core:orchestration', 'info', 'A woken helper owner can\'t answer; passing its queued questions up', {
        meta: { ownerId, count: queuedQuestions.length },
      });
      await questionLifecycle.passUp(ownerId, 'can\'t answer helper questions now');
      // Only what moved on (taken above, queued there, or given to the person)
      // leaves this owner's queue; anything still its own stays for a retry.
      const movedOn = (i: InboxItem) => !i.questionId || getRoutedQuestion(i.questionId)?.ownerId !== ownerId;
      removePending(queuedQuestions.filter(movedOn).map((i) => i.id));
      items = items.filter((i) => i.kind !== 'question');
    }
    const open = items.filter(stillOpen);
    const closed = items.filter((i) => !open.includes(i)).map((i) => i.id);
    if (closed.length) removePending(closed);
    if (open.length === 0) return;
    const header = `[Clubhouse] ${open.length === 1 ? 'This was' : `These ${open.length} things were`} kept until you could take ${open.length === 1 ? 'it' : 'them'}, about your helpers:`;
    const text = [header, ...open.map((i) => (i.unconfirmed ? `${MAY_REPEAT}\n${i.text}` : i.text))].join('\n\n');
    const routed: RoutedMessagePart[] = open.flatMap((i) => [
      ...(i.unconfirmed ? [{ fromClubhouse: true as const, text: MAY_REPEAT }] : []),
      ...(i.routed ?? [{ fromClubhouse: true as const, text: i.text }]),
    ]);
    sending = open;
    let delivered = false;
    if (isDispatcherAgentId(ownerId)) {
      const { isStopping } = await import('../pty-manager');
      const awake = () => isRunning(ownerId) && !isStopping(ownerId);
      if (!awake()) return;
      // A chat Dispatcher may restart its conversation within the delivery, so only a terminal one is checked again there.
      delivered = await deliverToTheDispatcher(ownerId, { kind: 'message', text, routed }, getAgentRuntime(ownerId)?.kind === 'pty' ? awake : undefined);
    } else {
      delivered = (await deliverHelperUpdate(ownerId, text, { fromClubhouse: true, text })) === 'delivered';
    }
    if (delivered) {
      removePending(open.map((i) => i.id));
      // As a question sent at once: if the owner stops before answering, it goes up.
      if (open.some((i) => i.kind === 'question')) questionLifecycle?.watch(ownerId);
      appLog('core:orchestration', 'info', 'Delivered helper items to their woken owner', { meta: { ownerId, count: open.length } });
    }
  } catch (err) {
    // telemetry-exempt: logged; the items stay queued for the next try
    if (mayHaveLanded(err)) {
      for (const { id } of sending) tries.set(id, MAX_DRAIN_TRIES);
      const held = countUnconfirmed(sending.map((i) => i.id)).filter((i) => !sendsLeft(i));
      if (held.length) {
        appLog('core:orchestration', 'warn', 'Helper items were sent several times without confirmation; keeping them for their owner\'s next wake', {
          meta: { ownerId, itemIds: held.map((i) => i.id), sends: MAX_UNCONFIRMED_SENDS },
        });
      }
    }
    appLog('core:orchestration', 'warn', 'Could not deliver queued helper items to their owner', {
      meta: { ownerId, error: errorText(err) },
    });
  }
}

// ── An owner asleep too long ────────────────────────────────────────────────

const asleepTimers = new Map<string, ReturnType<typeof setTimeout>>();

/** Tell the Dispatcher, once, about an owner that has been asleep with items waiting. */
export function scheduleAsleepReport(ownerId: string): void {
  if (isDispatcherAgentId(ownerId) || asleepTimers.has(ownerId) || wasReported(ownerId)) return;
  const items = pendingForOwner(ownerId);
  if (items.length === 0) return;
  const oldest = Math.min(...items.map((i) => i.at));
  const wait = Math.max(0, oldest + OWNER_ASLEEP_REPORT_MS - inboxNow());
  asleepTimers.set(ownerId, setTimeout(() => {
    asleepTimers.delete(ownerId);
    void reportAsleepOwner(ownerId);
  }, wait));
}

async function reportAsleepOwner(ownerId: string): Promise<void> {
  const items = pendingForOwner(ownerId);
  if (items.length === 0 || wasReported(ownerId) || isRunning(ownerId)) return;
  if (!isDispatcherEnabled()) return;
  const dispatcherId = (await dispatcherService()).getDispatcherAgentId();
  if (!dispatcherId) return;
  const projectPath = projectPathOf(ownerId);
  const owner = projectPath ? await agentConfig.getDurableConfig(projectPath, ownerId).catch((): null => null) : null;
  const name = owner?.name ?? ownerId;
  const helpers = [...new Set(items.map((i) => i.helperName).filter((n): n is string => !!n))];
  const text = `[Clubhouse] Shoulder tap: ${name} (${ownerId}) has been asleep for over ${OWNER_ASLEEP_REPORT_MS / 3_600_000} h `
    + `with ${items.length} item${items.length === 1 ? '' : 's'} waiting about its helpers${helpers.length ? ` (${helpers.join(', ')})` : ''}. `
    + 'They reach it when it wakes. Wake it if you hold the permission, or tell the person.';
  try {
    if (await deliverToTheDispatcher(dispatcherId, { kind: 'tap', text })) {
      markReported(ownerId);
      appLog('core:orchestration', 'info', 'Told the Dispatcher about a sleeping helper owner', { meta: { ownerId, count: items.length } });
    }
  } catch (err) {
    // telemetry-exempt: logged; the items still wait for the owner
    appLog('core:orchestration', 'warn', 'Could not tell the Dispatcher about a sleeping helper owner', { meta: { ownerId, error: errorText(err) } });
  }
}

// ── Lifecycle ───────────────────────────────────────────────────────────────

let stop: (() => void) | null = null;

/** Deliver queued items when their owner wakes, its turn moves on or its terminal prompt is over; resume the asleep reports. */
export function startOwnerDelivery(): void {
  if (stop) return;
  const offWait = onWaitOver((agentId) => {
    if (pendingForOwner(agentId).length > 0) void drainOwner(agentId);
  });
  const unsubscribe = onAppEvent((event) => {
    if (event.type === 'agent.awake') {
      const timer = asleepTimers.get(event.agentId);
      if (timer) { clearTimeout(timer); asleepTimers.delete(event.agentId); }
      void drainOwner(event.agentId, true);
    } else if (event.type === 'turn.ended' || event.type === 'turn.started') {
      if (pendingForOwner(event.agentId).length > 0) void drainOwner(event.agentId);
    }
  });
  for (const ownerId of new Set(listPending().map((i) => i.ownerId))) scheduleAsleepReport(ownerId);
  stop = () => {
    unsubscribe();
    offWait();
    for (const t of asleepTimers.values()) clearTimeout(t);
    asleepTimers.clear();
  };
}

export function stopOwnerDelivery(): void {
  stop?.();
  stop = null;
  draining.clear();
  drainAgain.clear();
}
