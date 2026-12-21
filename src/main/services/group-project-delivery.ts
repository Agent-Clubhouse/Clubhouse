import { deliverWithRuntime } from './deliver-with-runtime';
import { isChatAgentMidTurn } from './agent-runtime/chat-busy';
/**
 * Group project post notices (#3362): members hear about new posts when they
 * happen, as one short notice per burst, instead of spending turns polling.
 *
 * - **Who.** A post notifies the members subscribed to its topic (by default
 *   `general`, `control` and their own inbox; each member can add or remove
 *   topics), members named in it (`@name`), and the lead. Never its sender,
 *   by address when the post came through `post_bulletin`.
 *   Everyone else sees it at their next read.
 * - **Coalescing.** Posts to one member within {@link COALESCE_MS} of the first
 *   become one notice ("4 new messages in general from lead, dev").
 * - **Rate limit.** At most {@link RATE_LIMIT_MAX} notices per member per
 *   {@link RATE_LIMIT_WINDOW_MS}. Posts over the limit wait, merged, and go as
 *   one trailing notice when the window frees: nothing is dropped.
 * - **Sleeping members** resume for direct inbox posts and mentions when
 *   permitted. Unread notices are recovered from persisted board sequence receipts.
 * - **Busy members** (a chat turn running) get the notice queued for the end
 *   of the turn, like an Action message (#3297). A newer notice replaces the
 *   queued one with a merged notice, so the turn ends to one notice. A
 *   terminal agent's turn can't be seen from here, so it gets the notice typed
 *   in as it comes.
 * - **Urgent posts** bypass batching and notice limits within their persisted
 *   sender/recipient allowance; overflow uses normal delivery, never drops.
 *
 * Every notice is checked again when it goes: the member must still be one,
 * and the group project must still be on notices.
 *
 * Notice text is built from a fixed template. Names that come from agents or
 * people (topics, senders, the group project's name) are cleaned and quoted,
 * and only the fixed template is marked as from Clubhouse in chat.
 *
 * Posts are read from the host's `board` changes: the message a post adds
 * carries that change's sequence number. In memory only: notices held for a
 * sleeping or rate-limited member don't survive a restart (the board does).
 */

import type {
  BulletinMessage, GroupProject, GroupProjectDeliveryHold, GroupProjectDeliveryMember, GroupProjectDeliveryMembers, GroupProjectMembership,
} from '../../shared/group-project-types';
import { isValidBoardIncarnation, isValidPostId } from '../../shared/group-project-identity';
import { parseAgentAddress, formatAgentAddress } from '../../shared/agent-address';
import { resolveMentions } from '../../shared/group-project-mentions';
import { groupProjectMentionMembers } from './group-project-tool-members';
import { isLocalGroupPost } from './group-project-local-origin';
import { lastNotified, markNotified, initializeNotified, pruneNotificationReceipts, reserveUrgent, resetGroupNotificationReceipts } from './group-project-notification-store';
import {
  _resetDeliveryLedgerCacheForTesting,
  attachQueuedMessageId,
  clearGroupDeliveryLedger,
  DeliveryLedgerUnavailableError,
  ensureDeliveryLedgerReady,
  filterUnfencedPostIds,
  getDeliveryAttempt,
  isPostFenced,
  lowestUnfencedPostSeq,
  reserveDeliveryAttempt,
  settleDeliveryAttempt,
  type DeliveryAttemptRecord,
} from './group-project-delivery-ledger';
import { getLocalMachineId } from './local-machine-id';
import { onAgentConfigChanged } from './agent-config';
import * as groupProjectWake from './group-project-wake';
import type { GroupWakeOutcome } from './group-project-wake';
import { groupProjectHost } from './group-project-host';
import { isAgentAlive } from './group-project-lifecycle';
import { getAgentRuntime } from './agent-runtime';
import { bindingManager } from './clubhouse-mcp/binding-manager';
import { buildToolName, prefersCallWireTool } from './clubhouse-mcp/tool-registry';
import { onAgentMcpConnected } from './clubhouse-mcp/connection-events';
import { groupProjectMay, roleModeOf } from './group-project-roles';
import { isChatNonAdmissionError, type ActionQueueSettlement, type ActionQueueSettlementMeta } from '../../shared/chat';
import { ATTR } from '../../shared/telemetry/attributes';
import { tel } from '../telemetry/facade';
import { appLog } from './log-service';

export const COALESCE_MS = 15_000;
export const RECENT_POSTS_LIMIT = 50;
export const RATE_LIMIT_MAX = 6;
export const RATE_LIMIT_WINDOW_MS = 10 * 60_000;
/** After a sleeping member connects, before its summary, so the CLI has started. */
export const WAKE_SUMMARY_DELAY_MS = 3_000;
/** At most this many topics a member subscribes to beyond the defaults. */
export const MAX_SUBSCRIPTIONS = 50;

/** Topics every member hears about unless it unsubscribes. Its inbox is added per member. */
export const DEFAULT_SUBSCRIPTIONS = ['general', 'control'] as const;

/** A name an agent may give a new channel: lowercase letters, digits, dot, dash, underscore. */
export const TOPIC_NAME = /^[a-z0-9._-]{1,64}$/;

interface NoticeMessage {
  id: string;
  topic: string;
  sender: string;
  senderAddress?: string;
  mentioned: boolean;
  seq?: number;
  urgent?: boolean;
  direct?: boolean;
}

interface Batch {
  messages: NoticeMessage[];
}

interface MemberState {
  groupProjectId: string;
  agentId: string;
  name: string;
  window: Batch | null;
  timer: ReturnType<typeof setTimeout> | null;
  /** A notice queued in a busy chat runtime, not delivered yet, and its message id and attempt id there. */
  queued: Batch | null;
  queuedMessageId?: string;
  queuedAttemptId?: string;
  /** Attempt id currently being explicitly removed from the runtime queue before dispatch. */
  reclaimingAttemptId?: string;
  /** Last observed runtime instance and its monotonic generation for stale-callback correlation. */
  runtimeRef?: object;
  runtimeGeneration: number;
  /** Held while the member sleeps. */
  asleep: Batch | null;
  /** Held by the rate limit, sent when the window frees. */
  deferred: Batch | null;
  deferTimer: ReturnType<typeof setTimeout> | null;
  wakeTimer: ReturnType<typeof setTimeout> | null;
  /** When notices were sent, for the rate limit. */
  sent: number[];
  work: Promise<void>;
}

const members = new Map<string, MemberState>();
const keyOf = (groupProjectId: string, agentId: string) => `${groupProjectId}\u0000${agentId}`;

/** Active fail-closed holds per group project, surfaced visibly to the person. */
const deliveryHolds = new Map<string, GroupProjectDeliveryHold>();
/** Posts held while waiting for a valid board incarnation or machine identity to resume. */
const heldPosts = new Map<string, BulletinMessage[]>();
const MAX_HELD_POSTS_PER_GROUP = 200;

/** Current delivery hold for a group project, if automatic delivery is held. */
export function getGroupProjectDeliveryHold(groupProjectId: string): GroupProjectDeliveryHold | null {
  return deliveryHolds.get(groupProjectId) ?? null;
}

function recordDeliveryHold(groupProjectId: string, hold: GroupProjectDeliveryHold): void {
  const previous = deliveryHolds.get(groupProjectId);
  if (previous && previous.code === hold.code && previous.reason === hold.reason) return;
  deliveryHolds.set(groupProjectId, hold);
  appLog('core:group-project', 'warn', 'Held automatic group project delivery', {
    meta: { groupProjectId, code: hold.code, reason: hold.reason },
  });
  groupProjectHost.notifyDeliveryHoldChanged?.();
}

function clearDeliveryHold(groupProjectId: string): boolean {
  if (!deliveryHolds.delete(groupProjectId)) return false;
  appLog('core:group-project', 'info', 'Resumed automatic group project delivery', { meta: { groupProjectId } });
  groupProjectHost.notifyDeliveryHoldChanged?.();
  return true;
}

function enqueueHeldPost(groupProjectId: string, message: BulletinMessage): void {
  const list = heldPosts.get(groupProjectId) ?? [];
  if (list.some((m) => m.id === message.id)) return;
  list.push(message);
  if (list.length > MAX_HELD_POSTS_PER_GROUP) list.splice(0, list.length - MAX_HELD_POSTS_PER_GROUP);
  heldPosts.set(groupProjectId, list);
}

async function resolveMembersForDelivery(gp: GroupProject): Promise<GroupProjectDeliveryMembers> {
  if (typeof groupProjectHost.resolveDeliveryMembers === 'function') {
    return groupProjectHost.resolveDeliveryMembers(gp.id);
  }
  const list = await groupProjectHost.resolveMembers(gp.id);
  return { members: list.map((m) => ({ ...m, kind: 'durable' as const })), unverified: [], verified: false };
}

function isAmbiguousLocalRecipient(member: GroupProjectDeliveryMember, verified: boolean): boolean {
  if (!verified) return false;
  if ((member.kind === 'durable' || member.kind === 'helper') && !member.projectId) return true;
  if (member.kind === 'quick' && !member.runId) return true;
  return false;
}

