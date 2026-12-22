import * as fsp from 'fs/promises';
import { replaceFile } from '../../util/atomic-file';
import { readStateFileSync, setAsideStateFileSync } from '../../util/state-file-backup';
import { localCallInputs } from '../dispatcher-federation-local-work';
import type { FederatedRequest } from '../../../shared/dispatcher-federation-requests';
/**
 * The user's requests to the Dispatcher (#3237, #3204). Each start_work gets a
 * request id that stays with it until its outcome reaches the chat:
 *
 * - An answer the Dispatcher reports for it (tell_user with its id, or news
 *   from an agent it reached for it) closes it as done. A question about it
 *   leaves it waiting on the user, and their answer, handed off with the same
 *   id, opens it again.
 * - Its turn failing, being stopped, or the Dispatcher's session ending before
 *   it was read ends it, and the chat is told (dispatcher-request-outcomes).
 *   So is no outcome for too long.
 * - A retry names the request, or repeats its words: it is handed off again
 *   under the same id, with the steps already done (#3241), so it resumes
 *   instead of repeating them. The same words while it is still under way
 *   aren't handed off twice.
 *
 * Requests under way show the Dispatcher as working (#3220). This module has
 * no Dispatcher imports, so its service can read it; the caller says which
 * agent's chat events are the Dispatcher's.
 *
 * Kept in `dispatcher-requests.json` beside the Dispatcher's folders, so an
 * answer after a restart still finds its request.
 */
import * as path from 'path';
import { getBaseDirPath } from '../base-dir';
import { appLog } from '../log-service';
import { deadlineTimer } from '../timing';
import type { ChatEvent, MessageDelivery, TurnStopReason } from '../../../shared/chat';
import type { NewsKind } from './dispatcher-triage';

const NS = 'core:dispatcher';

export type RequestStatus = 'under_way' | 'waiting_user' | 'done' | 'failed' | 'cancelled' | 'timed_out';

/** How a request ended without an answer: what the chat is told. */
export type RequestEnding = 'failed' | 'cancelled' | 'timed_out';

/**
 * Where the Dispatcher's work is on it: still being handed off, waiting for
 * the turn that reads it, in that turn, or past it.
 */
export type RequestTurn = 'sending' | 'awaiting' | 'in_turn' | 'past';

export interface DispatcherRequest {
  /** Accepted by a replaced process; never silently replayed or withdrawn as unsent. */
  outcomeUnknown?: true;
  /** Its queued input is held in this app until a successful Restart. */
  recoveryHeld?: true;
  /** The host proved this held request had not reached the provider. */
  recoveryUnsent?: true;
  /** A relaunch must tell the person about input that was held in memory. */
  recoveryNoticePending?: true;
  /** Main-only lineage captured when local work is created, never accepted from tool args. */
  federationInputs?: FederatedRequest[];
  id: string;
  /** Authenticated remote provenance; never parsed from request text. */
  remote?: { machineId: string; machineName: string; agentId: string; agentName: string; originRequestId: string };
  /** The request as the chat first handed it off, for spotting a retry. */
  text: string;
  /** When it was first made. */
  at: number;
  /** When it was last handed off: a follow-up or retry starts its clock again. */
  handedOffAt: number;
  status: RequestStatus;
  turn: RequestTurn;
  /** When the turn that read it ended. */
  turnEndedAt?: number;
  /** Agents the Dispatcher messaged or woke while it worked on it: their news is for it. */
  agents: string[];
  /** When the Dispatcher last messaged or woke each of `agents`, so credit goes only to this attempt's (#3241). */
  reachedAt?: Record<string, number>;
  /** When it got its outcome. */
  endedAt?: number;
  /** Steps of it already done, oldest first, so a retry doesn't repeat them (#3241). */
  done?: string[];
}

/** A request nobody answered in a week is no longer one an answer can be for. */
export const REQUEST_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** No outcome this long after a hand-off: the chat hears there is none yet. */
export const REQUEST_TIMEOUT_MS = 2 * 60 * 60 * 1000;
/** Its turn ended and no agent was reached for it: nothing is left to wait on for long. */
export const QUIET_TIMEOUT_MS = 10 * 60 * 1000;
const REQUESTS_MAX = 50;
const TEXT_MAX = 1_000;
const DETAIL_MAX = 300;
/** A finished step: one short line. */
export const STEP_MAX = 200;
/** At most this many steps are kept per request; the oldest go first. */
export const STEPS_MAX = 20;

