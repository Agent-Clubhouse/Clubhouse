/**
 * The Dispatcher's chat as a group chat (#3043): what reaches it from the
 * Dispatcher's reports, and how it reads.
 *
 * Agents' messages reach the Dispatcher raw (deliverToDispatcher records each
 * one here). When the Dispatcher passes an agent's news on with tell_user, it
 * names the agent (`from`) and says what kind of news it is (`kind`). Then:
 *
 * 1. Tool noise is cleaned out (shared/dispatcher-chat-noise).
 * 2. The triage rules (dispatcher-triage) decide: now, at the next check-in,
 *    or never.
 * 3. What shows now reaches the chat as a Clubhouse update, which the group
 *    chat view doesn't show: the chat says it in its own words, naming the
 *    agent when it is an agent's news. So the user reads each piece of news
 *    once, in the Dispatcher's voice, and answers a question in the chat
 *    (#3193). The chat's reply is the news itself, with no turn after it to
 *    react to a row the user already read. The agent's own messages stay in
 *    its own chat and the Dispatcher's transcript.
 *
 * Each answer or question is matched to the user's request it is for
 * (dispatcher-requests, #3204): an answer shows now and closes it, a question
 * leaves it waiting on the user, and the chat is told its id so the user's
 * answer goes back under it.
 *
 * Whoever did the work is named (#3241). An answer in the Dispatcher's own
 * words for a request it passed to exactly one agent in this attempt, which
 * has messaged it since, is that agent's news. Otherwise the Dispatcher is reminded to name
 * the agent itself.
 *
 * The triage state (news held for a check-in, what was shown) is kept in
 * `dispatcher-news.json` beside the Dispatcher's folders, not in memory, and
 * survives a restart. Clear chat leaves it alone; Forget everything drops the
 * held news (forgetHeldNews).
 *
 * The copy in memory belongs to the folder it was read from, told apart on disk
 * rather than by path: the data folder can be an alias that is pointed
 * elsewhere, or be replaced under the same name (followFolder). While it holds
 * another folder's unsaved news, no report or check-in is taken. News taken
 * before the folder could first be told apart belongs to no other one: it joins
 * the file of the first folder that can.
 */
import * as fs from 'fs';
import * as path from 'path';
import { serialQueue } from '../../util/serial-queue';
import { replaceFile } from '../../util/atomic-file';
import { openStateFileSync } from '../../util/state-file-backup';
import { getBaseDirPath } from '../base-dir';
import { logFailure } from '../log-failure';
import { appLog } from '../log-service';
import { recordNewsTriage } from '../../telemetry/dispatcher-telemetry';
import { bindingManager } from '../clubhouse-mcp/binding-manager';
import type { MessageSender } from '../../../shared/chat';
import { unsavedNewsFolderMessage, unverifiedNewsFolderMessage } from '../../../shared/dispatcher-settings-page';
import { cleanAgentNews } from '../../../shared/dispatcher-chat-noise';
import {
  applyTriage,
  emptyTriageState,
  revertShown,
  sameNewsKey,
  triageNews,
  type HeldNews,
  type NewsItem,
  type NewsKind,
  type TriageDecision,
  type TriageState,
} from './dispatcher-triage';
import { clearAgentMessages, findInInbox, lastAgentMessage } from './dispatcher-news-inbox';
import { CHAT_UPDATE_TAG, setChatDelivery, type ChannelMessage } from './dispatcher-channel';
import { findRequestFor, reachedThisAttempt, restoreRequest, settleRequest, type DispatcherRequest } from './dispatcher-requests';
import { isDispatcherIdentityAgentId } from './dispatcher-service';

const NS = 'core:dispatcher';

/** What the Dispatcher's tell_user carries. */
export interface ChatReport {
  message: string;
  /** The agent whose news it is, by id or name. Absent for the Dispatcher's own words. */
  from?: string;
  /** Absent means news that needs the person, as tell_user always meant. */
  kind?: NewsKind;
  /** The id of the user's request it is about, from the hand-off. */
  request?: string;
}