function ambiguousRecipientHold(): GroupProjectDeliveryHold {
  return {
    code: 'ambiguous_recipient',
    reason: 'Automatic delivery is held for unverified recipients while a project’s agent configuration cannot be read.',
    since: new Date().toISOString(),
  };
}

function hasAmbiguousRecipients(gp: GroupProject, deliveryMembers: GroupProjectDeliveryMembers): boolean {
  if (deliveryMembers.unverified.length > 0) return true;
  return deliveryMembers.members.some((member) => {
    const agentId = groupProjectHost.localAgentId(gp, member.address);
    return !!agentId && isAmbiguousLocalRecipient(member, deliveryMembers.verified);
  });
}

function unreadableLedgerHold(): GroupProjectDeliveryHold {
  return {
    code: 'unreadable_ledger',
    reason: 'Automatic delivery is held because the local delivery ledger cannot be read or written safely.',
    since: new Date().toISOString(),
  };
}

type GroupIdentityResolution =
  | { ok: true; hold: null; boardIncarnation: string; machineId: string }
  | { ok: false; hold: GroupProjectDeliveryHold };

async function resolveGroupIdentity(gp: GroupProject): Promise<GroupIdentityResolution> {
  const identity = await groupProjectHost.deliveryIdentity(gp.id);
  if (identity.hold) return { ok: false, hold: identity.hold };
  if (!isValidBoardIncarnation(identity.boardIncarnation)) {
    return {
      ok: false,
      hold: {
        code: 'missing_incarnation',
        reason: 'Automatic delivery is held until a verified board identity is persisted. Delivery will resume automatically once synced.',
        since: new Date().toISOString(),
      },
    };
  }
  const machine = await getLocalMachineId();
  if (machine.ok === false) {
    return { ok: false, hold: { code: machine.code, reason: machine.reason, since: new Date().toISOString() } };
  }
  try {
    await ensureDeliveryLedgerReady();
  } catch (err) {
    // telemetry-exempt: corrupt or unreadable ledger fails closed with a visible hold
    appLog('core:group-project', 'warn', 'Delivery ledger unavailable; holding automatic delivery', {
      meta: { groupProjectId: gp.id, error: err instanceof Error ? err.message : String(err) },
    });
    return { ok: false, hold: unreadableLedgerHold() };
  }
  return { ok: true, hold: null, boardIncarnation: identity.boardIncarnation, machineId: machine.machineId };
}

async function checkGroupIdentityReady(gp: GroupProject): Promise<GroupProjectDeliveryHold | null> {
  return (await resolveGroupIdentity(gp)).hold;
}

async function checkGroupDeliveryReadiness(
  gp: GroupProject,
  preResolved?: GroupProjectDeliveryMembers,
): Promise<{ hold: GroupProjectDeliveryHold | null; deliveryMembers?: GroupProjectDeliveryMembers }> {
  const identityHold = await checkGroupIdentityReady(gp);
  if (identityHold) return { hold: identityHold };
  const deliveryMembers = preResolved ?? await resolveMembersForDelivery(gp);
  if (hasAmbiguousRecipients(gp, deliveryMembers)) {
    return { hold: ambiguousRecipientHold(), deliveryMembers };
  }
  return { hold: null, deliveryMembers };
}

async function checkGroupDeliveryReady(gp: GroupProject, preResolved?: GroupProjectDeliveryMembers): Promise<GroupProjectDeliveryHold | null> {
  return (await checkGroupDeliveryReadiness(gp, preResolved)).hold;
}

async function resumeHeldDelivery(gp: GroupProject): Promise<void> {
  clearDeliveryHold(gp.id);
  const queued = heldPosts.get(gp.id);
  heldPosts.delete(gp.id);
  if (queued) {
    for (const msg of queued) await onPost(gp, msg);
  }
  for (const state of [...members.values()]) {
    if (state.groupProjectId !== gp.id || !state.asleep) continue;
    const held = state.asleep;
    state.asleep = null;
    if (state.timer) { clearTimeout(state.timer); state.timer = null; }
    state.window = merge(state.window, held);
    void flush(state).catch(logReceiptFailure);
  }
}

function stateOf(groupProjectId: string, agentId: string, name: string): MemberState {
  const key = keyOf(groupProjectId, agentId);
  let state = members.get(key);
  if (!state) {
    state = { groupProjectId, agentId, name, window: null, timer: null, queued: null, runtimeGeneration: 0, asleep: null, deferred: null, deferTimer: null, wakeTimer: null, sent: [], work: Promise.resolve() };
    members.set(key, state);
  }
  state.name = name;
  return state;
}

/** The session generation a runtime reports itself, when it reports a valid one. */
function explicitRuntimeGeneration(runtime: object): number | undefined {
  const candidate = runtime as { getRuntimeGeneration?: () => number; runtimeGeneration?: number };
  const explicit = candidate.getRuntimeGeneration?.() ?? candidate.runtimeGeneration;
  return typeof explicit === 'number' && Number.isSafeInteger(explicit) && explicit >= 1 ? explicit : undefined;
}

function runtimeGenerationFor(state: MemberState, runtime: object): number {
  const explicit = explicitRuntimeGeneration(runtime);
  if (explicit !== undefined) {
    state.runtimeRef = runtime;
    state.runtimeGeneration = explicit;
    return explicit;
  }
  if (state.runtimeRef !== runtime) {
    state.runtimeRef = runtime;
    state.runtimeGeneration++;
  }
  return state.runtimeGeneration;
}

function postSeqMap(messages: ReadonlyArray<Pick<NoticeMessage, 'id' | 'seq'>>): Record<string, number> {
  const map: Record<string, number> = {};
  for (const m of messages) {
    if (m.seq !== undefined) map[m.id] = m.seq;
  }
  return map;
}

function resolveWakeWithOutcome(): typeof groupProjectWake.wakeForGroupPostWithOutcome | undefined {
  try {
    const fn = groupProjectWake.wakeForGroupPostWithOutcome;
    return typeof fn === 'function' ? fn : undefined;
  } catch {
    // telemetry-exempt: partial test mocks only expose wakeForGroupPost
    return undefined;
  }
}

async function runGroupWake(
  groupProjectId: string,
  agentId: string,
  name: string,
  text: string,
  routed: Array<{ fromClubhouse?: boolean; text: string }>,
  senders: Array<string | undefined>,
  directIds: string[],
  attemptId: string,
  allPostIds: string[],
): Promise<GroupWakeOutcome> {
  const wakeWithOutcome = resolveWakeWithOutcome();
  if (wakeWithOutcome) {
    return wakeWithOutcome(groupProjectId, agentId, name, text, routed, senders, directIds, { attemptId, allPostIds });
  }
  const delivered = await groupProjectWake.wakeForGroupPost(groupProjectId, agentId, name, text, routed, senders, directIds);
  return delivered ? { delivered: true, outcome: 'delivered' } : { delivered: false, outcome: 'pre_write_refused' };
}

function clearTimers(state: MemberState): void {
  for (const timer of [state.timer, state.deferTimer, state.wakeTimer]) if (timer) clearTimeout(timer);
  state.timer = state.deferTimer = state.wakeTimer = null;
}

function count(result: 'sent' | 'coalesced' | 'held_asleep' | 'rate_limited', n = 1): void {
  if (n > 0) tel.count('clubhouse.group.notices', n, [ATTR.noticeResult(result)]);
}

function merge(a: Batch | null, b: Batch): Batch {
  if (!a) return b;
  const seen = new Set(a.messages.map((m) => m.id));
  return { messages: [...a.messages, ...b.messages.filter((m) => !seen.has(m.id))] };
}

// ── Senders ─────────────────────────────────────────────────────────────────

/** Message id → the agent that posted it through post_bulletin. Kept briefly, for the coalescing window. */
const senderAddresses = new Map<string, { address: string; at: number }>();
const SENDER_TTL_MS = 10 * 60_000;

/** post_bulletin says who posted, so the sender is left out by address, not by name. */
export function noteSenderAddress(messageId: string, address: string): void {
  const now = Date.now();
  for (const [id, entry] of senderAddresses) if (now - entry.at > SENDER_TTL_MS) senderAddresses.delete(id);
  senderAddresses.set(messageId, { address, at: now });
}

/** Whether a message is this member's own post. */
function isOwnPost(message: Pick<NoticeMessage, 'id' | 'sender' | 'senderAddress'>, state: MemberState, gp: GroupProject): boolean {
  if (message.senderAddress) return groupProjectHost.localAgentId(gp, message.senderAddress) === state.agentId;
  const localSender = senderAddresses.get(message.id)?.address;
  if (localSender) return localSender === state.agentId;
  // Old replicas lack author identity. Names cannot disambiguate computers:
  // prefer an occasional duplicate own-post notice to losing a teammate's post.
  if (gp.network?.role === 'replica' || gp.scope?.reach === 'network') return false;
  return senderName(message.sender).toLowerCase() === state.name.toLowerCase();
}

/** `name@Group Project` → `name`; the UI's own posts are the user's. */
function senderName(sender: string): string {
  if (sender === 'user') return 'the user';
  return sender.split('@')[0] || sender;
}

// ── Who hears about a post ──────────────────────────────────────────────────