/** Request text as compared for a retry: case, spacing and punctuation don't count. */
export function sameRequestKey(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}#]+/gu, ' ').trim().slice(0, TEXT_MAX);
}

/** When a request under way times out, or null for one that isn't. */
export function requestDeadline(r: DispatcherRequest): number | null {
  if (r.status !== 'under_way' || r.recoveryHeld) return null;
  if (r.turn === 'past' && r.agents.length === 0) return (r.turnEndedAt ?? r.handedOffAt) + QUIET_TIMEOUT_MS;
  return r.handedOffAt + REQUEST_TIMEOUT_MS;
}

/** What a report says about itself, for finding the request it is for. */
export interface RequestQuery {
  kind: NewsKind;
  /** The id the Dispatcher gave. */
  request?: string;
  /** The agent whose news it is, when Clubhouse found it. */
  fromAgentId?: string;
  /** The name given, found or not. Absent, with no id, for the Dispatcher's own words. */
  fromName?: string;
}

const isOpen = (r: DispatcherRequest) => r.status === 'under_way' || r.status === 'waiting_user';

/**
 * The request a report is for, if any. Only answers and questions are for a
 * request. In order:
 * 1. The id the Dispatcher gave, when it names a request.
 * 2. An agent's news: the latest open request that agent was reached for.
 *    News from an agent reached for none, or only for closed ones, is for
 *    none (#3204): its later progress isn't an answer.
 * 3. The Dispatcher's own words in the turn reading a request: that request.
 *    Its own words in any other turn, such as a failed Action or a missing
 *    permission, are for none (#3204).
 * 4. An answer, when exactly one request is under way and nothing else could
 *    be meant: that one.
 */
export function matchRequest(requests: readonly DispatcherRequest[], q: RequestQuery, now: number): DispatcherRequest | undefined {
  if (q.kind !== 'answer' && q.kind !== 'needs_user') return undefined;
  const live = requests.filter((r) => now - r.handedOffAt < REQUEST_TTL_MS);
  if (q.request) {
    const named = live.find((r) => r.id === q.request);
    if (named) return named;
  }
  if (q.fromAgentId) {
    const reached = live.filter((r) => isOpen(r) && r.agents.includes(q.fromAgentId!));
    if (reached.length) return [...reached].sort((a, b) => b.handedOffAt - a.handedOffAt)[0];
  }
  const underWay = live.filter((r) => r.status === 'under_way');
  const ownWords = !q.fromAgentId && !q.fromName;
  if (ownWords) {
    const reading = underWay.find((r) => r.turn === 'in_turn');
    if (reading) return reading;
  }
  if (q.kind === 'answer' && underWay.length === 1 && (ownWords || underWay[0].agents.length === 0)) return underWay[0];
  return undefined;
}

// ── State ─────────────────────────────────────────────────────────────────

let requests: DispatcherRequest[] | null = null;
/** False while the saved file can't be read or set aside: nothing is saved over it. */
let loaded = false;
let saving: Promise<void> = Promise.resolve();
const timer = deadlineTimer(() => checkRequestTimeouts(), { unref: true, wakeEachStep: true });
const listeners = new Set<() => void>();

export type RequestEndedHandler = (request: DispatcherRequest, ending: RequestEnding, detail?: string) => void;
let endedHandler: RequestEndedHandler | null = null;
let recoveringWork = false;

export function getRequestsPath(): string {
  return path.join(getBaseDirPath(), 'dispatcher-requests.json');
}

