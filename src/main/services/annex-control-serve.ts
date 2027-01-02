/** The target's side of a control connection: running the other computer's requests once each, and serving it the /ws stream. */
import { WebSocket } from 'ws';
import {
  CONTROL_CLOSE_PROTOCOL, CONTROL_CLOSE_REVOKED, CONTROL_EVENT_FRAME_MAX_BYTES, CONTROL_FRAME_MAX_BYTES, CONTROL_WS_CLIENT_TYPES, type ControlEndCode,
  type ControlHttpRequest, type ControlMessage, isReadOnlyMethod,
} from '../../shared/annex-control-protocol';
import type { SnapshotVersions } from '../../shared/annex-snapshot-protocol';
import { ANNEX_STREAM_SCOPE_FEATURE } from '../../shared/annex-stream-scope';
import { DELETE_REVIEW_MODE } from '../../shared/approval-features';
import { type AnnexPrincipal, isRefusal } from './annex-authorizer';
import { BULK_CHUNK_BYTES } from './annex-control-bulk';
import { binaryPath, MAX_IN_FLIGHT, responseBodyLimit, TARGET_TIMEOUT_MS } from './annex-control-limits';
import {
  frameFits, jsonResponse, type Link, rawSend, rawSendText, refuseLink, resumeServedReading, sendError, type ServedSubscription, target, toWire,
} from './annex-control-link';
import { requestDigest, seen, SEEN_RETAIN_MAX_BYTES, SeenCache, type Stored } from './annex-control-seen';
import type { ControlResult, ControlTarget, DispatchContext, DispatchResult, SubscriptionSink } from './annex-control-types';
import { annexStatusChanged } from './annex-status-signal';
import { appLog } from './log-service';
import { errorText } from '../../shared/error-text';

/**
 * Target: runs not yet settled, by requester (identity and certificate). Kept
 * apart from any connection, so closing or replacing one never frees a slot
 * whose handler is still running.
 */
const activeRuns = new Map<string, number>();

function runKey(principal: { fingerprint: string; pin: string }): string {
  return `${principal.fingerprint}\n${principal.pin}`;
}
let targetTimeoutMs = TARGET_TIMEOUT_MS;