/** A channel name as stored, or null when it isn't one an agent may create. */
export function validTopic(topic: string): string | null {
  const canonical = topic.trim().toLowerCase();
  return TOPIC_NAME.test(canonical) ? canonical : null;
}

/**
 * A channel an agent may post to or subscribe to, as stored: one that already
 * exists, any inbox, or a new one with a plain name. Null for a new channel
 * whose name isn't plain, since names appear in other members' notices.
 */
export async function usableTopic(groupProjectId: string, topic: string): Promise<string | null> {
  const canonical = topic.trim().toLowerCase();
  if (!canonical) return null;
  if (TOPIC_NAME.test(canonical) || canonical.startsWith('inbox-')) return canonical;
  const existing = await groupProjectHost.readDigest(groupProjectId);
  return existing.some((t) => t.topic === canonical) ? canonical : null;
}

export const NEW_CHANNEL_NAME_MESSAGE = 'New channel names use lowercase letters, digits, dots, dashes and underscores, up to 64 characters.';

/** The topics a member is subscribed to: the defaults and its inbox, with its own changes. */
export function memberSubscriptions(membership: GroupProjectMembership, address: string, inbox: string): Set<string> {
  const own = membership.subscriptions?.[address];
  const topics = new Set<string>([...DEFAULT_SUBSCRIPTIONS, inbox]);
  for (const t of own?.add ?? []) topics.add(t.toLowerCase());
  for (const t of own?.remove ?? []) topics.delete(t.toLowerCase());
  return topics;
}

/** Compatibility helper; all parsing is shared with the board tools. */
export function mentions(body: string, name: string): boolean {
  return resolveMentions(body, [{ name, address: name }]).addresses.has(name);
}

/** The lead: an agent granted lead on this group project, Allow or Ask first (#3360). */
function isLead(gp: GroupProject, agentId: string): boolean {
  return roleModeOf(agentId, gp.id, 'lead') !== 'off';
}

/** Sender labels carry no authority; only bootstrap provenance and the reserved topic do. */
function isHousekeepingBulletinMessage(message: BulletinMessage): boolean {
  return message.housekeeping === true || message.topic === 'system';
}

async function onPost(gp: GroupProject, message: BulletinMessage): Promise<void> {
  if (isHousekeepingBulletinMessage(message)) return;
  if (!isValidPostId(message.id)) {
    appLog('core:group-project', 'warn', 'Skipped group project notice for invalid message id', { meta: { groupProjectId: gp.id } });
    return;
  }
  // Delivering is the group project's own action, under its own grant (#3360).
  if (!groupProjectMay(gp, 'deliver')) {
    appLog('core:group-project', 'debug', 'Post notices are off for this group project', { meta: { groupProjectId: gp.id } });
    return;
  }
  const identity = await resolveGroupIdentity(gp);
  if (identity.ok === false) {
    recordDeliveryHold(gp.id, identity.hold);
    enqueueHeldPost(gp.id, message);
    return;
  }
  const [deliveryMembers, membership, mentionMembers] = await Promise.all([
    resolveMembersForDelivery(gp), groupProjectHost.getMembership(gp.id), groupProjectMentionMembers(gp.id),
  ]);
  const resolved = deliveryMembers.members;
  const unverified = new Set(deliveryMembers.unverified);
  let heldAnyRecipient = false;
  if (unverified.size > 0) {
    heldAnyRecipient = true;
    recordDeliveryHold(gp.id, ambiguousRecipientHold());
    enqueueHeldPost(gp.id, message);
  }
  const mentionedAddresses = resolveMentions(message.body, mentionMembers).addresses;
  forgetFormerMembers(gp, resolved, unverified);
  for (const member of resolved) {
    // Each computer tells its own agents (#3363): the host's, and on a copy this computer's,
    // which hears of the post when the host tells it the group project changed.
    const agentId = groupProjectHost.localAgentId(gp, member.address);
    if (!agentId) continue;
    if (unverified.has(agentId) || isAmbiguousLocalRecipient(member, deliveryMembers.verified)) {
      heldAnyRecipient = true;
      recordDeliveryHold(gp.id, ambiguousRecipientHold());
      enqueueHeldPost(gp.id, message);
      continue;
    }
    const inbox = await groupProjectHost.inboxFor(gp.id, member.name, member.address);
    const mentioned = mentionedAddresses.has(member.address);
    const subscribed = memberSubscriptions(membership, member.address, inbox).has(message.topic);
    if (!subscribed && !mentioned && !isLead(gp, member.address)) continue;
    const state = stateOf(gp.id, agentId, member.name);
    if (isOwnPost(message, state, gp)) continue;
    let fenced = false;
    try {
      fenced = await isPostFenced({
        boardIncarnation: identity.boardIncarnation,
        machineId: identity.machineId,
        agentId,
        postId: message.id,
      });
    } catch (err) {
      // telemetry-exempt: unreadable ledger fails closed and holds the post
      recordDeliveryHold(gp.id, unreadableLedgerHold());
      enqueueHeldPost(gp.id, message);
      appLog('core:group-project', 'warn', 'Held group project post because delivery ledger could not be checked', {
        meta: { groupProjectId: gp.id, agentId, error: err instanceof Error ? err.message : String(err) },
      });
      return;
    }
    if (fenced) continue;
    const cursor = await initializeNotified(gp.id, agentId, Math.max(0, (message.seq ?? 1) - 1));
    if ((message.seq ?? 0) <= cursor && message.seq !== undefined) continue;
    const localSender = message.senderAddress && groupProjectHost.localAgentId(gp, message.senderAddress);
    const parsed = message.senderAddress ? parseAgentAddress(message.senderAddress) : undefined;
    const sender = localSender ? `local-agent:${localSender}` : parsed ? formatAgentAddress({ agentId: parsed.agentId, machine: parsed.machine ?? gp.host?.machine ?? undefined })
      : isLocalGroupPost(gp.id, message.id) ? 'local-origin' : 'unknown-origin';
    const urgent = message.urgent === true && await reserveUrgent(sender, agentId);
    if (!state.window) {
      state.window = { messages: [] };
      state.timer = setTimeout(() => { void flush(state).catch(logReceiptFailure); }, COALESCE_MS);
    }
    if (!state.window.messages.some((m) => m.id === message.id)) {
      state.window.messages.push({ id: message.id, topic: message.topic, sender: message.sender, senderAddress: message.senderAddress, mentioned, seq: message.seq, urgent, direct: mentioned || message.topic === inbox });
    }
    if (urgent) {
      if (state.timer) clearTimeout(state.timer);
      void flush(state).catch(logReceiptFailure);
    }
  }
  if (!heldAnyRecipient && deliveryHolds.has(gp.id)) clearDeliveryHold(gp.id);
}

// ── Delivery ────────────────────────────────────────────────────────────────

type MemberDeliveryCheck =
  | { status: 'member'; gp: GroupProject; member: GroupProjectDeliveryMember }
  | { status: 'held'; gp: GroupProject; hold: GroupProjectDeliveryHold }
  | { status: 'gone' };

/** Whether a notice may still go: the group project is on notices, and the agent is still a verified member. */
async function checkMemberDelivery(state: MemberState): Promise<MemberDeliveryCheck> {
  const gp = await groupProjectHost.get(state.groupProjectId);
  if (!gp || !groupProjectMay(gp, 'deliver')) return { status: 'gone' };
  const deliveryMembers = await resolveMembersForDelivery(gp);
  if (deliveryMembers.unverified.includes(state.agentId)) {
    return { status: 'held', gp, hold: ambiguousRecipientHold() };
  }
  const member = deliveryMembers.members.find((m) => groupProjectHost.localAgentId(gp, m.address) === state.agentId);
  if (!member) return { status: 'gone' };
  if (isAmbiguousLocalRecipient(member, deliveryMembers.verified)) {
    return { status: 'held', gp, hold: ambiguousRecipientHold() };
  }
  return { status: 'member', gp, member };
}

function forget(state: MemberState): void {
  clearTimers(state);
  members.delete(keyOf(state.groupProjectId, state.agentId));
  // A notice still waiting for an ex-member's turn to end is taken back.
  if (state.queued && state.queuedMessageId) {
    const queuedMessageId = state.queuedMessageId;
    const queuedAttemptId = state.queuedAttemptId;
    if (queuedAttemptId) state.reclaimingAttemptId = queuedAttemptId;
    void getAgentRuntime(state.agentId)?.removeQueued?.([queuedMessageId]).then((removed) => {
      if (queuedAttemptId && removed.includes(queuedMessageId)) {
        return settleDeliveryAttempt({ attemptId: queuedAttemptId, outcome: 'replaced_unsent', reason: 'member_removed' }).then((): undefined => undefined);
      }
      return undefined;
    }).catch((err: unknown) => {
      // telemetry-exempt: the notice stays queued and is harmless; logged
      appLog('core:group-project', 'warn', 'Could not take back a queued notice', { meta: { agentId: state.agentId, error: err instanceof Error ? err.message : String(err) } });
    }).finally(() => {
      if (queuedAttemptId && state.reclaimingAttemptId === queuedAttemptId) state.reclaimingAttemptId = undefined;
    });
  }
  state.queued = null;
  state.queuedAttemptId = undefined;
  state.queuedMessageId = undefined;
}