function validRequest(r: unknown): r is DispatcherRequest {
  const v = r as DispatcherRequest | null;
  return !!v && typeof v.id === 'string' && typeof v.text === 'string' && typeof v.at === 'number'
    && typeof v.handedOffAt === 'number' && typeof v.status === 'string' && Array.isArray(v.agents);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function parseRequests(text: string): DispatcherRequest[] {
  const file = JSON.parse(text) as { requests?: unknown } | null;
  if (!file || !Array.isArray(file.requests)) throw new Error('Not a Dispatcher requests file');
  return file.requests.filter(validRequest);
}

function load(now = Date.now()): DispatcherRequest[] {
  if (loaded && requests) return requests;
  const file = getRequestsPath();
  const read = readStateFileSync(file, { parse: parseRequests });
  if (read.state === 'io-failed') {
    appLog(NS, 'warn', 'Dispatcher requests not read', { meta: { error: errorText(read.error) } });
    return (requests ??= []);
  }
  if (read.state === 'corrupt') {
    appLog(NS, 'warn', 'Dispatcher requests are damaged; setting them aside', { meta: { error: errorText(read.error) } });
    try {
      setAsideStateFileSync(file, { setAsidePath: (attempt) => `${file}.corrupt-${Date.now()}-${attempt}` });
    } catch (err) {
      // telemetry-exempt: logged; the damaged file stays where it is and is not saved over
      appLog(NS, 'warn', 'Damaged Dispatcher requests not set aside', { meta: { error: errorText(err) } });
      return (requests ??= []);
    }
  }
  const saved = read.state === 'good' ? read.value : [];
  // Requests made while the file couldn't be read stay as they are, after the saved ones.
  const made = requests ?? [];
  loaded = true;
  requests = saved.filter((r) => now - r.handedOffAt < REQUEST_TTL_MS).map((r) => {
    // The turns it waited on ended with the last run. One that ran out meanwhile is too stale to tell the user about.
    const next: DispatcherRequest = { ...r, agents: r.agents.filter((a) => typeof a === 'string') };
    if (next.recoveryHeld) {
      // Held queued input lives only in the old app process. A relaunch cannot
      // claim it still has that input or silently submit it again.
      delete next.recoveryHeld;
      next.status = 'failed';
      if (!next.recoveryUnsent) next.outcomeUnknown = true;
      else delete next.outcomeUnknown;
      next.recoveryNoticePending = true;
      next.endedAt = now;
    }
    if (Array.isArray(r.done)) next.done = r.done.filter((d) => typeof d === 'string');
    else delete next.done;
    if (r.reachedAt && typeof r.reachedAt === 'object') {
      next.reachedAt = Object.fromEntries(Object.entries(r.reachedAt).filter(([a, at]) => next.agents.includes(a) && typeof at === 'number'));
    } else {
      delete next.reachedAt;
    }
    if (next.turn !== 'past') {
      next.turn = 'past';
      next.turnEndedAt = now;
    }
    const deadline = requestDeadline(next);
    if (deadline !== null && deadline <= now) {
      next.status = 'timed_out';
      next.endedAt = now;
    }
    return next;
  }).filter((r) => !made.some((m) => m.id === r.id)).concat(made);
  if (made.length > 0 || requests.some(request => request.recoveryNoticePending)) save();
  schedule();
  return requests;
}

function save(): void {
  load();
  if (!loaded) return;
  const body = JSON.stringify({ requests }, null, 2);
  const file = getRequestsPath();
  saving = saving.then(async () => {
    try {
      await fsp.mkdir(path.dirname(file), { recursive: true });
      await replaceFile(file, body, undefined);
    } catch (err) {
      // telemetry-exempt: the requests stay in memory for this run; logged
      appLog(NS, 'warn', 'Dispatcher requests not saved', { meta: { error: err instanceof Error ? err.message : String(err) } });
    }
  });
}

function changed(now = Date.now()): void {
  if (!requests) return;
  requests = requests.filter((r) => now - r.handedOffAt < REQUEST_TTL_MS).slice(-REQUESTS_MAX);
  save();
  schedule();
  for (const listener of listeners) {
    try {
      listener();
    } catch (err) {
      // telemetry-exempt: logged; one listener must not stop the others
      appLog(NS, 'warn', 'Dispatcher request listener failed', { meta: { error: err instanceof Error ? err.message : String(err) } });
    }
  }
}

function copy(r: DispatcherRequest): DispatcherRequest {
  return { ...r, ...(r.federationInputs && { federationInputs: structuredClone(r.federationInputs) }), ...(r.remote && { remote: { ...r.remote } }), agents: [...r.agents], ...(r.done && { done: [...r.done] }), ...(r.reachedAt && { reachedAt: { ...r.reachedAt } }) };
}

function find(id: string): DispatcherRequest | undefined {
  return load().find((r) => r.id === id);
}

/** Every request kept, oldest first. */
export function getRequests(): DispatcherRequest[] {
  return load().map(copy);
}

export function getRequest(id: string): DispatcherRequest | undefined {
  const r = find(id);
  return r && copy(r);
}

/** How many requests are under way: handed off, with no outcome back yet. */
export function requestsUnderWay(): number {
  return load().filter((r) => r.status === 'under_way').length;
}

/** Hear of every change to the requests. Returns a function that stops listening. */
export function onRequestsChanged(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/**
 * Who tells the chat that a request ended without an answer. Timeouts run
 * only while someone is: null stops telling, and stops the timer.
 */
export function setRequestEndedHandler(handler: RequestEndedHandler | null): void {
  endedHandler = handler;
  schedule();
}

function end(r: DispatcherRequest, ending: RequestEnding, now: number, detail?: string): void {
  r.status = ending;
  r.turn = 'past';
  r.endedAt = now;
  appLog(NS, 'info', 'Dispatcher request ended', { meta: { request: r.id, ending } });
  const clean = detail?.trim().slice(0, DETAIL_MAX) || undefined;
  try {
    endedHandler?.(copy(r), ending, clean);
  } catch (err) {
    // telemetry-exempt: logged; the request is ended either way
    appLog(NS, 'warn', 'Dispatcher request outcome not passed on', { meta: { request: r.id, error: err instanceof Error ? err.message : String(err) } });
  }
}

// ── Starting a request ────────────────────────────────────────────────────

export type BeginResult =
  /** A new request. */
  | { kind: 'new'; request: DispatcherRequest }
  /** An earlier request handed off again: a follow-up, or a retry of one that ended without an answer. */
  | { kind: 'again'; request: DispatcherRequest; previous: DispatcherRequest }
  /** The same request is already under way: it isn't handed off twice. */
  | { kind: 'already'; request: DispatcherRequest }
  /** The id named no request. */
  | { kind: 'unknown' };

function newId(now: number): string {
  return `req_${now.toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function reopen(r: DispatcherRequest, now: number): BeginResult {
  const previous = copy(r);
  r.status = 'under_way';
  r.turn = 'sending';
  r.handedOffAt = now;
  delete r.endedAt;
  delete r.turnEndedAt;
  delete r.outcomeUnknown;
  delete r.recoveryUnsent;
  delete r.recoveryNoticePending;
  changed(now);
  return { kind: 'again', request: copy(r), previous };
}

/**
 * The chat or voice front end hands a request off. With an id, that request is
 * handed off again. Without one, the same words as a request under way are that
 * request, and the same words as one that ended without an answer retry it.
 * With `allowRepeat`, live spoken requests still honor any `recoveryHeld` entry
 * but otherwise start a fresh request even if identical words were asked earlier.
 */
export function beginRequest(text: string, now = Date.now(), id?: string, options: { allowRepeat?: boolean } = {}): BeginResult {
  const all = load(now);
  if (id) {
    const named = all.find((r) => r.id === id);
    if (named?.recoveryHeld) return { kind: 'already', request: copy(named) };
    return named ? reopen(named, now) : { kind: 'unknown' };
  }
  const key = sameRequestKey(text);
  const same = all.filter((r) => sameRequestKey(r.text) === key);
  const held = same.find(request => request.recoveryHeld);
  if (held) return { kind: 'already', request: copy(held) };
  if (!options.allowRepeat) {
    const underWay = same.find((r) => r.status === 'under_way');
    if (underWay) return { kind: 'already', request: copy(underWay) };
    const ended = same.filter((r) => r.status === 'failed' || r.status === 'cancelled' || r.status === 'timed_out').pop();
    if (ended) return reopen(ended, now);
  }
  const request: DispatcherRequest = {
    ...(localCallInputs().length && { federationInputs: structuredClone(localCallInputs()) }),
    id: newId(now), text: text.slice(0, TEXT_MAX), at: now, handedOffAt: now, status: 'under_way', turn: 'sending', agents: [],
  };
  all.push(request);
  changed(now);
  return { kind: 'new', request: copy(request) };
}

/** The hand-off didn't go: forget a new request, and put back one handed off again. */
export function withdrawRequest(begun: BeginResult, now = Date.now()): void {
  if (begun.kind !== 'new' && begun.kind !== 'again') return;
  const all = load(now);
  const i = all.findIndex((r) => r.id === begun.request.id);
  if (i < 0) return;
  if (all[i].outcomeUnknown) return;
  if (begun.kind === 'new') all.splice(i, 1);
  else all[i] = copy(begun.previous);
  changed(now);
}

/** An exact Restart signal says this attempt may have reached the old provider. */
export function markRequestOutcomeUnknown(id: string, now = Date.now()): void {
  const request = find(id);
  if (!request || request.outcomeUnknown || request.status === 'done') return;
  request.outcomeUnknown = true; request.status = 'failed'; request.turn = 'past'; request.endedAt = now;
  delete request.recoveryUnsent;
  if (recoveringWork) request.recoveryHeld = true;
  changed(now);
}

// ── The Dispatcher's turns ────────────────────────────────────────────────

/** Counts of the Dispatcher's turns, so a hand-off can tell which turn reads it. */
interface TurnMark { started: number; ended: number }

const turns = {
  started: 0,
  ended: 0,
  open: false,
  /** `started` when the open turn began. */
  openSeq: 0,
  /** The error the open turn reported, for the chat. */
  error: undefined as string | undefined,
  last: null as null | { startSeq: number; endSeq: number; ending: RequestEnding | null; detail?: string; at: number },
};

/** Take before handing off; give to noteHandedOff after. */
export function workTurnMark(): TurnMark {
  return { started: turns.started, ended: turns.ended };
}

function endingFor(stop: TurnStopReason): RequestEnding | null {
  switch (stop) {
    case 'end_turn': return null;
    case 'cancelled': return 'cancelled';
    case 'timeout': return 'timed_out';
    default: return 'failed';
  }
}

/** Its turn is over: past it, or ended with the turn. */
function afterTurn(r: DispatcherRequest, ending: RequestEnding | null, now: number, detail?: string): void {
  if (ending && r.status === 'under_way') {
    end(r, ending, now, detail);
    return;
  }
  r.turn = 'past';
  r.turnEndedAt = now;
}

/**
 * The hand-off reached the Dispatcher: which turn reads it. A steer joins the
 * turn running now; a prompt or a wake starts one; a queued message waits for
 * the turn after this one.
 */
export function noteHandedOff(id: string, delivery: MessageDelivery | 'woke', mark: TurnMark, now = Date.now()): void {
  const r = find(id);
  if (!r || r.turn !== 'sending') return;
  if (r.recoveryHeld) { delete r.recoveryHeld; r.handedOffAt = now; }
  delete r.recoveryUnsent;
  // A turn still running wins over one that ended: a hand-off that waited behind another (deliveries go one at a
  // time) can see that one's turn start and end before its own starts, or before the turn it steered into ends.
  const last = turns.last;
  if (delivery === 'steer') {
    if (turns.open) r.turn = 'in_turn';
    else if (last && last.endSeq > mark.ended) afterTurn(r, last.ending, now, last.detail);
    else r.turn = 'awaiting';
  } else if (delivery !== 'queued' && turns.open && turns.openSeq > mark.started) {
    r.turn = 'in_turn';
  } else if (delivery !== 'queued' && last && last.startSeq > mark.started) {
    // Its turn started and ended while it was being handed off.
    afterTurn(r, last.ending, now, last.detail);
  } else {
    r.turn = 'awaiting';
  }
  changed(now);
}

/** One of the Dispatcher's own chat events. The caller filters to its agent. */
export function noteWorkEvent(event: ChatEvent, now = Date.now()): void {
  // The replacement owns the old session's outcomes. Its stop/turn events must
  // neither cancel unsent requests nor generate one chat update per request.
  if (recoveringWork) return;
  const all = load(now);
  switch (event.type) {
    case 'turn_started': {
      turns.started++;
      turns.open = true;
      turns.openSeq = turns.started;
      turns.error = undefined;
      let moved = false;
      for (const r of all) {
        if (r.status === 'under_way' && r.turn === 'awaiting' && !r.recoveryHeld) { r.turn = 'in_turn'; delete r.recoveryUnsent; moved = true; }
      }
      if (moved) changed(now);
      return;
    }
    case 'error':
      if (!event.data.willRetry) turns.error = event.data.message;
      return;
    case 'turn_ended': {
      turns.ended++;
      const ending = endingFor(event.data.stopReason);
      turns.last = { startSeq: turns.openSeq, endSeq: turns.ended, ending, detail: turns.error, at: now };
      turns.open = false;
      const reading = all.filter((r) => r.turn === 'in_turn');
      for (const r of reading) afterTurn(r, ending, now, turns.error);
      turns.error = undefined;
      if (reading.length) changed(now);
      return;
    }
    case 'session_ended':
    case 'session_state': {
      if (event.type === 'session_state' && event.data.state !== 'error') return;
      const wasOpen = turns.open;
      turns.open = false;
      if (wasOpen) {
        turns.ended++;
        turns.last = { startSeq: turns.openSeq, endSeq: turns.ended, ending: 'failed', detail: turns.error, at: now };
      }
      const ending: RequestEnding = event.type === 'session_ended' && event.data.reason === 'stopped' ? 'cancelled' : 'failed';
      const detail = turns.error ?? (event.type === 'session_ended' ? event.data.message : undefined);
      const waiting = all.filter((r) => r.status === 'under_way' && !r.recoveryHeld && (r.turn === 'awaiting' || r.turn === 'in_turn'));
      for (const r of waiting) end(r, ending, now, detail);
      turns.error = undefined;
      if (waiting.length) changed(now);
      return;
    }
    default:
      return;
  }
}

/** Hold request accounting while the runtime replaces its process and retains unsent input. */
export function beginWorkRequestRecovery(startNow = Date.now()): {
  finish(restoredTaskIds: readonly string[], unknownTaskIds: readonly string[], provenUnsentTaskIds?: readonly string[], finishNow?: number): string[];
  abort(): void;
} {
  if (recoveringWork) throw new Error('Work recovery is already under way.');
  recoveringWork = true;
  const waiting = waitingRequests(startNow);
  const priorRequests = new Map(load(startNow).map(request => [request.id, copy(request)]));
  const priorHeld = new Map(load(startNow).map(request => [request.id, { held: request.recoveryHeld, unsent: request.recoveryUnsent }]));
  for (const request of load(startNow)) if (request.status === 'under_way' && request.turn !== 'past') {
    request.recoveryHeld = true;
  }
  changed(startNow);
  let finished = false;
  return {
    finish(restoredTaskIds, unknownTaskIds, provenUnsentTaskIds = [], now = startNow) {
      if (finished) return [];
      finished = true;
      const restored = new Set(restoredTaskIds);
      const unsent = new Set(provenUnsentTaskIds);
      for (const id of unknownTaskIds) { unsent.delete(id); restored.delete(id); }
      const unknown = new Set([...waiting.ids, ...unknownTaskIds].filter(id => !unsent.has(id)));
      const ended: string[] = [];
      const all = load(now);
      for (const id of unsent) if (!all.some(request => request.id === id) && priorRequests.has(id)) all.push(copy(priorRequests.get(id)!));
      for (const r of all) {
        if (r.outcomeUnknown) {
          if (r.status === 'failed' && r.recoveryHeld) { delete r.recoveryHeld; ended.push(r.id); }
          continue;
        }
        if (unsent.has(r.id) && !restored.has(r.id)) {
          r.status = 'failed'; r.turn = 'past'; r.endedAt = now; r.recoveryUnsent = true;
          delete r.outcomeUnknown; delete r.recoveryHeld; continue;
        }
        if (r.status !== 'under_way' && !(r.status === 'waiting_user' && unknown.has(r.id))) continue;
        if (restored.has(r.id)) {
          r.turn = 'awaiting';
          r.handedOffAt = now;
          delete r.recoveryHeld;
          delete r.recoveryUnsent;
          delete r.turnEndedAt;
        } else if (unknown.has(r.id)) {
          // No automatic retry, and no claim that an accepted action did not run.
          r.status = 'failed';
          r.outcomeUnknown = true;
          delete r.recoveryUnsent;
          delete r.recoveryHeld;
          r.turn = 'past';
          r.endedAt = now;
          ended.push(r.id);
        }
      }
      turns.open = false;
      turns.error = undefined;
      recoveringWork = false;
      changed(now);
      return ended;
    },
    abort() {
      if (finished) return;
      finished = true; recoveringWork = false;
      for (const request of load(startNow)) {
        const prior = priorHeld.get(request.id);
        if (!prior) { delete request.recoveryHeld; delete request.recoveryUnsent; continue; }
        if (prior.held) request.recoveryHeld = true; else delete request.recoveryHeld;
        if (prior.unsent) request.recoveryUnsent = true; else delete request.recoveryUnsent;
      }
      changed(startNow);
    },
  };
}

/** End only input the runtime proved was still unsent when the hold expired. */
export function endHeldRequestsNotSent(ids: readonly string[], now = Date.now()): void {
  const wanted = new Set(ids);
  for (const request of load(now)) {
    if (!wanted.has(request.id) || request.outcomeUnknown || request.status === 'done') continue;
    request.status = 'failed'; request.turn = 'past'; request.endedAt = now;
    request.recoveryUnsent = true;
    delete request.recoveryHeld;
  }
  changed(now);
}

/** Held requests wait for Restart or its hold limit, without inviting a duplicate retry. */
export function holdQueuedRequestsForRecovery(provenUnsentTaskIds: readonly string[] = [], attemptedTaskIds?: readonly string[], now = Date.now()): void {
  const unsent = new Set(provenUnsentTaskIds);
  const attempted = new Set(attemptedTaskIds);
  let moved = false;
  for (const request of load(now)) {
    if (request.status === 'under_way' && (request.turn === 'awaiting' || request.turn === 'sending' || request.turn === 'in_turn')) {
      if (!request.recoveryHeld) { request.recoveryHeld = true; moved = true; }
      if (attempted.has(request.id)) {
        if (request.recoveryUnsent) { delete request.recoveryUnsent; moved = true; }
      } else if ((unsent.has(request.id) || attemptedTaskIds !== undefined && request.turn === 'sending') && !request.recoveryUnsent) {
        request.recoveryUnsent = true; moved = true;
      }
    }
  }
  if (moved) changed(now);
}


/** Relauch notices contain ids and outcomes, never a replay of saved input. */
export function pendingRestartRequestNotice(): DispatcherRequest[] {
  return load().filter(request => request.recoveryNoticePending).map(copy);
}
export function acknowledgeRestartRequestNotice(ids: readonly string[]): void {
  const wanted = new Set(ids);
  for (const request of load()) if (wanted.has(request.id)) delete request.recoveryNoticePending;
  changed();
}

/** The requests a controller conversation owes an outcome, taken before Start fresh replaces it (#3240). */
export interface WaitingRequests {
  ids: string[];
  /** Turns started by then: a later one is the new conversation's. */
  started: number;
}

/** Take before the controller conversation is replaced; give to endWaitingRequests after. */
export function waitingRequests(now = Date.now()): WaitingRequests {
  const ids = load(now).filter((r) => r.status === 'under_way' && (r.turn === 'awaiting' || r.turn === 'in_turn')).map((r) => r.id);
  return { ids, started: turns.started };
}

/**
 * The controller conversation was replaced by Start fresh (#3240): a request that
 * was waiting for a turn of it, or read by a turn it cut short, never gets an
 * outcome there. Each still under way ends as `ending`, and the chat is told.
 * A hand-off that landed after the snapshot is the new conversation's and
 * is left alone. Returns how many ended.
 */
export function endWaitingRequests(ending: RequestEnding, waiting: WaitingRequests, now = Date.now()): number {
  const all = load(now);
  // The old conversation's open turn ended with it, unless the new one has started a turn since.
  if (turns.started === waiting.started) {
    turns.open = false;
    turns.error = undefined;
  }
  const owed = new Set(waiting.ids);
  const ended = all.filter((r) => owed.has(r.id) && r.status === 'under_way' && r.turn !== 'sending');
  for (const r of ended) end(r, ending, now, 'The controller session started fresh before this request had an outcome.');
  if (ended.length) changed(now);
  return ended.length;
}

/** The Dispatcher messaged or woke an agent: that agent's news is for the requests its turn is reading. */
export function noteAgentReached(agentId: string, now = Date.now()): void {
  const reading = load(now).filter((r) => r.status === 'under_way' && r.turn === 'in_turn');
  for (const r of reading) {
    if (!r.agents.includes(agentId)) r.agents.push(agentId);
    r.reachedAt = { ...r.reachedAt, [agentId]: now };
  }
  if (reading.length) changed(now);
}

/** The agents reached for a request since it was last handed off: this attempt's, not an earlier one's. */
export function reachedThisAttempt(r: Pick<DispatcherRequest, 'agents' | 'reachedAt' | 'handedOffAt'>): Array<{ agentId: string; at: number }> {
  return r.agents
    .map((agentId) => ({ agentId, at: r.reachedAt?.[agentId] }))
    .filter((a): a is { agentId: string; at: number } => a.at !== undefined && a.at >= r.handedOffAt);
}

// ── Steps done ────────────────────────────────────────────────────────────

/** A step as kept: one line, cut to STEP_MAX. */
function cleanStep(step: string): string {
  const line = step.replace(/\s+/g, ' ').trim();
  return line.length > STEP_MAX ? `${line.slice(0, STEP_MAX - 1)}…` : line;
}

/** The steps already done, as a list to resume from, or nothing when there are none. */
export function doneList(r: Pick<DispatcherRequest, 'done'>): string | null {
  return r.done?.length ? r.done.map((d) => `- ${d}`).join('\n') : null;
}

/**
 * Steps of a request that are done, from the Dispatcher's tell_user (#3241).
 * A step already noted isn't noted twice. Returns how many were new, or null
 * when the id names no request.
 */
export function noteRequestDone(id: string, steps: readonly string[], now = Date.now()): number | null {
  const r = find(id);
  if (!r) return null;
  const done = r.done ?? [];
  const known = new Set(done.map(sameRequestKey));
  let added = 0;
  for (const step of steps.map(cleanStep)) {
    const key = sameRequestKey(step);
    if (!key || known.has(key)) continue;
    known.add(key);
    done.push(step);
    added++;
  }
  if (!added) return 0;
  r.done = done.slice(-STEPS_MAX);
  changed(now);
  return added;
}

// ── Outcomes ──────────────────────────────────────────────────────────────

/** The request a report is for, among those kept. */
export function findRequestFor(q: RequestQuery, now = Date.now()): DispatcherRequest | undefined {
  const r = matchRequest(load(now), q, now);
  return r && copy(r);
}

/**
 * A report for a request reached the chat: an answer closes it, a question
 * about one under way leaves it waiting on the user. Returns the request as
 * it was, for restoreRequest when the report doesn't reach the chat after
 * all, or null when nothing changed.
 */
export function settleRequest(id: string, reason: 'answer' | 'needs_user', now = Date.now()): DispatcherRequest | null {
  const r = find(id);
  if (!r) return null;
  const previous = copy(r);
  if (reason === 'answer' && r.status !== 'done') {
    r.status = 'done';
    delete r.recoveryHeld;
    r.endedAt = now;
  } else if (reason === 'needs_user' && r.status === 'under_way') {
    r.status = 'waiting_user';
  } else {
    return null;
  }
  changed(now);
  return previous;
}

/** Put a request back as settleRequest found it. */
export function restoreRequest(previous: DispatcherRequest, now = Date.now()): void {
  const all = load(now);
  const i = all.findIndex((r) => r.id === previous.id);
  if (i < 0) return;
  all[i] = copy(previous);
  changed(now);
}

/** End the requests that ran out of time. The timer calls this; tests may too. */
export function checkRequestTimeouts(now = Date.now()): void {
  if (recoveringWork) return;
  const due = load(now).filter((r) => {
    const deadline = requestDeadline(r);
    return deadline !== null && deadline <= now;
  });
  for (const r of due) end(r, 'timed_out', now);
  if (due.length) changed(now);
  else schedule();
}

function schedule(): void {
  timer.clear();
  if (!endedHandler || recoveringWork) return;
  const deadlines = (requests ?? []).map(requestDeadline).filter((d): d is number => d !== null);
  if (!deadlines.length) return;
  timer.restart(Math.min(...deadlines) - Date.now());
}

/** For tests. */
export async function _resetDispatcherRequestsForTesting(): Promise<void> {
  await saving;
  timer.clear();
  requests = null;
  loaded = false;
  saving = Promise.resolve();
  listeners.clear();
  endedHandler = null;
  recoveringWork = false;
  Object.assign(turns, { started: 0, ended: 0, open: false, openSeq: 0, error: undefined, last: null });
}

/** Wait for request outcomes and held-input classifications to reach their saved record. */
export function whenRequestsSaved(): Promise<void> { return saving; }

/** For tests: wait for the file to be written. */
export function _whenRequestsSavedForTesting(): Promise<void> {
  return saving;
}

/** Network requests use a stable receiver-local id and never dedupe by text. */
export async function beginRemoteRequest(id: string, text: string, remote: NonNullable<DispatcherRequest['remote']>, now = Date.now()): Promise<DispatcherRequest> {
  const all = load(now);
  const existing = all.find((r) => r.id === id);
  if (existing) return copy(existing);
  const request: DispatcherRequest = { id, text: text.slice(0, TEXT_MAX), remote: structuredClone(remote), at: now, handedOffAt: now, status: 'under_way', turn: 'sending', agents: [] };
  all.push(request);
  changed(now);
  await saving;
  return copy(request);
}

/** Explicit federation reports and main expiry update the receiving request; receipts and turn ends do not. */
export function settleFederatedRequest(id: string, outcome: import('../../../shared/dispatcher-federation-requests').FederationOutcome, now = Date.now()): void {
  const request = find(id);
  if (!request) return;
  request.status = outcome === 'answered' ? 'done' : outcome === 'declined' ? 'cancelled' : outcome === 'waiting_user' ? 'waiting_user' : outcome;
  if (outcome === 'answered' || outcome === 'declined' || outcome === 'failed') { request.endedAt = now; request.turn = 'past'; }
  changed(now);
}