/** What reaches the chat agent, and how the chat shows it. */
export interface ChatMessage extends ChannelMessage {
  /**
   * Call when it didn't reach the chat: it is forgotten as shown, so the
   * Dispatcher can send it again, and the request it settled is put back.
   */
  notDelivered?: () => void;
  /** A word for the Dispatcher in its tool result, such as who the news was credited to. */
  note?: string;
  /** Triaged plain text (without CHAT_UPDATE_TAG wrapper), for a live voice call sink. */
  voiceText?: string;
  /** The matched request id settled or updated by this report, if any. */
  requestId?: string;
  /** Credited agent name when this news came from another agent. */
  fromName?: string;
  /** Triage kind of the delivered report. */
  voiceKind?: 'answer' | 'needs_user' | 'check_in';
}

/** A report that isn't shown now: held for the next check-in, or never shown. */
export interface ChatHold {
  hold: 'later' | 'never';
  reason: string;
}

export type ChatDecision = ChatMessage | ChatHold;

// ── Triage state ──────────────────────────────────────────────────────────

let state: TriageState | null = null;
let loaded = false;
/** Held news was forgotten before the file could be read, so its held news is dropped too. */
let heldForgotten = false;
/** Bumped each time held news is forgotten, so news taken before that is never put back. */
let forgets = 0;
/** Why the last save failed: the file still holds what it held before. */
let unsaved: { error: unknown } | null = null;
/** Saves asked for and not finished. */
let pending = 0;
/** The folder `state` belongs to: null when there was none, undefined when it couldn't be told. */
let origin: string | null | undefined;
/** Bumped each time the state is dropped for another folder's, so nothing of one is put into the other. */
let moves = 0;
const saves = serialQueue();

export function getNewsStatePath(): string {
  return path.join(getBaseDirPath(), 'dispatcher-news.json');
}

function parseState(text: string): TriageState {
  const file = JSON.parse(text) as Partial<TriageState> | null;
  if (!file || typeof file !== 'object' || Array.isArray(file)
    || [file.held, file.shown].some((list) => list !== undefined && !Array.isArray(list))) {
    throw new Error('Not a Dispatcher news file');
  }
  const valid = (h: HeldNews) => h && typeof h.text === 'string' && typeof h.at === 'number';
  // An older file's `openRequests` count is left behind: requests are keyed now (dispatcher-requests).
  return {
    held: (file.held ?? []).filter(valid),
    shown: (file.shown ?? []).filter(valid),
    ...(typeof file.lastCheckInAt === 'number' && { lastCheckInAt: file.lastCheckInAt }),
  };
}

/** A folder's identity on disk: null when there is none, undefined when it can't be told. */
function folderIdentity(folder = getBaseDirPath()): string | null | undefined {
  try {
    const stat = fs.statSync(folder, { bigint: true, throwIfNoEntry: false });
    return stat ? `${stat.dev}:${stat.ino}` : null;
  } catch {
    // telemetry-exempt: a folder that can't be told apart is never taken for the state's own.
    return undefined;
  }
}

function inOrigin(folder?: string): boolean {
  const identity = folderIdentity(folder);
  return identity !== undefined && identity === origin;
}

/** News only this process has: a save waiting or failed, or news taken while the file couldn't be read. */
function onlyInMemory(): boolean {
  return pending > 0 || unsaved !== null
    || (!loaded && !!state && (state.held.length > 0 || state.shown.length > 0 || state.lastCheckInAt !== undefined));
}

/**
 * Keep the state to the data folder the configured path leads to now. State that
 * is all on disk in its own folder is dropped, so the other folder's file is
 * read. News only this process has is neither copied there nor dropped, unless
 * it was never tied to a folder. False while the state isn't the current folder's.
 */