/** Drop what's held for agents no longer in the group project, keeping unverified agents held safely. */
function forgetFormerMembers(gp: GroupProject, resolved: ReadonlyArray<{ address: string }>, unverified: ReadonlySet<string> = new Set()): void {
  const current = new Set(resolved.map((m) => groupProjectHost.localAgentId(gp, m.address)));
  for (const state of [...members.values()]) {
    if (state.groupProjectId === gp.id && !current.has(state.agentId) && !unverified.has(state.agentId)) forget(state);
  }
}

function serialize(state: MemberState, task: () => Promise<void>): Promise<void> {
  const next = state.work.catch(logReceiptFailure).then(task);
  state.work = next;
  return next;
}

function flush(state: MemberState): Promise<void> {
  return serialize(state, () => flushNow(state));
}

async function flushNow(state: MemberState): Promise<void> {
  const window = state.window;
  state.window = null;
  state.timer = null;
  if (!window) return;
  const check = await checkMemberDelivery(state);
  if (check.status === 'gone') { forget(state); return; }
  const gp = check.gp;
  let batch: Batch = merge(state.asleep, { messages: window.messages.filter((m) => isValidPostId(m.id) && !isOwnPost(m, state, gp)) });
  state.asleep = null;
  if (batch.messages.length === 0) return;
  if (check.status === 'held') {
    recordDeliveryHold(gp.id, check.hold);
    state.asleep = merge(state.asleep, batch);
    return;
  }
  const identity = await resolveGroupIdentity(gp);
  if (identity.ok === false) {
    recordDeliveryHold(gp.id, identity.hold);
    state.asleep = merge(state.asleep, batch);
    return;
  }
  const recheck = await checkMemberDelivery(state);
  if (recheck.status === 'gone') { forget(state); return; }
  if (recheck.status === 'held') {
    recordDeliveryHold(gp.id, recheck.hold);
    state.asleep = merge(state.asleep, batch);
    return;
  }
  count('coalesced', batch.messages.length - 1);
  if (!isAgentAlive(state.agentId) || !getAgentRuntime(state.agentId)?.isRunning()) {
    batch = merge(merge(state.queued, state.deferred ?? { messages: [] }), batch);
    state.queued = state.deferred = null;
    state.queuedAttemptId = undefined;
    if (state.deferTimer) clearTimeout(state.deferTimer);
    state.deferTimer = null;
    state.asleep = merge(state.asleep, batch);
    if (batch.messages.some((m) => m.direct)) {
      let reserved: DeliveryAttemptRecord | null;
      try {
        // Reserve EVERY rendered post in the coalesced wake notice before touching wake lifecycle.
        reserved = await reserveDeliveryAttempt({
          groupProjectId: gp.id,
          boardIncarnation: identity.boardIncarnation,
          recipient: { machineId: identity.machineId, agentId: state.agentId, kind: recheck.member.kind },
          postIds: batch.messages.map((m) => m.id),
          postSeqs: postSeqMap(batch.messages),
        });
      } catch (err) {
        // telemetry-exempt: ledger reservation failure aborts wake and holds the batch
        recordDeliveryHold(gp.id, unreadableLedgerHold());
        appLog('core:group-project', 'warn', 'Aborted group project wake because delivery reservation failed', {
          meta: { groupProjectId: gp.id, agentId: state.agentId, error: err instanceof Error ? err.message : String(err) },
        });
        return;
      }
      if (!reserved) {
        state.asleep = null;
        return;
      }
      const reservedIds = new Set(reserved.postIds);
      const reservedBatch: Batch = { messages: batch.messages.filter((m) => reservedIds.has(m.id)) };
      const { text, routed } = noticeParts(gp, state, reservedBatch);
      const direct = reservedBatch.messages.filter((m) => m.direct);
      const outcome = await runGroupWake(
        gp.id,
        state.agentId,
        state.name,
        text,
        routed,
        direct.map((m) => m.senderAddress),
        direct.map((m) => m.id),
        reserved.attemptId,
        reserved.postIds,
      );
      if (outcome.outcome === 'delivered') {
        const settled = await settleDeliveryAttempt({ attemptId: reserved.attemptId, outcome: 'confirmed' });
        state.asleep = null;
        if (settled.applied) await acknowledge(state, reservedBatch, identity);
        return;
      }
      if (outcome.outcome === 'pre_write_refused') {
        await settleDeliveryAttempt({ attemptId: reserved.attemptId, outcome: 'replaced_unsent', reason: outcome.reason ?? 'wake_refused' });
      } else {
        await settleDeliveryAttempt({ attemptId: reserved.attemptId, outcome: 'uncertain', reason: outcome.reason ?? 'wake_ambiguous' });
        state.asleep = null;
        return;
      }
    }
    count('held_asleep');
    return;
  }
  await send(state, batch);
}

/** Send now, or hold for the rate limit's window to free. */
async function send(state: MemberState, batch: Batch): Promise<void> {
  if (batch.messages.some((m) => m.urgent)) {
    const all = merge(merge(state.deferred, state.window ?? { messages: [] }), batch);
    state.deferred = state.window = null;
    if (state.timer) clearTimeout(state.timer);
    if (state.deferTimer) clearTimeout(state.deferTimer);
    state.timer = state.deferTimer = null;
    await deliver(state, all);
    return;
  }
  const now = Date.now();
  state.sent = state.sent.filter((at) => now - at < RATE_LIMIT_WINDOW_MS);
  // A notice still queued for the turn's end is replaced, not added: no new notice for the limit.
  const replacing = !!state.queued && isBusy(state.agentId);
  if (!replacing && (state.deferred || state.sent.length >= RATE_LIMIT_MAX)) {
    state.deferred = merge(state.deferred, batch);
    count('rate_limited');
    if (!state.deferTimer) {
      const frees = Math.max(0, (state.sent[0] ?? now) + RATE_LIMIT_WINDOW_MS - now);
      state.deferTimer = setTimeout(() => {
        state.deferTimer = null;
        const held = state.deferred;
        state.deferred = null;
        if (held) void serialize(state, async () => { await deliver(state, held); }).catch(logReceiptFailure);
      }, frees);
    }
    return;
  }
  await deliver(state, batch);
}

function isBusy(agentId: string): boolean {
  const runtime = getAgentRuntime(agentId);
  return !!runtime && runtime.kind === 'chat' && isChatAgentMidTurn(runtime.getState());
}

async function acknowledge(
  state: MemberState,
  batch: Batch,
  identity?: { boardIncarnation: string; machineId: string },
): Promise<void> {
  const check = await checkMemberDelivery(state);
  if (check.status !== 'member' || members.get(keyOf(state.groupProjectId, state.agentId)) !== state) return;
  const targetSeq = Math.max(0, ...batch.messages.map((m) => m.seq ?? 0));
  if (!targetSeq) return;
  const confirmedIds = new Set(batch.messages.map((m) => m.id));
  let minGapSeq: number | undefined;
  for (const pendingBatch of [state.window, state.asleep, state.deferred, state.queued]) {
    if (!pendingBatch) continue;
    for (const m of pendingBatch.messages) {
      if (confirmedIds.has(m.id) || m.seq === undefined) continue;
      if (minGapSeq === undefined || m.seq < minGapSeq) minGapSeq = m.seq;
    }
  }
  if (identity) {
    const persistedGap = await lowestUnfencedPostSeq({
      boardIncarnation: identity.boardIncarnation,
      machineId: identity.machineId,
      agentId: state.agentId,
    }).catch((): undefined => undefined);
    if (persistedGap !== undefined && (minGapSeq === undefined || persistedGap < minGapSeq)) {
      minGapSeq = persistedGap;
    }
  }
  const safeSeq = minGapSeq !== undefined ? Math.min(targetSeq, minGapSeq - 1) : targetSeq;
  if (safeSeq > 0) await markNotified(state.groupProjectId, state.agentId, safeSeq);
}