const guardedReplies = new WeakSet<AbortController>();
const recoveryOrGroupWriteReplies = new WeakMap<AbortController, 'recovery' | 'group-write'>();
export async function onRequest(link: Link, message: Extract<ControlMessage, { type: 'request' }>, fromBulk = false): Promise<void> {
  const { id } = message;
  if (!fromBulk && link.features?.has('bulk') && binaryPath(message.path) && message.body !== undefined) { refuseLink(link, CONTROL_CLOSE_PROTOCOL, 'protocol', 'binary body outside bulk'); return; }
  if (!link.features?.has('request')) { sendError(link, id, 'not_supported'); return; }
  const pendingReply = link.replying.get(id);
  if (pendingReply) {
    const original = recoveryOrGroupWriteReplies.get(pendingReply);
    if (original === 'recovery' && target?.isGuardedGroupWriteRequest?.(message) === true
      || original === 'group-write' && target?.isPairingRecoveryRequest?.(message) === true) {
      sendError(link, id, 'duplicate_id'); return;
    }
    const groupWrite = target?.isGuardedGroupWriteRequest?.(message) === true || target?.isGuardedGroupCallRequest?.(message) === true;
    if (groupWrite && guardedReplies.has(pendingReply)
      && seen.peek(SeenCache.key({ fingerprint: link.fingerprint, pin: link.pin }, id), requestDigest(message)).kind === 'conflict') {
      rawSend(link, { v: 1, type: 'response', id, ...toWire(jsonResponse(409, { error: 'request_conflict', message: 'That request id was already used for a different request.' })) }); return;
    }
    sendError(link, id, guardedReplies.has(pendingReply) && (groupWrite || target?.isPairingRecoveryRequest?.(message) || target?.isGuardedPrivateReadRequest?.(message)) ? 'replay_unavailable' : 'duplicate_id'); return;
  }
  if (link.replying.size >= MAX_IN_FLIGHT) { sendError(link, id, 'busy'); return; }
  const server = target;
  if (!server) { sendError(link, id, 'unavailable'); return; }

  // As if it had connected directly: the identity and certificate this connection verified, via reverse.
  const auth = server.authorize({ fingerprint: link.fingerprint, pin: link.pin, via: 'reverse' });
  if (isRefusal(auth)) {
    appLog('core:annex', 'warn', 'Refused a reverse request', { meta: { fingerprint: link.fingerprint, error: auth.error, status: auth.status } });
    rawSend(link, { v: 1, type: 'response', id, ...toWire(jsonResponse(auth.status, { error: auth.error, message: auth.message })) });
    return;
  }
  const principal = auth.principal;
  const request: ControlHttpRequest = {
    method: message.method, path: message.path,
    ...(message.headers && { headers: message.headers }), ...(message.body !== undefined && { body: message.body }), ...(message.encoding && { encoding: message.encoding }),
  };
  const reply = new AbortController();
  const recovery = server.isPairingRecoveryRequest?.(request) === true;
  const guarded = recovery || server.isGuardedGroupWriteRequest?.(request) === true || server.isGuardedPrivateReadRequest?.(request) === true || server.isGuardedGroupCallRequest?.(request) === true;
  if (guarded) guardedReplies.add(reply);
  if (recovery) recoveryOrGroupWriteReplies.set(reply, 'recovery');
  else if (server.isGuardedGroupWriteRequest?.(request) === true) recoveryOrGroupWriteReplies.set(reply, 'group-write');
  link.replying.set(id, reply);
  // The slot is held until the answer has been written out, not just queued.
  const release = () => { if (link.replying.get(id) === reply) link.replying.delete(id); };
  const outcome = (isReadOnlyMethod(request.method) || server.isWatchDisposal?.(request) === true)
    ? await runRead(server, principal, request, link, reply.signal)
    : await runOnce(server, principal, request, id, link, reply.signal, guarded);
  // Cancelled, or the connection went: nothing is sent.
  if (link.closed || reply.signal.aborted || outcome === 'cancelled') { release(); return; }
  // Nothing goes to a requester that lost its access while this ran.
  if (!server.stillAuthorized(principal)) {
    release();
    sendError(link, id, 'authorization_revoked');
    refuseLink(link, CONTROL_CLOSE_REVOKED, 'authorization_revoked', 'revoked while a request ran');
    return;
  }
  // Only the two mobile content surfaces opt into fenced bulk. Other private reads retain inline delivery.
  const privateRead = server.isGuardedPrivateReadRequest?.(request) === true
    && /^\/api\/v1\/mobile\/(?:agents|artifacts)\/[^/?#]+\/content(?:\?|$)/.test(request.path);
  if ((!guarded || privateRead) && outcome.kind === 'response' && link.features?.has('bulk') && (binaryPath(request.path) || outcome.response.body.length > BULK_CHUNK_BYTES)) {
    const { status, headers, body } = outcome.response;
    let retired = false;
    const current = privateRead ? () => {
      if (retired) return false;
      try { if (!outcome.assertRecoveryCurrent) throw new Error('private_authority_unavailable'); outcome.assertRecoveryCurrent(); return true; }
      catch { // telemetry-exempt: private source and native errors never enter diagnostics.
        retired = true; sendError(link, id, 'authorization_revoked'); release(); return false;
      }
    } : undefined;
    if (current && !current()) return;
    if (link.bulk.send('response', id, { status, headers }, body, release, current)) return;
    if (retired) return;
    sendError(link, id, 'busy'); release(); return;
  }
  let frame: ControlMessage = outcome.kind === 'response' ? { v: 1, type: 'response', id, ...toWire(outcome.response) }
    : { v: 1, type: 'error', id, code: outcome.kind === 'error' ? outcome.code : 'replay_unavailable' };
  if (frameFits(frame) === null) frame = { v: 1, type: 'error', id, code: 'response_too_large' };
  rawSend(link, frame, release, guarded && outcome.kind === 'response' && outcome.assertRecoveryCurrent ? () => {
    try { if (!outcome.assertRecoveryCurrent) throw new Error('recovery_authority_unavailable'); outcome.assertRecoveryCurrent(); return true; }
    catch { // telemetry-exempt: retired recovery scope; never log secret-bearing answers or errors.
      sendError(link, id, 'authorization_revoked'); return false;
    }
  } : undefined);
}

/** How one run of a handler ended. Only `complete` carries an answer. */
type RunOutcome = { kind: 'complete'; response: ControlResult; assertRecoveryCurrent?: () => void } | { kind: 'incomplete'; timedOut: boolean } | { kind: 'failed' };

interface Run {
  /** Settles with the handler's response. Its slot frees later, once the route's own work has settled too. */
  done: Promise<RunOutcome>;
  deadline: AbortSignal;
  /** The requester stopped waiting: the handler sees its request close. */
  cancel(): void;
  /** Ends it now: cancelled, and the response cut off. */
  stop(): void;
}

function canStart(principal: AnnexPrincipal): boolean {
  return (activeRuns.get(runKey(principal)) ?? 0) < MAX_IN_FLIGHT;
}

/** Starts the handler for an authorized request, holding one of the requester's slots until it settles. Null when they're all taken. */
function startRun(server: ControlTarget, principal: AnnexPrincipal, request: ControlHttpRequest, link: Link): Run | null {
  const peer = principal.fingerprint;
  const budget = runKey(principal);
  if (!canStart(principal)) return null;
  activeRuns.set(budget, (activeRuns.get(budget) ?? 0) + 1);
  const cancel = new AbortController();
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort('timeout'), targetTimeoutMs);
  timer.unref?.();
  const ctx: DispatchContext = { remoteAddress: link.remoteAddress, signal: cancel.signal, deadline: deadline.signal, linkOpen: () => !link.closed && link.ws.readyState === WebSocket.OPEN, responseLimit: link.features?.has('bulk') ? responseBodyLimit(request.path, request.method) : CONTROL_FRAME_MAX_BYTES };
  let dispatched: Promise<DispatchResult>;
  try { dispatched = server.dispatch(principal, request, ctx); } catch (err) { // telemetry-exempt: passed on as a rejection, logged below
    dispatched = Promise.reject(err);
  }
  const done = dispatched
    .then((result): RunOutcome => {
      const { status, headers, body } = result;
      return result.complete ? { kind: 'complete', response: { status, headers, body }, ...(result.assertRecoveryCurrent && { assertRecoveryCurrent: result.assertRecoveryCurrent }) } : { kind: 'incomplete', timedOut: deadline.signal.reason === 'timeout' };
    })
    .catch((err): RunOutcome => {
      // telemetry-exempt: guarded group write errors can carry private native content; return only the disposition.
      if (server.isGuardedPrivateReadRequest?.(request)) appLog('core:annex', 'error', 'A reverse private read failed', { meta: { fingerprint: peer, method: request.method, code: 'private_read_failed' } });
      else if (server.isGuardedGroupCallRequest?.(request)) appLog('core:annex', 'error', 'A reverse group call failed', { meta: { fingerprint: peer, method: request.method, code: 'group_call_failed' } });
      else if (!server.isGuardedGroupWriteRequest?.(request)) appLog('core:annex', 'error', 'A reverse request failed', { meta: { fingerprint: peer, method: request.method, error: errorText(err) } });
      return { kind: 'failed' };
    })
    .finally(() => clearTimeout(timer));
  // The slot frees only when both the response and the route's own work have settled.
  const settled = dispatched.then((result): Promise<void> | undefined => result.operations, (): undefined => undefined).then((): void => undefined, (): void => undefined);
  void settled.finally(() => {
    const left = (activeRuns.get(budget) ?? 1) - 1;
    if (left > 0) activeRuns.set(budget, left);
    else activeRuns.delete(budget);
  });
  return {
    done, deadline: deadline.signal,
    cancel: () => cancel.abort('cancelled'),
    stop: () => { cancel.abort('cancelled'); deadline.abort('cancelled'); },
  };
}