function followFolder(): boolean {
  const identity = folderIdentity();
  if (state) {
    if (identity === undefined) return false;
    if (identity === origin) return true;
    // The folder couldn't be told when the news was first read, and none has
    // been read since: what is held here is no other folder's.
    if (origin === undefined && !loaded) {
      origin = identity;
      return true;
    }
    if (onlyInMemory()) return false;
    state = null;
    loaded = false;
    heldForgotten = false;
    moves++;
  }
  origin = identity;
  return identity !== undefined;
}

function readState(): TriageState {
  followFolder();
  return loadState();
}

/** Not marked loaded while the file can't be read or set aside, so nothing is saved over it. */
function loadState(): TriageState {
  if (loaded && state) return state;
  if (!inOrigin()) return (state ??= emptyTriageState());
  const opened = openStateFileSync(getNewsStatePath(), parseState, {
    unreadable: 'Dispatcher news state not read',
    damaged: 'Dispatcher news state is damaged; setting it aside',
    notSetAside: 'Damaged Dispatcher news state not set aside',
  }, (message, error) => appLog(NS, 'warn', message, { meta: { error } }));
  // A folder swapped during the read leaves no telling whose news this is.
  if (!opened || !inOrigin()) return (state ??= emptyTriageState());
  loaded = true;
  const saved = opened.saved ?? emptyTriageState();
  if (!state) return (state = saved);
  // What was held or shown while the file couldn't be read adds to what it holds.
  const lastCheckInAt = state.lastCheckInAt ?? saved.lastCheckInAt;
  state = {
    held: [...(heldForgotten ? [] : saved.held), ...state.held],
    shown: [...saved.shown, ...state.shown],
    ...(lastCheckInAt !== undefined && { lastCheckInAt }),
  };
  persist(state);
  return state;
}

/** `next` was made from what readState just returned, so it is for the same folder. */
function writeState(next: TriageState): void {
  state = next;
  const current = loadState();
  if (loaded) persist(current);
}

const otherFolder = () => new Error(unsavedNewsFolderMessage);
const unverifiedFolder = () => new Error(unverifiedNewsFolderMessage);
/** Why news is refused: only a folder known to be another one is said to have changed. */
const folderRefusal = () => (holdsOtherFolder() ? otherFolder() : unverifiedFolder());

/** True only when both folders are known and the unsaved news held here belongs to the other one. */
function holdsOtherFolder(): boolean {
  const identity = folderIdentity();
  if (identity === undefined || origin === undefined || identity === origin) return false;
  // News taken while there was no folder goes in one made since, unless that has news of its own (writeNews).
  return origin !== null || fs.existsSync(getNewsStatePath());
}

/**
 * Write into the state's own folder, never one the configured path has since
 * been pointed at: the save fails instead, and stays unsaved. The file is named
 * through the real folder, so an alias moved during the write can't redirect it.
 */
async function writeNews(body: string): Promise<void> {
  const file = getNewsStatePath();
  const folder = path.dirname(file);
  if (origin === null) {
    // There was no folder to read. One made meanwhile is used only if it has no news of its own.
    const made = await fs.promises.mkdir(folder, { recursive: true });
    if (made === undefined && fs.existsSync(file)) throw folderRefusal();
    // Nothing is written into a folder that can't be told apart; a later save looks again.
    const identity = folderIdentity();
    if (identity === undefined) throw unverifiedFolder();
    origin = identity;
  }
  const real = fs.realpathSync.native(folder);
  await replaceFile(path.join(real, path.basename(file)), body, undefined, {
    prepare: async () => {},
    check: () => { if (!inOrigin(real) || !inOrigin(folder)) throw folderRefusal(); },
  });
}

function persist(next: TriageState): void {
  const body = JSON.stringify(next, null, 2);
  pending++;
  void saves(async () => {
    unsaved = null;
    try {
      await writeNews(body);
    } catch (error) {
      // telemetry-exempt: kept as the unsaved error that later calls rethrow, and logged below
      unsaved = { error };
      logFailure(NS, 'Dispatcher news state not saved', error);
    } finally {
      pending--;
    }
  });
}