async function deliver(state: MemberState, batch: Batch, options?: { retryOfAttemptId?: string }): Promise<DeliveryAttemptRecord | null> {
  const check = await checkMemberDelivery(state);
  if (check.status === 'gone') { forget(state); return null; }
  const gp = check.gp;
  const validMessages = batch.messages.filter((m) => isValidPostId(m.id));
  if (validMessages.length === 0) return null;
  const safeBatch: Batch = validMessages.length === batch.messages.length ? batch : { messages: validMessages };
  if (check.status === 'held') {
    recordDeliveryHold(gp.id, check.hold);
    state.asleep = merge(state.asleep, safeBatch);
    return null;
  }
  const identity = await resolveGroupIdentity(gp);
  if (identity.ok === false) {
    recordDeliveryHold(gp.id, identity.hold);
    state.asleep = merge(state.asleep, safeBatch);
    return null;
  }
  if (deliveryHolds.has(gp.id)) clearDeliveryHold(gp.id);
  const runtime = getAgentRuntime(state.agentId);
  if (!runtime?.isRunning()) {
    state.asleep = merge(state.asleep, safeBatch);
    count('held_asleep');
    return null;
  }
  const busyBeforeReserve = isBusy(state.agentId);
  let replacing = !options?.retryOfAttemptId && busyBeforeReserve && !!state.queued && !!state.queuedAttemptId;
  let priorNotice = replacing ? state.queued : null;
  let priorAttemptId = replacing ? state.queuedAttemptId : undefined;
  let reclaimedPrior = false;
  if (replacing && priorAttemptId && state.queuedMessageId && typeof runtime.removeQueued === 'function') {
    const priorMessageId = state.queuedMessageId;
    state.reclaimingAttemptId = priorAttemptId;
    let removed: string[] = [];
    try {
      removed = await runtime.removeQueued([priorMessageId]);
    } catch (err) {
      // telemetry-exempt: could not prove queue removal; keep prior fence and send new posts only
      appLog('core:group-project', 'warn', 'Could not reclaim queued group project notice before replacement', {
        meta: { groupProjectId: gp.id, agentId: state.agentId, attemptId: priorAttemptId, error: err instanceof Error ? err.message : String(err) },
      });
    } finally {
      if (state.reclaimingAttemptId === priorAttemptId) state.reclaimingAttemptId = undefined;
    }
    if (state.queuedAttemptId === priorAttemptId) {
      state.queued = null;
      state.queuedAttemptId = undefined;
      state.queuedMessageId = undefined;
    }
    if (removed.includes(priorMessageId)) {
      // Provably removed from the runtime queue before dispatch: release prior fence before merging.
      await settleDeliveryAttempt({ attemptId: priorAttemptId, outcome: 'replaced_unsent', reason: 'replaced' }).catch(logReceiptFailure);
      reclaimedPrior = true;
      priorAttemptId = undefined;
    } else {
      // Prior notice already started draining or finished: keep its fence and send only new posts.
      replacing = false;
      priorNotice = null;
      priorAttemptId = undefined;
    }
  }

  let candidate = replacing && priorNotice ? merge(priorNotice, safeBatch) : safeBatch;
  const runtimeGen = runtimeGenerationFor(state, runtime);
  let reserved: DeliveryAttemptRecord | null;
  try {
    // Persist the full reserved batch BEFORE touching the provider runtime.
    reserved = await reserveDeliveryAttempt({
      groupProjectId: gp.id,
      boardIncarnation: identity.boardIncarnation,
      recipient: { machineId: identity.machineId, agentId: state.agentId, kind: check.member.kind },
      postIds: candidate.messages.map((m) => m.id),
      postSeqs: postSeqMap(candidate.messages),
      runtimeGeneration: runtimeGen,
      ...(replacing && priorAttemptId ? { supersedeAttemptId: priorAttemptId } : {}),
      ...(options?.retryOfAttemptId ? { retryOfAttemptId: options.retryOfAttemptId } : {}),
    });
  } catch (err) {
    // telemetry-exempt: ledger write failure fails closed and aborts send before any provider write
    if (err instanceof DeliveryLedgerUnavailableError) recordDeliveryHold(gp.id, unreadableLedgerHold());
    state.asleep = merge(state.asleep, reclaimedPrior ? candidate : safeBatch);
    appLog('core:group-project', 'warn', 'Aborted group project notice because delivery reservation failed', {
      meta: { groupProjectId: gp.id, agentId: state.agentId, error: err instanceof Error ? err.message : String(err) },
    });
    return null;
  }
  if (!reserved) return null;

  // When superseding without removeQueued, re-verify queue ownership AFTER the awaited fsync.
  // If the prior queued notice drained or lost ownership while reserving, cancel the merged
  // reservation before sendMessage and reserve only the newly arriving posts.
  if (replacing && priorAttemptId) {
    const currentRuntime = getAgentRuntime(state.agentId);
    const priorRecord = await getDeliveryAttempt(priorAttemptId).catch((): undefined => undefined);
    const stillOwned = state.queuedAttemptId === priorAttemptId
      && currentRuntime === runtime
      && isBusy(state.agentId)
      && priorRecord?.state === 'reserved';
    if (!stillOwned) {
      await settleDeliveryAttempt({
        attemptId: reserved.attemptId,
        expectedRuntimeGeneration: runtimeGen,
        outcome: 'replaced_unsent',
        reason: 'supersede_raced_with_drain',
      }).catch(logReceiptFailure);
      replacing = false;
      priorNotice = null;
      priorAttemptId = undefined;
      candidate = safeBatch;
      try {
        reserved = await reserveDeliveryAttempt({
          groupProjectId: gp.id,
          boardIncarnation: identity.boardIncarnation,
          recipient: { machineId: identity.machineId, agentId: state.agentId, kind: check.member.kind },
          postIds: candidate.messages.map((m) => m.id),
          postSeqs: postSeqMap(candidate.messages),
          runtimeGeneration: runtimeGen,
          ...(options?.retryOfAttemptId ? { retryOfAttemptId: options.retryOfAttemptId } : {}),
        });
      } catch (err) {
        // telemetry-exempt: ledger write failure fails closed and aborts send before any provider write
        if (err instanceof DeliveryLedgerUnavailableError) recordDeliveryHold(gp.id, unreadableLedgerHold());
        state.asleep = merge(state.asleep, safeBatch);
        appLog('core:group-project', 'warn', 'Aborted group project notice because delivery reservation failed', {
          meta: { groupProjectId: gp.id, agentId: state.agentId, error: err instanceof Error ? err.message : String(err) },
        });
        return null;
      }
      if (!reserved) return null;
    }
  }

  const reservedIds = new Set(reserved.postIds);
  const notice: Batch = { messages: candidate.messages.filter((m) => reservedIds.has(m.id)) };
  const liveRuntime = getAgentRuntime(state.agentId);
  // Revalidate after the reservation write: a live runtime reporting another generation than the
  // reserved one (a clear on the same runtime, or a replacement) gets nothing under this reservation.
  // Its settlements would name that generation and be rejected as stale, leaving the attempt reserved
  // for good. Released unsent, the notice waits as when stopped. Only a reported generation counts,
  // whatever the object: a lookup may return a new generation-less object for the same live runtime
  // (a terminal agent's), which sends as before, and the fallback counter is left as it was.
  const running = !!liveRuntime?.isRunning();
  const reported = running && liveRuntime ? explicitRuntimeGeneration(liveRuntime) : undefined;
  if (!liveRuntime || !running || (reported !== undefined && reported !== runtimeGen)) {
    await settleDeliveryAttempt({
      attemptId: reserved.attemptId,
      expectedRuntimeGeneration: runtimeGen,
      outcome: 'replaced_unsent',
      reason: running ? 'runtime_generation_changed_before_send' : 'runtime_stopped_before_send',
    }).catch(logReceiptFailure);
    state.asleep = merge(state.asleep, notice);
    count('held_asleep');
    return null;
  }
  if (replacing) count('coalesced');
  const { text, routed } = noticeParts(gp, state, notice);
  if (!replacing && !notice.messages.some((m) => m.urgent)) state.sent.push(Date.now());
  const attemptId = reserved.attemptId;
  const busyNow = isBusy(state.agentId);
  let settledByCallback = false;
  try {
    if (liveRuntime.kind === 'chat') {
      if (busyNow) {
        state.queued = notice;
        state.queuedAttemptId = attemptId;
        state.queuedMessageId = undefined;
      } else {
        state.queued = null;
        state.queuedAttemptId = undefined;
        state.queuedMessageId = undefined;
      }
      const onSettled = (settled: ActionQueueSettlement, meta?: ActionQueueSettlementMeta) => {
        if (meta?.attemptId !== undefined && meta.attemptId !== attemptId) {
          appLog('core:group-project', 'warn', 'Ignored mismatched attemptId settlement callback', {
            meta: { groupProjectId: gp.id, agentId: state.agentId, expectedAttemptId: attemptId, receivedAttemptId: meta.attemptId, settled },
          });
          return;
        }
        const callbackGen = meta?.runtimeGeneration ?? runtimeGen;
        if (settled === 'dropped' && state.reclaimingAttemptId === attemptId) {
          // Provably removed from the runtime queue before dispatch by our own removeQueued call.
          settledByCallback = true;
          return;
        }
        settledByCallback = true;
        if (settled === 'delivered') {
          return settleDeliveryAttempt({ attemptId, expectedRuntimeGeneration: callbackGen, outcome: 'confirmed' })
            .then(async (res) => {
              if (!res.applied) return;
              if (state.queuedAttemptId === attemptId) { state.queued = null; state.queuedAttemptId = undefined; state.queuedMessageId = undefined; }
              await acknowledge(state, notice, identity);
            })
            .catch(logReceiptFailure);
        }
        if (settled === 'replaced') {
          return settleDeliveryAttempt({ attemptId, expectedRuntimeGeneration: callbackGen, outcome: 'replaced_unsent', reason: 'replaced' })
            .then((): undefined => undefined)
            .catch(logReceiptFailure);
        }
        if (settled === 'expired') {
          return settleDeliveryAttempt({ attemptId, expectedRuntimeGeneration: callbackGen, outcome: 'replaced_unsent', reason: 'expired' })
            .then((res) => {
              if (!res.applied) return;
              if (members.get(keyOf(gp.id, state.agentId)) === state) state.asleep = merge(state.asleep, notice);
              if (state.queuedAttemptId === attemptId) { state.queued = null; state.queuedAttemptId = undefined; state.queuedMessageId = undefined; }
            })
            .catch(logReceiptFailure);
        }
        // Ambiguous runtime 'dropped' (emitted for generic/post-write submit failures as well) and 'uncertain'
        // settle terminally as 'uncertain', preserving the fence and blocking automatic replay.
        const reason = settled === 'dropped' ? 'runtime_dropped_ambiguous' : 'runtime_uncertain';
        return settleDeliveryAttempt({ attemptId, expectedRuntimeGeneration: callbackGen, outcome: 'uncertain', reason })
          .then((res) => {
            if (!res.applied) return;
            if (state.queuedAttemptId === attemptId) { state.queued = null; state.queuedAttemptId = undefined; state.queuedMessageId = undefined; }
          })
          .catch(logReceiptFailure);
      };
      const result = await deliverWithRuntime(liveRuntime, text, { asleep: 'refuse', busy: 'send', options: {
        source: 'group_project',
        delivery: busyNow ? 'queued' : 'auto',
        attemptId,
        routed,
        actionQueue: {
          actionId: `group-project:${gp.id}`,
          latestOnly: true,
          attemptId,
          onSettled,
        },
      } }, () => new Error('recipient_not_running'));
      // Settle strictly from the actual send result: a turn may have started during reservation fsync.
      if (result?.delivery === 'queued') {
        if (!settledByCallback) {
          state.queued = notice;
          state.queuedAttemptId = attemptId;
          state.queuedMessageId = result.messageId;
          if (result.messageId) void attachQueuedMessageId(attemptId, result.messageId).catch(logReceiptFailure);
        }
      } else {
        if (state.queuedAttemptId === attemptId) { state.queued = null; state.queuedAttemptId = undefined; state.queuedMessageId = undefined; }
        const settled = await settleDeliveryAttempt({ attemptId, expectedRuntimeGeneration: runtimeGen, outcome: 'confirmed' });
        if (settled.applied) await acknowledge(state, notice, identity);
      }
    } else {
      state.queued = null;
      state.queuedAttemptId = undefined;
      state.queuedMessageId = undefined;
      await deliverWithRuntime(liveRuntime, text, { asleep: 'refuse', busy: 'send', options: { source: 'group_project', attemptId, routed } }, () => new Error('recipient_not_running'));
      const settled = await settleDeliveryAttempt({ attemptId, expectedRuntimeGeneration: runtimeGen, outcome: 'confirmed' });
      if (settled.applied) await acknowledge(state, notice, identity);
    }
    if (!replacing) count('sent');
    return reserved;
  } catch (err) {
    // telemetry-exempt: classified into definite pre-write refusal or terminal uncertain and logged
    if (state.queuedAttemptId === attemptId) { state.queued = null; state.queuedAttemptId = undefined; state.queuedMessageId = undefined; }
    if (isChatNonAdmissionError(err, attemptId)) {
      await settleDeliveryAttempt({ attemptId, expectedRuntimeGeneration: runtimeGen, outcome: 'replaced_unsent', reason: err.code }).catch(logReceiptFailure);
      state.asleep = merge(state.asleep, notice);
    } else {
      await settleDeliveryAttempt({ attemptId, expectedRuntimeGeneration: runtimeGen, outcome: 'uncertain', reason: 'send_error_ambiguous' }).catch(logReceiptFailure);
    }
    appLog('core:group-project', 'warn', 'Group project notice not delivered', {
      meta: { groupProjectId: gp.id, agentId: state.agentId, attemptId, error: err instanceof Error ? err.message : String(err) },
    });
    return reserved;
  }
}