/** What the requester that ran it gets. A handler that threw answers 500, as an uncaught failure would; one cut off answers `timeout`. */
function answerForRun(outcome: RunOutcome, requireAssertion: boolean): Stored {
  if (outcome.kind === 'complete') return requireAssertion && !outcome.assertRecoveryCurrent ? { kind: 'error', code: 'authorization_revoked' }
    : { kind: 'response', response: outcome.response, ...(outcome.assertRecoveryCurrent && { assertRecoveryCurrent: outcome.assertRecoveryCurrent }) };
  if (outcome.kind === 'failed') return { kind: 'response', response: jsonResponse(500, { error: 'internal_error' }) };
  return { kind: 'error', code: outcome.timedOut ? 'timeout' : 'cancelled' };
}

/** What a retry gets: a completed answer within the retention cap, otherwise no replay. */
function retainedForRun(outcome: RunOutcome): Stored {
  return outcome.kind === 'complete' && !outcome.assertRecoveryCurrent && outcome.response.body.length <= SEEN_RETAIN_MAX_BYTES
    ? { kind: 'response', response: outcome.response } : { kind: 'not_retained' };
}

function onAbort(signal: AbortSignal, fn: () => void): void {
  if (signal.aborted) fn();
  else signal.addEventListener('abort', fn, { once: true });
}