/** News waiting for the next check-in, for the check-in itself and for tests. */
export function heldNews(): readonly HeldNews[] {
  return readState().held;
}

/** Observe reports during confirmation without retrying a read that could set a file aside. */
export function cachedHeldNews(): { loaded: boolean; held: readonly HeldNews[] } {
  return { loaded: loaded && inOrigin(), held: state?.held ?? [] };
}

/**
 * Before Forget everything erases anything: rejects when the current folder's
 * held news couldn't be cleared, because another folder's news is still unsaved.
 */
export async function assertHeldNewsFolder(): Promise<void> {
  await saves.settled();
  if (!followFolder()) throw folderRefusal();
}

/**
 * Forget everything (#3046): drop the news held for the next check-in, so a
 * later check-in doesn't bring back what was forgotten. What was shown stays.
 * Resolves with how many were dropped once the file no longer holds them, and
 * rejects when it still might.
 */
export async function forgetHeldNews(): Promise<number> {
  const current = readState();
  // Another folder's unsaved news, or a folder that can't be checked: neither news nor file is touched.
  if (!inOrigin()) throw folderRefusal();
  forgets++;
  if (!loaded) heldForgotten = true;
  const dropped = current.held.length;
  if (dropped > 0) writeState({ ...current, held: [] });
  await saves.settled();
  // This save or an earlier one failed, so the file may still hold news that has left memory.
  if (unsaved && loaded) {
    persist(readState());
    await saves.settled();
  }
  if (unsaved) throw unsaved.error;
  if (!loaded) throw new Error('The news held for the next check-in could not be read, so it was not cleared.');
  return dropped;
}

// ── The delivery step ─────────────────────────────────────────────────────

export interface GroupChatDeps {
  now?: () => number;
  /** An agent the Dispatcher named that hasn't messaged it lately: by id or name, among agents wired to it. */
  findAgent?: (from: string) => MessageSender | null;
  /** Whether this is one of the Dispatcher's own agents, whose words are its own. */
  isOwnAgent?: (agentId: string) => boolean;
}

const NEVER_REASONS: Record<Extract<TriageDecision, { show: 'never' }>['reason'], string> = {
  empty: 'Nothing was left to show once tool output and ids were taken out. Write plain sentences.',
  duplicate: 'The user was already told this.',
  nothing_changed: 'Nothing changed since the last check-in, so no summary was shown.',
};

const LATER_REASONS: Record<Extract<TriageDecision, { show: 'later' }>['reason'], string> = {
  routine: 'Held for the next check-in summary.',
  nothing_asked: 'It answers no request of the user\'s, so it is held for the next check-in summary. If it is the outcome of one, send it again with its request_id.',
};

function heldLine(h: HeldNews): string {
  return h.fromName ? `- ${h.fromName}: ${h.text}` : `- ${h.text}`;
}

/** How the user's answer goes back: under the request's id, when the news is for one. */
function answerWith(request: string | undefined): string {
  return request ? `pass their answer on with start_work and request_id ${request}` : 'pass their answer on with start_work';
}

/** The chat's message for the Dispatcher's own words: a Clubhouse update the chat says in its own words. */
function ownWords(text: string, reason: 'needs_user' | 'answer', request?: string): ChatMessage {
  const about = request ? ` on request ${request}` : '';
  const then = reason === 'needs_user' && request ? ` When they answer, ${answerWith(request)}.` : '';
  return {
    text: `${CHAT_UPDATE_TAG} News for the user${about}. Tell them in your own words, briefly.${then}\n\n${text}`,
    routed: [{ fromClubhouse: true, text }],
    voiceText: text,
    voiceKind: reason,
    ...(request && { requestId: request }),
  };
}

function checkInMessage(summary: string, held: readonly HeldNews[]): ChatMessage {
  const text = `${CHAT_UPDATE_TAG} Check-in. Since the last one:\n${held.map(heldLine).join('\n')}\n\n`
    + `${summary}\n\nGive the user a short summary in your own words: what changed and anything that needs them.`;
  return { text, routed: [{ fromClubhouse: true, text: summary }], voiceText: summary, voiceKind: 'check_in' };
}