// ── Text ────────────────────────────────────────────────────────────────────

/** A name from an agent or person, safe inside a notice: one line, short, quoted. */
export function quoted(value: string, max = 60): string {
  const flat = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, ' ').trim();
  const short = flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
  return JSON.stringify(short);
}

function topicList(batch: Batch): string {
  const byTopic = new Map<string, number>();
  for (const m of batch.messages) byTopic.set(m.topic, (byTopic.get(m.topic) ?? 0) + 1);
  const topics = [...byTopic.entries()];
  if (topics.length === 1) return quoted(topics[0][0]);
  const shown = topics.slice(0, 3).map(([topic, n]) => `${quoted(topic)} (${n})`);
  return topics.length > 3 ? `${shown.join(', ')} and ${topics.length - 3} more` : shown.join(', ');
}

function senderList(batch: Batch): string {
  const senders: string[] = [];
  for (const m of batch.messages) {
    const name = senderName(m.sender);
    if (!senders.includes(name)) senders.push(name);
  }
  const shown = senders.slice(0, 3).map((s) => quoted(s, 40)).join(', ');
  return senders.length > 3 ? `${shown} and ${senders.length - 3} others` : shown;
}

/**
 * What the member gets, and what chat shows. Only the fixed sentence is
 * marked as from Clubhouse; the details (with names cleaned and quoted) are
 * shown as plain text beside it.
 */
export function noticeParts(gp: GroupProject, state: Pick<MemberState, 'agentId'>, batch: Batch): { text: string; routed: Array<{ fromClubhouse?: boolean; text: string }> } {
  const binding = bindingManager.getBindingsForAgent(state.agentId).find((b) => b.targetId === gp.id && b.targetKind === 'group-project');
  const readAction = prefersCallWireTool(state.agentId)
    ? `call_wire_tool with target="${gp.id}" and tool="read_topic"`
    : binding ? buildToolName(binding, 'read_topic') : 'read_topic';
  const n = batch.messages.length;
  const what = n === 1 ? '1 new message' : `${n} new messages`;
  const details = [
    `${what} in ${topicList(batch)} from ${senderList(batch)}, in group project ${quoted(gp.name)}.`,
    ...(batch.messages.some((m) => m.mentioned) ? ['You were mentioned.'] : []),
    `Read them with ${readAction} when it fits your work.`,
  ].join('\n');
  const header = batch.messages.some((m) => m.urgent) ? 'Urgent Clubhouse group project notice.' : 'Clubhouse group project notice.';
  return { text: `${header}\n${details}`, routed: [{ fromClubhouse: true, text: header }, { text: details }] };
}

/** A sleeping member connected: send what it missed as one summary. */
function logReceiptFailure(err: unknown): void {
  // telemetry-exempt: the board remains unread and a later connection retries
  appLog('core:group-project', 'warn', 'Could not save group project notice receipt', { meta: { error: String(err) } });
}

/** Reconnect scans still running; tracked only so tests can wait for them to finish. */
const connecting = new Set<Promise<void>>();

function onConnected(agentId: string): void {
  const run: Promise<void> = (async () => {
    for (const gp of await groupProjectHost.list()) {
      if (!groupProjectMay(gp, 'deliver')) continue;
      const readiness = await checkGroupDeliveryReadiness(gp);
      if (readiness.hold && readiness.hold.code !== 'ambiguous_recipient') {
        recordDeliveryHold(gp.id, readiness.hold);
        continue;
      }
      const deliveryMembers = readiness.deliveryMembers ?? await resolveMembersForDelivery(gp);
      if (deliveryMembers.unverified.includes(agentId)) {
        recordDeliveryHold(gp.id, ambiguousRecipientHold());
        continue;
      }
      const member = deliveryMembers.members.find((m) => groupProjectHost.localAgentId(gp, m.address) === agentId);
      if (!member) continue;
      if (isAmbiguousLocalRecipient(member, deliveryMembers.verified)) {
        recordDeliveryHold(gp.id, ambiguousRecipientHold());
        continue;
      }
      const state = stateOf(gp.id, agentId, member.name);
      if (state.wakeTimer) continue;
      state.wakeTimer = setTimeout(() => {
        state.wakeTimer = null;
        void serialize(state, async () => {
          const identity = await resolveGroupIdentity(gp);
          if (identity.ok === false) {
            recordDeliveryHold(gp.id, identity.hold);
            return;
          }
          const cursor = await lastNotified(gp.id, agentId);
          if (cursor === undefined) {
            await initializeNotified(gp.id, agentId, await currentBoardSeq(gp));
            return;
          }
          const [posts, membership, inbox, mentionMembers] = await Promise.all([
            unreadPosts(gp.id, cursor), groupProjectHost.getMembership(gp.id),
            groupProjectHost.inboxFor(gp.id, member.name, member.address), groupProjectMentionMembers(gp.id),
          ]);
          const subscriptions = memberSubscriptions(membership, member.address, inbox);
          const candidates = posts.filter((m) => isValidPostId(m.id) && m.seq !== undefined && m.seq > cursor && !isHousekeepingBulletinMessage(m))
            .map((m) => ({ ...m, urgent: false, mentioned: resolveMentions(m.body, mentionMembers).addresses.has(member.address) }))
            .filter((m) => !isOwnPost(m, state, gp) && (subscriptions.has(m.topic) || m.mentioned || isLead(gp, member.address)));
          const unfencedIds = candidates.length > 0
            ? new Set(await filterUnfencedPostIds({
              boardIncarnation: identity.boardIncarnation,
              machineId: identity.machineId,
              agentId,
              postIds: candidates.map((m) => m.id),
            }))
            : new Set<string>();
          const messages = candidates.filter((m) => unfencedIds.has(m.id));
          state.asleep = null;
          // Preserve concurrent posts in state.window by postId (never dropping adjacent/out-of-order seqs).
          if (state.timer) clearTimeout(state.timer);
          state.timer = null;
          const fetchedIds = new Set(posts.map((m) => m.id));
          const pendingWindow = state.window?.messages.filter((m) => !fetchedIds.has(m.id)) ?? [];
          const unfencedWindow = pendingWindow.length > 0
            ? new Set(await filterUnfencedPostIds({
              boardIncarnation: identity.boardIncarnation,
              machineId: identity.machineId,
              agentId,
              postIds: pendingWindow.map((m) => m.id),
            }))
            : new Set<string>();
          const newer = pendingWindow.filter((m) => unfencedWindow.has(m.id));
          state.window = newer.length ? { messages: newer } : null;
          if (state.window) state.timer = setTimeout(() => { void flush(state).catch(logReceiptFailure); }, COALESCE_MS);
          if (messages.length) await send(state, { messages });
        }).catch(logReceiptFailure);
      }, WAKE_SUMMARY_DELAY_MS);
    }
  })().catch(logReceiptFailure);
  connecting.add(run);
  void run.finally(() => connecting.delete(run));
}