/** Waits for `work`, until the requester stops waiting (`cancelled`), or until the run's time is up (`timeout`). */
function untilDone(work: Promise<Stored>, reply: AbortSignal, deadline: AbortSignal | null): Promise<Stored | 'cancelled'> {
  return new Promise((resolve) => {
    void work.then(resolve);
    onAbort(reply, () => resolve('cancelled'));
    if (deadline) onAbort(deadline, () => resolve({ kind: 'error', code: 'timeout' }));
  });
}

/** A read has nothing to finish for anyone else: cancelling it ends it. */
function runRead(server: ControlTarget, principal: AnnexPrincipal, request: ControlHttpRequest, link: Link, reply: AbortSignal): Promise<Stored | 'cancelled'> {
  const requireAssertion = server.isGuardedPrivateReadRequest?.(request) === true;
  const run = startRun(server, principal, request, link);
  if (!run) return Promise.resolve({ kind: 'error', code: 'busy' });
  onAbort(reply, () => run.stop());
  return untilDone(run.done.then(outcome => answerForRun(outcome, requireAssertion)), reply, run.deadline);
}

/**
 * A non-read request runs at most once per id: a retry (on this connection
 * after a lost answer, or on a new one) gets the original outcome, waiting for
 * it if it's still running. If the requester stops waiting the handler still
 * runs to its end (or its deadline), so a retry learns what happened; only a
 * response the handler completed is ever replayed.
 */
function runOnce(server: ControlTarget, principal: AnnexPrincipal, request: ControlHttpRequest, id: string, link: Link, reply: AbortSignal, guarded = false): Promise<Stored | 'cancelled'> {
  const key = SeenCache.key(principal, id);
  const digest = requestDigest(request);
  const known = seen.peek(key, digest);
  if (known.kind === 'conflict') {
    return Promise.resolve({ kind: 'response', response: jsonResponse(409, { error: 'request_conflict', message: 'That request id was already used for a different request.' }) });
  }
  if (known.kind === 'same') return untilDone(known.settled, reply, null);
  // A new one needs a free slot and room to be remembered; running entries are never dropped.
  // Checked and taken in one synchronous step, so two requests can't both take the last slot.
  if (!canStart(principal)) return Promise.resolve({ kind: 'error', code: 'busy' });
  const slot = seen.begin(key, principal.fingerprint, digest);
  if (slot.kind !== 'new') return Promise.resolve({ kind: 'error', code: 'busy' });
  const run = startRun(server, principal, request, link)!;
  onAbort(reply, () => run.cancel());
  // Guarded writes answer their original requester once, but neither the body nor its
  // publication witness may enter a completed slot. Its spent id/digest keep the usual TTL.
  void run.done.then((outcome) => slot.finish(guarded ? { kind: 'not_retained' } : retainedForRun(outcome)));
  return untilDone(run.done.then(outcome => answerForRun(outcome, guarded)), reply, run.deadline);
}

/**
 * Serves the requester this machine's /ws stream: the server registers a
 * virtual /ws client for it, authorized as it would be had it connected
 * directly, and every frame is checked again as it goes.
 */