/**
 * The chat's message for an agent's news: the chat tells the user in its own words, naming the
 * agent, and that reply is the only thing the user sees of it (#3193).
 */
export function agentNews(sender: MessageSender, text: string, reason: 'needs_user' | 'answer', request?: string): ChatMessage {
  const what = reason === 'needs_user'
    ? `${sender.name} needs the user for this. Ask them in your own words, briefly, and say it comes from ${sender.name}. `
      + `Keep every option, number and name. They answer here, in this conversation; ${answerWith(request)}.`
    : `News from ${sender.name} that answers what the user asked${request ? ` in request ${request}` : ''}. `
      + `Tell them in your own words, briefly, and say it comes from ${sender.name}. `
      + 'Keep every number and name.';
  return {
    text: `${CHAT_UPDATE_TAG} ${what} Your reply is the whole message: no acknowledgment before or after it.\n\n${text}`,
    routed: [{ fromClubhouse: true, text }],
    voiceText: text,
    fromName: sender.name,
    voiceKind: reason,
    ...(request && { requestId: request }),
  };
}

/**
 * The agent an answer in the Dispatcher's own words is from (#3241): the one
 * agent it reached for the request since the last hand-off, when that agent
 * has messaged it since it was reached. An agent from an earlier attempt, or
 * one whose message came before it was reached, isn't credited: anything less
 * certain stays the Dispatcher's own words.
 */
export function creditedAgent(
  request: Pick<DispatcherRequest, 'agents' | 'reachedAt' | 'handedOffAt'>,
  now: number,
  isOwnAgent: (id: string) => boolean,
): MessageSender | null {
  const reached = reachedThisAttempt(request);
  if (reached.length !== 1 || isOwnAgent(reached[0].agentId)) return null;
  const last = lastAgentMessage(reached[0].agentId, now);
  return last && last.at >= reached[0].at ? { agentId: last.agentId, name: last.name } : null;
}

function defaultFindAgent(from: string): MessageSender | null {
  const lower = from.toLowerCase();
  const seen = new Map<string, string>();
  for (const b of bindingManager.getAllBindings()) {
    if (b.targetKind !== 'agent') continue;
    if (b.agentName) seen.set(b.agentId, b.agentName);
    if (b.targetName) seen.set(b.targetId, b.targetName);
  }
  if (seen.has(from)) return { agentId: from, name: seen.get(from)! };
  const named = [...seen].filter(([, name]) => name.toLowerCase() === lower);
  return named.length === 1 ? { agentId: named[0][0], name: named[0][1] } : null;
}

/**
 * The step between the Dispatcher's report and its chat: triage, then what the
 * chat is told. Serialized, so reports reach the chat in the order they were made.
 */