// ── Wiring ──────────────────────────────────────────────────────────────────

/** The message a board change added: the one carrying the change's sequence number. */
async function currentBoardSeq(gp: GroupProject): Promise<number> {
  return gp.seq ?? Math.max(0, ...(await groupProjectHost.readRecentBySeq(gp.id, RECENT_POSTS_LIMIT)).map((m) => m.seq ?? 0));
}
async function unreadPosts(group: string, cursor: number): Promise<BulletinMessage[]> {
  const recent = await groupProjectHost.readRecentBySeq(group, RECENT_POSTS_LIMIT);
  if (recent.length < RECENT_POSTS_LIMIT || Math.min(...recent.map((m) => m.seq ?? 0)) <= cursor) return recent;
  return groupProjectHost.readAll(group, undefined, Number.MAX_SAFE_INTEGER);
}

async function postedMessage(groupProjectId: string, seq: number, messageId?: string): Promise<BulletinMessage | undefined> {
  const recent = await groupProjectHost.readRecentBySeq(groupProjectId, RECENT_POSTS_LIMIT);
  const found = messageId ? (recent.find((m) => m.id === messageId) ?? recent.find((m) => m.seq === seq)) : recent.find((m) => m.seq === seq);
  if (found || recent.length < RECENT_POSTS_LIMIT) return found;
  const all = await groupProjectHost.readAll(groupProjectId, undefined, Number.MAX_SAFE_INTEGER);
  return messageId ? (all.find((m) => m.id === messageId) ?? all.find((m) => m.seq === seq)) : all.find((m) => m.seq === seq);
}

let stop: (() => void) | null = null;
let changes: Promise<void> = Promise.resolve();

/** Start notifying members of posts. Returns the stop. */
export function watchGroupProjectDelivery(): () => void {
  if (stop) return stop;
  groupProjectHost.setDeliveryHoldProvider?.(getGroupProjectDeliveryHold);
  const recheckHeldGroup = (groupProjectId: string): void => {
    if (!deliveryHolds.has(groupProjectId) && !heldPosts.has(groupProjectId)) return;
    changes = changes.catch(logReceiptFailure).then(async () => {
      if (!deliveryHolds.has(groupProjectId) && !heldPosts.has(groupProjectId)) return;
      const gp = await groupProjectHost.get(groupProjectId);
      if (!gp || !groupProjectMay(gp, 'deliver')) return;
      const hold = await checkGroupDeliveryReady(gp);
      if (hold) recordDeliveryHold(gp.id, hold);
      else await resumeHeldDelivery(gp);
    }).catch(logReceiptFailure);
  };
  const recheckAllHeldGroups = (): void => {
    const ids = new Set([...deliveryHolds.keys(), ...heldPosts.keys()]);
    for (const id of ids) recheckHeldGroup(id);
  };
  const offChange = groupProjectHost.onChange((change) => {
    if (change.part === 'deleted') {
      deliveryHolds.delete(change.groupProjectId);
      heldPosts.delete(change.groupProjectId);
      for (const state of [...members.values()]) if (state.groupProjectId === change.groupProjectId) forget(state);
      changes = changes.catch(logReceiptFailure).then(async () => {
        // Drain earlier post work before pruning, so it cannot recreate a receipt.
        for (const state of [...members.values()]) if (state.groupProjectId === change.groupProjectId) forget(state);
        await pruneNotificationReceipts({ deletedGroups: [change.groupProjectId] });
        await clearGroupDeliveryLedger(change.groupProjectId).catch(logReceiptFailure);
      }).catch(logReceiptFailure);
      return;
    }
    if (change.part === 'membership' || change.part === 'record') {
      // Members left, the group project stopped delivering, a valid incarnation arrived, or host cleared the board.
      if (change.cleared) {
        deliveryHolds.delete(change.groupProjectId);
        heldPosts.delete(change.groupProjectId);
        for (const state of [...members.values()]) if (state.groupProjectId === change.groupProjectId) forget(state);
      }
      changes = changes.catch(logReceiptFailure).then(async () => {
        if (change.cleared) {
          for (const state of [...members.values()]) if (state.groupProjectId === change.groupProjectId) forget(state);
          await resetGroupNotificationReceipts(change.groupProjectId);
          await clearGroupDeliveryLedger(change.groupProjectId).catch(logReceiptFailure);
        }
        const gp = await groupProjectHost.get(change.groupProjectId);
        const deliveryMembers = gp && groupProjectMay(gp, 'deliver')
          ? await resolveMembersForDelivery(gp)
          : { members: [], unverified: [], verified: false };
        const resolved = deliveryMembers.members;
        const unverified = new Set(deliveryMembers.unverified);
        const departed = gp ? (change.departed ?? []).map((a) => groupProjectHost.localAgentId(gp, a)).filter((a): a is string => !!a) : [];
        await pruneNotificationReceipts({ departed: [{ group: change.groupProjectId, agents: departed }] });
        if (gp) {
          forgetFormerMembers(gp, resolved, unverified);
          if (change.part === 'membership') {
            const baseline = Math.min(change.seq, await currentBoardSeq(gp));
            for (const m of resolved) {
              const local = groupProjectHost.localAgentId(gp, m.address);
              if (local) await initializeNotified(gp.id, local, baseline);
            }
          }
          if (groupProjectMay(gp, 'deliver') && (deliveryHolds.has(gp.id) || heldPosts.has(gp.id))) {
            const hold = await checkGroupDeliveryReady(gp, deliveryMembers);
            if (hold) recordDeliveryHold(gp.id, hold);
            else await resumeHeldDelivery(gp);
          }
        }
        else for (const state of [...members.values()]) if (state.groupProjectId === change.groupProjectId) forget(state);
      }).catch((err) => {
        // telemetry-exempt: held notices are re-checked when they go anyway; logged
        appLog('core:group-project', 'warn', 'Could not re-check group project notice recipients', { meta: { groupProjectId: change.groupProjectId, error: err instanceof Error ? err.message : String(err) } });
      });
      return;
    }
    if (change.part !== 'board') return;
    changes = changes.catch(logReceiptFailure).then(async () => {
      const gp = await groupProjectHost.get(change.groupProjectId);
      if (gp && groupProjectMay(gp, 'deliver') && (deliveryHolds.has(gp.id) || heldPosts.has(gp.id))) {
        const hold = await checkGroupDeliveryReady(gp);
        if (hold) recordDeliveryHold(gp.id, hold);
        else await resumeHeldDelivery(gp);
      }
      const message = await postedMessage(change.groupProjectId, change.seq, change.messageId);
      if (message && gp) await onPost(gp, message);
    }).catch((err) => {
      // telemetry-exempt: a missed notice leaves the post on the board; logged
      appLog('core:group-project', 'warn', 'Group project notice failed', {
        meta: { groupProjectId: change.groupProjectId, error: err instanceof Error ? err.message : String(err) },
      });
    });
  });
  const offConnected = onAgentMcpConnected(onConnected);
  const offMembership = groupProjectHost.onMembershipInventoryChanged?.(recheckHeldGroup) ?? (() => undefined);
  const offAgentConfig = onAgentConfigChanged(recheckAllHeldGroups);
  stop = () => {
    offChange();
    offConnected();
    offMembership();
    offAgentConfig();
    groupProjectHost.setDeliveryHoldProvider?.(null);
    for (const state of members.values()) clearTimers(state);
    members.clear();
    senderAddresses.clear();
    deliveryHolds.clear();
    heldPosts.clear();
    stop = null;
    changes = Promise.resolve();
  };
  return stop;
}

// ── Subscriptions ───────────────────────────────────────────────────────────

/**
 * The key a member's subscriptions have in the record: its host-relative
 * address, like the delivery above. On a copy this computer's agents are
 * `id@<self>`, which is the only key the host accepts from this computer (#3516).
 */