export function onSubscribe(link: Link, id: string, snapshotVersions?: SnapshotVersions): void {
  if (snapshotVersions && !link.features?.has('snapshot-versions')) { sendError(link, id, 'not_supported'); return; }
  if (!link.features?.has('subscribe')) { sendError(link, id, 'not_supported'); return; }
  if (link.subscription) { sendError(link, id, 'busy'); return; }
  const server = target;
  if (!server?.subscribe) { sendError(link, id, 'unavailable'); return; }
  // As if it had connected directly: the identity and certificate this connection verified, via reverse.
  const auth = server.authorize({ fingerprint: link.fingerprint, pin: link.pin, via: 'reverse' });
  if (isRefusal(auth)) {
    appLog('core:annex', 'warn', 'Refused a reverse subscription', { meta: { fingerprint: link.fingerprint, error: auth.error, status: auth.status } });
    sendError(link, id, 'authorization_revoked');
    return;
  }
  const principal = auth.principal;
  const served = { id, handle: null, ended: false, principal } as ServedSubscription;
  link.subscription = served;
  const end = (code: ControlEndCode) => {
    if (served.ended) return;
    served.ended = true;
    resumeServedReading(link, served);
    if (link.subscription === served) link.subscription = null;
    annexStatusChanged();
    rawSend(link, { v: 1, type: 'ended', id, code });
  };
  const sink: SubscriptionSink = {
    send: (frame) => {
      if (served.ended || link.closed) return false;
      // Every frame is authorized as it goes: nothing reaches a subscriber that has lost its access.
      if (!server.stillAuthorized(principal)) {
        end('authorization_revoked');
        refuseLink(link, CONTROL_CLOSE_REVOKED, 'authorization_revoked', 'revoked during a subscription');
        return false;
      }
      // The /ws frame goes in as it was serialized: no parse, no second encoding.
      const text = `{"v":1,"type":"event","id":${JSON.stringify(id)},"frame":${frame}}`;
      if (text.length * 3 > CONTROL_EVENT_FRAME_MAX_BYTES && Buffer.byteLength(text) > CONTROL_EVENT_FRAME_MAX_BYTES) {
        end('frame_too_large');
        return false;
      }
      return rawSendText(link, text);
    },
    end,
    pauseReading: () => {
      if (served.ended || link.closed || served.readingPaused) return;
      served.readingPaused = true;
      link.ws.pause();
    },
    resumeReading: () => resumeServedReading(link, served),
  };
  served.sink = sink;
  const subscriptionFeatures = ([DELETE_REVIEW_MODE, ANNEX_STREAM_SCOPE_FEATURE] as const).filter(feature => link.features.has(feature));
  const handle = subscriptionFeatures.length
    ? server.subscribe(principal, sink, snapshotVersions, subscriptionFeatures)
    : server.subscribe(principal, sink, snapshotVersions);
  if (!handle) {
    served.ended = true;
    link.subscription = null;
    sendError(link, id, 'unavailable');
    return;
  }
  served.handle = handle;
  annexStatusChanged();
  // Over before it was handed back (its first frame was refused): close the server's side now.
  if (served.ended) handle.close();
}

/**
 * A /ws control frame from the subscriber (P5). Only with `ws-control` agreed,
 * only for the connection's live subscription, only the /ws control set, and
 * only while the subscriber is still authorized; then the server's /ws handler
 * runs it for the subscription's virtual client and checks it again.
 */
export function onClientFrame(link: Link, message: Extract<ControlMessage, { type: 'client' }>, fromBulk = false): void {
  if (!fromBulk && link.features?.has('bulk') && message.frame.type === 'clipboard:image') { refuseLink(link, CONTROL_CLOSE_PROTOCOL, 'protocol', 'clipboard outside bulk'); return; }
  if (!link.features?.has('ws-control')) { refuseLink(link, CONTROL_CLOSE_PROTOCOL, 'protocol', 'client frame without ws-control'); return; }
  const served = link.subscription;
  // For a subscription that has already ended here: it raced the end, and is dropped.
  if (!served || served.ended || served.id !== message.id || !served.handle) return;
  const server = target;
  if (!server || !server.stillAuthorized(served.principal)) {
    // Tell the subscriber, then end the server's side (its virtual client and every shell it owns):
    // end() lets go of the subscription, so its handle is taken first.
    const handle = served.handle;
    served.sink.end('authorization_revoked');
    handle.close();
    refuseLink(link, CONTROL_CLOSE_REVOKED, 'authorization_revoked', 'revoked before a client frame');
    return;
  }
  const type = message.frame.type as string;
  if (!(CONTROL_WS_CLIENT_TYPES as readonly string[]).includes(type)) {
    // Answered as /ws answers a refusal, on the subscription: it stays open.
    served.sink.send(JSON.stringify({ type: 'error', payload: { message: 'not_allowed_over_reverse', frameType: type.slice(0, 64) } }));
    return;
  }
  served.handle.receive?.(JSON.stringify(message.frame));
}

/** Test helper: how long a target lets one request run (null restores the default). */
export function _setTargetTimeoutForTesting(ms: number | null): void {
  targetTimeoutMs = ms ?? TARGET_TIMEOUT_MS;
}

/** Test helper: runs not yet settled for a requester. */
export function _activeRunsForTesting(fingerprint: string, pin: string): number {
  return activeRuns.get(runKey({ fingerprint, pin })) ?? 0;
}

/** Test helper: nothing runs, and a run gets its usual time. */
export function resetServingForTests(): void {
  activeRuns.clear();
  targetTimeoutMs = TARGET_TIMEOUT_MS;
}