export function createGroupChatDelivery(deps: GroupChatDeps = {}): (report: ChatReport) => Promise<ChatDecision> {
  const now = deps.now ?? Date.now;
  const findAgent = deps.findAgent ?? defaultFindAgent;
  const isOwnAgent = deps.isOwnAgent ?? isDispatcherIdentityAgentId;
  const decisions = serialQueue();

  const decide = async (report: ChatReport): Promise<ChatDecision> => {
    const before = readState();
    // Refused before anything changes: another folder's news is neither shown here nor added to.
    if (holdsOtherFolder()) throw otherFolder();
    const at = now();
    const kind = report.kind ?? 'needs_user';
    let sender: MessageSender | null = report.from ? findInInbox(report.from, at) ?? findAgent(report.from) : null;
    if (sender?.agentId && isOwnAgent(sender.agentId)) sender = null;
    // An agent Clubhouse can't find, such as a name two projects share, is still that agent's news, under the name given.
    else if (!sender && report.from) sender = { name: report.from };
    const cleaned = cleanAgentNews(report.message);
    const request = findRequestFor({ kind, request: report.request, fromAgentId: sender?.agentId, fromName: sender?.name }, at);
    // The outcome of a request another agent did is that agent's news, named or not.
    let note: string | undefined;
    if (!sender && !report.from && kind === 'answer' && request) {
      sender = creditedAgent(request, at, isOwnAgent);
      note = sender
        ? `Shown as ${sender.name}'s news, since it did this work. Set from yourself next time.`
        : request.agents.length ? 'If an agent did this work, set from to it, so the user knows who did it.' : undefined;
    }
    const item: NewsItem = {
      kind,
      text: cleaned,
      at,
      ...(sender?.agentId && { fromAgentId: sender.agentId }),
      ...(sender && { fromName: sender.name }),
      ...(request && { request: request.id }),
    };
    const decision = triageNews(item, before, at);
    appLog(NS, 'info', 'Dispatcher news triage', { meta: { kind, show: decision.show, reason: 'reason' in decision ? decision.reason : undefined, fromAgent: !!sender, request: request?.id } });
    recordNewsTriage({
      kind,
      show: decision.show,
      ...('reason' in decision && { reason: decision.reason }),
      fromAgent: !!sender,
      ...(decision.show === 'check_in' && { held: decision.held.length }),
    });

    // News to show is remembered as shown now, so a repeat sent meanwhile is caught, and undone if it never reaches the chat.
    writeState(applyTriage(before, item, decision, at));
    const forgetsThen = forgets;
    const movesThen = moves;
    const originThen = origin;
    if (decision.show === 'never') return { hold: 'never', reason: NEVER_REASONS[decision.reason] };
    if (decision.show === 'later') return { hold: 'later', reason: LATER_REASONS[decision.reason] };
    const settled = request && decision.show === 'now' ? settleRequest(request.id, decision.reason, at) : null;
    const notDelivered = () => {
      const current = readState();
      // Nothing from one folder's news goes back into another's. Once dropped
      // and read again, it goes back only into the same folder's file, while
      // that still records this news as shown.
      const readAgain = loaded && typeof originThen === 'string' && origin === originThen && inOrigin()
        && current.shown.some((n) => n.at === item.at && n.text === item.text && n.fromAgentId === item.fromAgentId);
      if (moves === movesThen || readAgain) {
        // What a check-in took is held again, unless it was forgotten meanwhile or is held again already.
        const undo = decision.show !== 'check_in' ? decision : {
          ...decision,
          held: forgets !== forgetsThen ? [] : decision.held.filter((taken) => !current.held.some(
            (h) => h.fromAgentId === taken.fromAgentId && sameNewsKey(h.text) === sameNewsKey(taken.text))),
        };
        writeState(revertShown(current, item, undo));
      }
      if (settled) restoreRequest(settled, now());
    };
    if (decision.show === 'check_in') return { ...checkInMessage(cleaned, decision.held), notDelivered };
    return {
      ...(sender ? agentNews(sender, cleaned, decision.reason, request?.id) : ownWords(cleaned, decision.reason, request?.id)),
      notDelivered,
      ...(note && { note }),
    };
  };

  return (report) => decisions(() => decide(report));
}

let uninstall: (() => void) | null = null;

/** Make the Dispatcher's chat a group chat: install the triage. */
export function installGroupChat(deps: GroupChatDeps = {}): void {
  uninstall?.();
  setChatDelivery(createGroupChatDelivery(deps));
  uninstall = () => { setChatDelivery(null); };
}

/** For tests. */
export async function _resetDispatcherNewsForTesting(): Promise<void> {
  await saves.settled();
  uninstall?.();
  uninstall = null;
  clearAgentMessages();
  state = null;
  loaded = false;
  heldForgotten = false;
  unsaved = null;
  origin = undefined;
}

/** For tests: wait for the state file to be written. */
export function _whenNewsSavedForTesting(): Promise<void> {
  return saves.settled();
}