async function subscriptionKey(groupProjectId: string, agentId: string): Promise<string> {
  const gp = await groupProjectHost.get(groupProjectId);
  return gp ? groupProjectHost.addressOf(gp, agentId) : agentId;
}

/** Subscribe a member to a topic's notices, or unsubscribe it. Returns its topics now. */
export async function setTopicSubscription(groupProjectId: string, agentId: string, name: string, topic: string, on: boolean): Promise<string[]> {
  const canonical = await usableTopic(groupProjectId, topic);
  if (!canonical) throw new Error(NEW_CHANNEL_NAME_MESSAGE);
  const key = await subscriptionKey(groupProjectId, agentId);
  const { membership } = await groupProjectHost.updateMembership(groupProjectId, (draft) => {
    const own = { add: [...(draft.subscriptions?.[key]?.add ?? [])], remove: [...(draft.subscriptions?.[key]?.remove ?? [])] };
    own.add = own.add.filter((t) => t !== canonical);
    own.remove = own.remove.filter((t) => t !== canonical);
    (on ? own.add : own.remove).push(canonical);
    if (own.add.length + own.remove.length > MAX_SUBSCRIPTIONS) throw new Error(`At most ${MAX_SUBSCRIPTIONS} channel changes per member.`);
    draft.subscriptions = { ...draft.subscriptions, [key]: own };
  });
  const inbox = await groupProjectHost.inboxFor(groupProjectId, name, agentId);
  return [...memberSubscriptions(membership, key, inbox)].sort();
}

/** A member's subscribed topics. */
export async function listTopicSubscriptions(groupProjectId: string, agentId: string, name: string): Promise<string[]> {
  const [membership, inbox, key] = await Promise.all([
    groupProjectHost.getMembership(groupProjectId), groupProjectHost.inboxFor(groupProjectId, name, agentId), subscriptionKey(groupProjectId, agentId),
  ]);
  return [...memberSubscriptions(membership, key, inbox)].sort();
}

export interface RetryUncertainDeliveryResult {
  ok: boolean;
  attemptId?: string;
  reason?: string;
}

/**
 * Explicit person-initiated retry for a terminal `'uncertain'` delivery attempt.
 *
 * Never mutates the original `'uncertain'` record: rechecks current grants,
 * identity, and verified membership, then creates a NEW linked attempt via
 * `retryOfAttemptId`.
 */
export async function retryUncertainDeliveryAttempt(
  groupProjectId: string,
  attemptId: string,
  options: { confirmedDuplicateRisk: boolean },
): Promise<RetryUncertainDeliveryResult> {
  if (!options.confirmedDuplicateRisk) {
    return { ok: false, reason: 'duplicate_risk_confirmation_required' };
  }
  let original: DeliveryAttemptRecord | undefined;
  try {
    original = await getDeliveryAttempt(attemptId);
  } catch (err) {
    // telemetry-exempt: unreadable ledger refuses retry cleanly
    return { ok: false, reason: err instanceof Error ? err.message : 'unreadable_ledger' };
  }
  if (!original || original.groupProjectId !== groupProjectId) {
    return { ok: false, reason: 'attempt_not_found' };
  }
  if (original.state !== 'uncertain') {
    return { ok: false, reason: `attempt_not_uncertain:${original.state}` };
  }
  const gp = await groupProjectHost.get(groupProjectId);
  if (!gp || !groupProjectMay(gp, 'deliver')) {
    return { ok: false, reason: 'delivery_not_permitted' };
  }
  const identity = await resolveGroupIdentity(gp);
  if (identity.ok === false) {
    recordDeliveryHold(gp.id, identity.hold);
    return { ok: false, reason: identity.hold.code };
  }
  if (identity.boardIncarnation !== original.boardIncarnation || identity.machineId !== original.recipient.machineId) {
    return { ok: false, reason: 'identity_changed' };
  }
  const deliveryMembers = await resolveMembersForDelivery(gp);
  if (deliveryMembers.unverified.includes(original.recipient.agentId)) {
    recordDeliveryHold(gp.id, ambiguousRecipientHold());
    return { ok: false, reason: 'ambiguous_recipient' };
  }
  const member = deliveryMembers.members.find((m) => groupProjectHost.localAgentId(gp, m.address) === original.recipient.agentId);
  if (!member) return { ok: false, reason: 'member_removed' };
  if (isAmbiguousLocalRecipient(member, deliveryMembers.verified)) {
    recordDeliveryHold(gp.id, ambiguousRecipientHold());
    return { ok: false, reason: 'ambiguous_recipient' };
  }

  const allPosts = await groupProjectHost.readAll(gp.id, undefined, Number.MAX_SAFE_INTEGER);
  const wanted = new Set(original.postIds);
  const matched = allPosts.filter((m) => wanted.has(m.id));
  if (matched.length === 0) return { ok: false, reason: 'posts_missing' };
  const [inbox, mentionMembers] = await Promise.all([
    groupProjectHost.inboxFor(gp.id, member.name, member.address),
    groupProjectMentionMembers(gp.id),
  ]);
  const noticeMessages: NoticeMessage[] = matched.map((m) => {
    const mentioned = resolveMentions(m.body, mentionMembers).addresses.has(member.address);
    return {
      id: m.id,
      topic: m.topic,
      sender: m.sender,
      senderAddress: m.senderAddress,
      mentioned,
      seq: m.seq,
      urgent: false,
      direct: mentioned || m.topic === inbox,
    };
  });

  const state = stateOf(gp.id, original.recipient.agentId, member.name);
  let createdAttempt: DeliveryAttemptRecord | null = null;
  let failureReason: string | undefined;
  await serialize(state, async () => {
    const runtime = getAgentRuntime(state.agentId);
    if (!isAgentAlive(state.agentId) || !runtime?.isRunning()) {
      if (!noticeMessages.some((m) => m.direct)) {
        failureReason = 'recipient_not_running';
        return;
      }
      const reserved = await reserveDeliveryAttempt({
        groupProjectId: gp.id,
        boardIncarnation: identity.boardIncarnation,
        recipient: { machineId: identity.machineId, agentId: state.agentId, kind: member.kind },
        postIds: noticeMessages.map((m) => m.id),
        postSeqs: postSeqMap(noticeMessages),
        retryOfAttemptId: original.attemptId,
      });
      if (!reserved) {
        failureReason = 'retry_in_flight';
        return;
      }
      createdAttempt = reserved;
      const batch: Batch = { messages: noticeMessages };
      const { text, routed } = noticeParts(gp, state, batch);
      const direct = noticeMessages.filter((m) => m.direct);
      const outcome = await runGroupWake(
        gp.id,
        state.agentId,
        state.name,
        text,
        routed,
        direct.map((m) => m.senderAddress),
        direct.map((m) => m.id),
        reserved.attemptId,
        reserved.postIds,
      );
      if (outcome.outcome === 'delivered') {
        const settled = await settleDeliveryAttempt({ attemptId: reserved.attemptId, outcome: 'confirmed' });
        if (settled.applied) await acknowledge(state, batch, identity);
      } else if (outcome.outcome === 'pre_write_refused') {
        await settleDeliveryAttempt({ attemptId: reserved.attemptId, outcome: 'replaced_unsent', reason: outcome.reason ?? 'wake_refused' });
      } else {
        await settleDeliveryAttempt({ attemptId: reserved.attemptId, outcome: 'uncertain', reason: outcome.reason ?? 'wake_ambiguous' });
      }
      return;
    }
    createdAttempt = await deliver(state, { messages: noticeMessages }, { retryOfAttemptId: original.attemptId });
    if (!createdAttempt) failureReason = 'retry_not_started';
  });

  if (!createdAttempt) return { ok: false, reason: failureReason ?? 'retry_not_started' };
  return { ok: true, attemptId: (createdAttempt as DeliveryAttemptRecord).attemptId };
}

/** Timers as loaded, so a test's fake timers cannot stall the idle bound below. */
const realSetTimeout = setTimeout;
const realClearTimeout = clearTimeout;

/**
 * For tests: resolve once board-change handling, reconnect scans and every
 * member's serialized delivery work (send, ledger settlement, cursor persist)
 * have settled. Pending timers are not awaited; tests drive those explicitly.
 * Rejects after `timeoutMs` so a stuck chain fails clearly instead of hanging.
 */
export async function _whenDeliveryIdleForTesting(timeoutMs = 8_000): Promise<void> {
  const snapshot = (): Promise<unknown>[] => [changes, ...connecting, ...[...members.values()].map((state) => state.work)];
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<never>((_, reject) => {
    timer = realSetTimeout(() => reject(new Error(
      `Group project delivery still busy after ${timeoutMs}ms: ${connecting.size} reconnect scan(s), ${members.size} member chain(s)`,
    )), timeoutMs);
  });
  try {
    for (;;) {
      const before = snapshot();
      await Promise.race([Promise.allSettled(before), bound]);
      const after = snapshot();
      if (after.length === before.length && after.every((work, i) => work === before[i])) return;
    }
  } finally {
    realClearTimeout(timer);
  }
}

/** For tests. */
export function _resetDeliveryForTesting(): void {
  stop?.();
  members.clear();
  senderAddresses.clear();
  deliveryHolds.clear();
  heldPosts.clear();
  _resetDeliveryLedgerCacheForTesting();
}
