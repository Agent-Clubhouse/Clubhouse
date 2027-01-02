/**
 * What an open connection is sent while it lasts: replies, live events and agent patches, held back until
 * its first snapshot has gone, and noted against its place in the replay buffer.
 */
import { WebSocket } from 'ws';
import { ANNEX_STREAM_SCOPE_FRAME } from '../../shared/annex-stream-scope';
import type { ChatEvent } from '../../shared/chat';
import { type ChangedGroupIds, GROUP_CHANGE_EVENTS_FEATURE, ROSTER_CHANGED_EVENT } from '../../shared/group-change-events';
import { ANNEX_FRAME_MAX_BYTES } from '../../shared/icon-limits';
import { IMPORT_CHANGE_EVENTS_FEATURE, PROJECT_IMPORTS_CHANGED_EVENT } from '../../shared/import-change-events';
import type { AgentHookEvent } from '../../shared/types';
import { recordBroadcast, recordFrameOverLimit, recordToolInputSize } from '../telemetry/annex-telemetry';
import { currentRequestTraceparent } from '../telemetry/facade';
import { validatedTraceparent } from '../telemetry/trace-context';
import { boundChatEvent, boundToolInput, OUTER_TOOL_INPUT_MAX_BYTES, PERMISSION_INPUT_MAX_BYTES, toolInputSizeBucket } from './annex-chat-bounds';
import * as annexControl from './annex-control';
import { CONTROL_SEND_BUFFER_MAX_BYTES } from './annex-control-limits';
import * as eventReplay from './annex-event-replay';
import { enforceFrameLimit, noteFrameSize, reportFrameOverLimit, type SnapshotForm } from './annex-frame-limits';
import * as annexPeers from './annex-peers';
import { isPhoneMember, networkForPhone } from './annex-phone-network';
import { AGENT_UPDATED_EVENT, agentPatch, isEntityPatch, NETWORK_UPDATED_EVENT, networkPatch } from './annex-progressive-snapshot';
import * as annexSettings from './annex-settings';
import {
  controlStillAllowed, findPairedPeer, humanPairings, isPhoneSocket, mobileSessionPeers, privateStreamScopes, reverseSockets, serverGeneration,
  socketStillPaired, streamScopeOwner, streamScopeRequested, tlsServer, wsAuthTypes, wsPeerFingerprints, wsPeerPins, wss,
} from './annex-sockets';
import { logFailure } from './log-failure';
import { appLog } from './log-service';

export function issuePrivateStreamScope(ws: WebSocket): void {
  // Presence changes can run synchronously during connection setup. Both a
  // first snapshot and a delta resume hold frames until the peer has a baseline.
  if (heldFrames.has(ws) || !wsDeliveredSeq.has(ws)) return;
  if (wsAuthTypes.get(ws) !== 'mtls' || !streamScopeRequested.has(ws) || privateStreamScopes.tokenFor(ws)) return;
  const fingerprint = wsPeerFingerprints.get(ws); if (!fingerprint) return;
  const server = tlsServer, generation = serverGeneration, pairing = humanPairings.capture(fingerprint);
  const current = () => { if (!server || tlsServer !== server || serverGeneration !== generation || !pairing.current() || ws.readyState !== WebSocket.OPEN || !controlStillAllowed(ws)) throw new Error('annex_stream_scope_retired'); };
  try {
    const token = privateStreamScopes.issue(ws, streamScopeOwner(fingerprint, wsPeerPins.get(ws), reverseSockets.has(ws) ? 'reverse' : 'direct'), current);
    // Direct to this socket only: no replay, renderer broadcast or payload diagnostic.
    current(); ws.send(JSON.stringify({ type: ANNEX_STREAM_SCOPE_FRAME, payload: { version: 1, token } }));
  } catch { /* telemetry-exempt: a failed or retired stream-scope issue revalidates the scopes; the socket just gets no scope frame. */ privateStreamScopes.revalidate(); }
}

export interface BackgroundLease {
  key: string;
  fingerprint: string;
  incarnation: string;
  ws: WebSocket;
  timer: ReturnType<typeof setTimeout>;
  expiresAt: number;
  parkedAtSeq: number;
  needsSnapshot: boolean;
  snapshot?: SnapshotCursor;
}

export interface SnapshotCursor { seq: number; revision: number }

export const wsSnapshotCursor = new WeakMap<WebSocket, SnapshotCursor>();
/** The last contiguous cursor handed to this socket, including its snapshot baseline. */
export const wsDeliveredSeq = new WeakMap<WebSocket, number>();
export const parkedSockets = new WeakMap<WebSocket, BackgroundLease>();
/** Per-socket send-buffer cap for live `pty:data` broadcast frames (#4481). */
export const PTY_SEND_BUFFER_MAX_BYTES = CONTROL_SEND_BUFFER_MAX_BYTES;
/** Sockets paused from live `pty:data` broadcasts after crossing `PTY_SEND_BUFFER_MAX_BYTES` until drained and re-synced with a snapshot. */
export const ptyBackpressuredSockets = new WeakSet<WebSocket>();

export const agentKey = (projectId: string, agentId: string): string => JSON.stringify([projectId, agentId]);
/** Every agent in a frame handed to a phone since the server started. Only these may be named as removed. */
export const phoneVisibleAgents = new Set<string>();
/** Agents some patch lists, and the newest one's seq, whether or not a phone has been sent it: it may be held, or wait in the replay buffer. */
export const patchedAgents = new Map<string, number>();
/** Of those, the ones removed before any phone was sent one. Their patches up to that seq say nothing. */
export const withdrawnAgents = new Map<string, number>();

export const wsIconRefs = new WeakSet<WebSocket>();
export const snapshotFormOf = (ws: WebSocket): SnapshotForm => (wsIconRefs.has(ws) ? 'refs' : 'inline');

/** Most frames held for one socket: as many as the replay buffer keeps. */
export const HELD_FRAMES_MAX = 10_000;
const HELD_BYTES_MAX = 32 * 1024 * 1024;

export type LiveAudience = ReadonlyMap<WebSocket, () => boolean>;

interface RenderedPatch {
  frame: string;
  /** The agent it lists, or says was removed. */
  agent?: { key: string; deleted: boolean };
}

export interface HeldFrames {
  /** `render` makes the frame as it's sent, for what depends on who may have it by then. */
  frames: { data: string; current?: () => boolean; seq?: number; render?: () => RenderedPatch }[];
  bytes: number;
  /** A try at the snapshot failed and another is due: replies go out so commands work, events stay back. */
  retrying: boolean;
  /** The snapshot's `lastSeq`: every event after it is held. */
  cursor: number;
  /** A resume gap needs a snapshot built after the mutation that made it a gap. */
  requireFreshSnapshot?: boolean;
}

/**
 * Frames for a socket still waiting on its first snapshot. It's in `wss.clients`
 * from the start and the build awaits disk, so without this it gets live events
 * before it has a cursor to read them against. The strings are shared with every
 * other socket, so holding them costs little.
 */
export const heldFrames = new WeakMap<WebSocket, HeldFrames>();
/** Every socket with frames held: what the next build serves. */
export const firstSnapshotWaiters = new Set<WebSocket>();

export function holdFirstFrames(ws: WebSocket): void {
  heldFrames.set(ws, { frames: [], bytes: 0, retrying: false, cursor: eventReplay.getLastSeq() });
}

/**
 * Hold a frame for later. Past the limits, what's held is dropped, and the cursor
 * stays where it was. The phone then sees a jump in seq after its snapshot, and
 * replay fills that in, or says it can't. Moving the cursor would lose those events
 * for good: a phone doesn't replay what's behind its cursor. Closing would not help
 * either. iOS can't see a close code, and a phone reconnects within a second into
 * another build.
 */
export function holdFrame(held: HeldFrames, data: string, current?: () => boolean, seq?: number, render?: () => RenderedPatch): void {
  held.frames.push({ data, current, seq, render });
  held.bytes += Buffer.byteLength(data);
  if (held.frames.length <= HELD_FRAMES_MAX && held.bytes <= HELD_BYTES_MAX) return;
  appLog('core:annex', 'warn', 'Dropping held frames for a socket with no snapshot yet', {
    meta: { frames: held.frames.length, bytes: held.bytes },
  });
  held.frames = [];
  held.bytes = 0;
}

/** Send what was held, in order and in one tick, so nothing live can land between them. */
export function releaseFrames(ws: WebSocket): void {
  const held = heldFrames.get(ws);
  heldFrames.delete(ws);
  firstSnapshotWaiters.delete(ws);
  if (!held || ws.readyState !== WebSocket.OPEN) return;
  for (const frame of held.frames) {
    if (frame.render) {
      if (!socketStillPaired(ws)) { ws.terminate(); return; }
      sendRendered(ws, frame.render, frame.seq);
    } else if (!frame.current) sendWithCursor(ws, frame.data, frame.seq);
    else {
      // Check and hand off in one main-loop turn. Bytes handed to the network cannot be recalled.
      try { if (frame.current()) sendWithCursor(ws, frame.data, frame.seq); } catch { /* telemetry-exempt: a transport error may include the private frame. */ }
    }
  }
}

/** One that can't be made leaves a hole in the seqs, which a phone fills by replay. False then. */
function sendRendered(ws: WebSocket, render: () => RenderedPatch, seq?: number): boolean {
  try {
    const { frame, agent } = render();
    sendWithCursor(ws, frame, seq);
    if (agent?.deleted) phoneVisibleAgents.delete(agent.key);
    else if (agent) phoneVisibleAgents.add(agent.key);
    return true;
  } catch (err) { // telemetry-exempt: logged, and a live one is counted as a failed send
    logFailure('core:annex', 'Could not send a patch to a client', err);
    return false;
  }
}

export function sendWithCursor(ws: WebSocket, data: string, seq?: number, snapshotRevision?: number, done?: (err?: Error) => void): void {
  if (done) ws.send(data, done);
  else ws.send(data);
  if (snapshotRevision !== undefined && (ws.bufferedAmount ?? 0) <= PTY_SEND_BUFFER_MAX_BYTES) {
    ptyBackpressuredSockets.delete(ws);
  }
  if (seq === undefined) return;
  const previous = wsDeliveredSeq.get(ws);
  if (snapshotRevision !== undefined) {
    wsSnapshotCursor.set(ws, { seq, revision: snapshotRevision });
    wsDeliveredSeq.set(ws, seq);
  } else if (previous !== undefined && seq === previous + 1) wsDeliveredSeq.set(ws, seq);
}

/** Phones that connected with `?progressive=1`: cold snapshots in two tiers, and patches for changes to one entity. */
export const wsProgressive = new WeakSet<WebSocket>();
/** One has connected since the server started. Until then no patch takes a seq, and every change is a snapshot's. */
export let progressiveSeen = false;
export function setProgressiveSeen(seen: boolean): void { progressiveSeen = seen; }

/** Private live events recheck the original pairing even when held for a snapshot. */
export function pairedAudience(): LiveAudience {
  const audience = new Map<WebSocket, () => boolean>();
  const server = wss, generation = serverGeneration;
  for (const ws of server?.clients ?? []) {
    const fingerprint = wsPeerFingerprints.get(ws);
    if (!fingerprint || wsAuthTypes.get(ws) !== 'mtls') continue;
    const pairing = humanPairings.capture(fingerprint);
    audience.set(ws, () => server === wss && generation === serverGeneration && wsPeerFingerprints.get(ws) === fingerprint
      && wsAuthTypes.get(ws) === 'mtls' && pairing.current() && socketStillPaired(ws));
  }
  return audience;
}

export function broadcastWs(message: object, audience?: LiveAudience): void {
  // Live-only frames have no replay target: skip encoding and frame checks while no socket is connected (#4481).
  if (!wss?.clients.size) return;
  const type = (message as { type?: string }).type ?? 'other';
  broadcastFrame(type, JSON.stringify(message), undefined, undefined, audience);
}

/** A desktop whose control connection agreed to these change events (#5470). Never a phone or an older desktop: they'd get a frame they don't know. */
function follows(client: WebSocket, feature: typeof GROUP_CHANGE_EVENTS_FEATURE | typeof IMPORT_CHANGE_EVENTS_FEATURE): boolean {
  const fingerprint = wsPeerFingerprints.get(client);
  return !!fingerprint && annexControl.peerAgreedFeature(fingerprint, feature);
}
const followsGroupChanges = (client: WebSocket): boolean => follows(client, GROUP_CHANGE_EVENTS_FEATURE);
const followsImportChanges = (client: WebSocket): boolean => follows(client, IMPORT_CHANGE_EVENTS_FEATURE);

export function sendImportsChanged(): void {
  if (![...(wss?.clients ?? [])].some(followsImportChanges)) return;
  broadcastFrame(PROJECT_IMPORTS_CHANGED_EVENT, JSON.stringify({ type: PROJECT_IMPORTS_CHANGED_EVENT, payload: {} }), undefined, followsImportChanges);
}

export function sendGroupChange(type: string, projectIds: ChangedGroupIds): void {
  if (![...(wss?.clients ?? [])].some(followsGroupChanges)) return;
  broadcastFrame(type, JSON.stringify({ type, payload: { projectIds } }), undefined, followsGroupChanges);
}

/** Rosters are compared with what was last sent, so other computers fetch pages only when one shows something new. */
export async function sendRosterChange(ids: ChangedGroupIds): Promise<void> {
  if (![...(wss?.clients ?? [])].some(followsGroupChanges)) return;
  try {
    const { groupProjectRoster } = await import('./group-project-roster');
    const changed = await groupProjectRoster.changedForReaders(ids);
    if (changed.length > 0) sendGroupChange(ROSTER_CHANGED_EVENT, changed);
  } catch (err) {
    // telemetry-exempt: readers are told to look rather than left with an old roster; logged
    logFailure('core:annex', 'Could not compare group project rosters', err);
    sendGroupChange(ROSTER_CHANGED_EVENT, ids);
  }
}

export function broadcastFrame(type: string, frame: string, form?: SnapshotForm, only?: (client: WebSocket) => boolean, audience?: LiveAudience, seq?: number, snapshotRevision?: number, sent?: (client: WebSocket) => void): number {
  if (!wss?.clients.size) return 0;
  const data = enforceFrameLimit(frame, type);
  noteFrameSize(data, type);
  const dataBytes = Buffer.byteLength(data);
  let sendFailures = 0;
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN && (!form || snapshotFormOf(client) === form) && (!only || only(client))) {
      try {
        // Keep sequenced traffic in replay while parked. Sending later seqs
        // would make a reconnect cursor skip the chat or PTY traffic it missed.
        if (parkedSockets.has(client) && suppressedWhileParked(data, type)) continue;
        const held = heldFrames.get(client);
        // A socket waiting on its first snapshot gets it from the same build, with its own cursor.
        if (held && type === 'snapshot') continue;
        const current = audience?.get(client);
        // Synchronous with revocation and retirement, including when a previous send retired another viewer.
        if (audience && !current?.()) continue;
        if (held) holdFrame(held, data, current, seq);
        else {
          if (type === 'pty:data') {
            if (ptyBackpressuredSockets.has(client)) continue;
            const queued = client.bufferedAmount ?? 0;
            if (queued + dataBytes > PTY_SEND_BUFFER_MAX_BYTES) {
              ptyBackpressuredSockets.add(client);
              appLog('core:annex', 'warn', 'Paused pty:data frames for slow socket under send backpressure', {
                meta: { bufferedAmount: queued, limitBytes: PTY_SEND_BUFFER_MAX_BYTES },
              });
              continue;
            }
          }
          sendWithCursor(client, data, seq, snapshotRevision);
          sent?.(client);
        }
      } catch (err) {
        // telemetry-exempt: send failures are counted in sendFailures and logged; an audience-scoped viewer is retired by its own scope.
        sendFailures++;
        if (audience) continue;
        logFailure('core:annex', 'broadcastWs: failed to send to client', err);
      }
    }
  }
  recordBroadcast(type, dataBytes, sendFailures);
  return sendFailures;
}

/** Observation is a desktop read surface. Client query/telemetry hints are never authority. */
export function canObserveAgentState(ws: WebSocket): boolean {
  const fingerprint = wsPeerFingerprints.get(ws);
  const peer = fingerprint ? findPairedPeer(fingerprint) : undefined;
  return ws.readyState === WebSocket.OPEN && wsAuthTypes.get(ws) === 'mtls' && !!fingerprint
    && !!peer && peer.kind === 'desktop' && !peer.networkPending && !mobileSessionPeers.has(fingerprint)
    && annexPeers.controlsThisMachine(peer) && controlStillAllowed(ws);
}

export function hasObservationAudience(supplied?: LiveAudience): boolean {
  for (const ws of wss?.clients ?? []) {
    if (canObserveAgentState(ws) && (!supplied || supplied.get(ws)?.() === true)) return true;
  }
  return false;
}

/** Takes the place of an event a phone doesn't get, with its seq and nothing else, so its cursor has no hole. */
export const SEQ_SKIPPED_EVENT = 'seq:skipped';

/** Broadcast a message and push it to the replay buffer. */
export function broadcastAndBuffer(type: string, payload: unknown, context?: string, audience?: LiveAudience): void {
  if (type === 'agent:observation' && (!audience || !hasObservationAudience(audience))) return;
  if (audience && ![...audience.values()].some(current => current())) {
    if (wss) pushWithheldEvent('controllers');
    return;
  }
  const tc = validatedTraceparent(type === 'chat:event' ? context : context ?? currentRequestTraceparent());
  // Serialized once, here, because a frame's size decides what's kept for replay as well as what's sent.
  const { payload: bounded, json: boundedJson } = boundEventPayload(type, payload);
  const omitted = omittedFrame(type, bounded, boundedJson);
  const frameType = omitted ? 'frame:omitted' : type;
  const kept = omitted ?? bounded;
  const json = omitted ? JSON.stringify(omitted) : boundedJson;
  const observation = type === 'agent:observation';
  const payloadBytes = Buffer.byteLength(json);
  // Shared replay carries only a gap. Catch-up reads the transcript under current read authority.
  const seq = audience ? pushWithheldEvent(observation ? 'observers' : 'controllers') : eventReplay.pushEvent(frameType, kept, tc, payloadBytes);
  // Still buffered for reconnect replay above, but skip frame assembly and broadcast telemetry when nobody is connected (#4481).
  if (!wss?.clients.size) return;
  if (isEntityPatch(type)) { sendEntityPatch(type, bounded, seq, payloadBytes, tc); return; }
  broadcastFrame(frameType, `{"type":${JSON.stringify(frameType)},"payload":${json},"seq":${seq}${tc ? `,"tc":${JSON.stringify(tc)}` : ''}}`, undefined, undefined, audience, seq);
  // A phone never observes agents' state, and would otherwise see a jump at the next event it does get.
  if (observation) {
    broadcastFrame(SEQ_SKIPPED_EVENT, `{"type":"${SEQ_SKIPPED_EVENT}","seq":${seq}}`, undefined,
      (client) => isPhoneSocket(client) && !audience?.get(client)?.(), undefined, seq);
  }
}

/**
 * A buffered patch as this socket may have it, or null when it's not for it: only a
 * phone that asked for patches and is still paired. The network differs by device, so
 * it's made here, for the one asking, and only members get it.
 */
function entityPatchFor(ws: WebSocket, type: string, payload: unknown, seq: number): unknown {
  if (!wsProgressive.has(ws) || !socketStillPaired(ws)) return null;
  const agent = patchedAgent(type, payload);
  // It was removed since, and no phone will be told so.
  if (agent && !agent.deleted && seq <= (withdrawnAgents.get(agent.key) ?? -1)) return null;
  if (type !== NETWORK_UPDATED_EVENT) return payload;
  const fingerprint = wsPeerFingerprints.get(ws);
  return annexSettings.networkEnabled() && isPhoneMember(fingerprint) ? networkPatch(networkForPhone(fingerprint)) : null;
}

function patchedAgent(type: string, payload: unknown): RenderedPatch['agent'] {
  if (type !== AGENT_UPDATED_EVENT) return undefined;
  const { projectId, agentId, deleted } = payload as ReturnType<typeof agentPatch>;
  return { key: agentKey(projectId, agentId), deleted };
}

/** The patch, or its seq alone when it isn't for this socket, so its cursor has no hole. Made only as it's sent. */
function renderEntityPatch(ws: WebSocket, type: string, payload: unknown, seq: number, more: { tc?: string; replayed?: true }): RenderedPatch {
  const own = entityPatchFor(ws, type, payload, seq);
  const frame = enforceFrameLimit(JSON.stringify(own === null ? { type: SEQ_SKIPPED_EVENT, seq, ...(more.replayed && { replayed: true }) } : { type, payload: own, seq, ...more }), type);
  noteFrameSize(frame, type);
  return { frame, agent: own === null ? undefined : patchedAgent(type, payload) };
}

/**
 * Hands a patch to one socket, or holds what it was made from until the socket can have
 * it. What a held one says, and whether this device may have it, is decided on release.
 */
export function handOffEntityPatch(ws: WebSocket, type: string, payload: unknown, seq: number, more: { tc?: string; replayed?: true }, hold: boolean): boolean {
  if (ws.readyState !== WebSocket.OPEN || parkedSockets.has(ws)) return false;
  const render = () => renderEntityPatch(ws, type, payload, seq, more);
  const held = heldFrames.get(ws);
  if (held && hold) { holdFrame(held, JSON.stringify({ type, payload, seq }), undefined, seq, render); return true; }
  if (!socketStillPaired(ws)) { ws.terminate(); return false; }
  return sendRendered(ws, render, seq);
}

/** A patch to each phone it's for. Other phones get its seq alone. */
function sendEntityPatch(type: string, payload: unknown, seq: number, payloadBytes: number, tc?: string): void {
  if (!wss?.clients.size) return;
  let sendFailures = 0;
  for (const ws of wss.clients) {
    if (!isPhoneSocket(ws) || ws.readyState !== WebSocket.OPEN || parkedSockets.has(ws)) continue;
    if (!handOffEntityPatch(ws, type, payload, seq, { ...(tc && { tc }) }, true)) sendFailures++;
  }
  recordBroadcast(type, payloadBytes, sendFailures);
}

/** Takes a seq for an event the shared buffer must not hold, keeping only whom it was for. */
function pushWithheldEvent(audience: eventReplay.ReplayAudience): number {
  return eventReplay.pushEvent('chat:event', null, undefined, undefined, audience);
}

/**
 * What can be left out of the stream as the last resort: an event carrying no state.
 * An allowlist, so a new type isn't one until someone decides that. Anything with an
 * approval, a question, a queue or a status has its own path, or goes as it is and
 * is reported. A phone advances its cursor past this and doesn't fetch, so the text
 * shows on the next read of `/chat`, and stays on the desktop.
 */
const OMITTABLE_CHAT_EVENT_TYPES: ReadonlySet<string> = new Set(['agent_message', 'agent_message_chunk', 'agent_thought', 'agent_thought_chunk']);

/** Room in a frame for its type, seq and trace context around the payload. */
export const FRAME_ENVELOPE_BYTES = 1024;

/** The frame:omitted payload for an event over the limit, in place of it, or null if it stays as it is. */
function omittedFrame(type: string, payload: unknown, json: string): Record<string, unknown> | null {
  if (type !== 'chat:event' || (json.length * 3 + FRAME_ENVELOPE_BYTES) < ANNEX_FRAME_MAX_BYTES) return null;
  const bytes = Buffer.byteLength(json);
  if (bytes + FRAME_ENVELOPE_BYTES <= ANNEX_FRAME_MAX_BYTES) return null;
  const { agentId, event } = payload as { agentId: string; event: ChatEvent };
  if (!OMITTABLE_CHAT_EVENT_TYPES.has(event.type)) return null;
  const omitted = { version: 1, originalType: type, eventType: event.type, agentId, sessionId: event.sessionId, eventSeq: event.seq, bytes };
  reportFrameOverLimit(type, 'fallback', bytes, Buffer.byteLength(JSON.stringify(omitted)));
  return omitted;
}

/** An event's payload as Annex keeps and sends it, and that as JSON. Most pass through unchanged. */
function boundEventPayload(type: string, payload: unknown): { payload: unknown; json: string } {
  const json = JSON.stringify(payload) ?? 'null';
  if (type === 'chat:event' && (payload as { event?: ChatEvent }).event?.type === 'permission_request') {
    recordToolInputSize(toolInputSizeBucket(Buffer.byteLength(json)));
  }
  // A character is at most three UTF-8 bytes, so most events skip the count.
  if (json.length * 3 <= OUTER_TOOL_INPUT_MAX_BYTES) return { payload, json };
  if (type === 'hook:event') {
    const hook = payload as { event: AgentHookEvent };
    const input = boundToolInput(hook.event.toolInput);
    if (!input.toolInputTruncated) return { payload, json };
    recordFrameOverLimit(type, 'fallback');
    const next = { ...hook, event: { ...hook.event, ...input } };
    return { payload: next, json: JSON.stringify(next) };
  }
  if (type === 'permission:request') {
    const request = payload as { toolInput?: Record<string, unknown> };
    const input = boundToolInput(request.toolInput);
    if (!input.toolInputTruncated) return { payload, json };
    recordFrameOverLimit(type, 'fallback');
    const next = { ...request, ...input };
    return { payload: next, json: JSON.stringify(next) };
  }
  if (type !== 'chat:event' || json.length * 3 <= PERMISSION_INPUT_MAX_BYTES) return { payload, json };
  const bytes = Buffer.byteLength(json);
  const { agentId, event } = payload as { agentId: string; event: ChatEvent };
  const bounded = boundChatEvent(event, bytes);
  if (bounded === event) return { payload, json };
  recordFrameOverLimit(type, 'fallback');
  const next = { agentId, event: bounded };
  return { payload: next, json: JSON.stringify(next) };
}

function suppressedWhileParked(data: string, type = (JSON.parse(data) as { type?: string }).type): boolean {
  return type === 'snapshot' || type === 'chat:event' || type === 'pty:data' || isReplayFrame(data);
}

function isReplayFrame(data: string): boolean {
  const { type, seq } = JSON.parse(data) as { type?: string; seq?: unknown };
  return seq !== undefined || type === 'replay:start' || type === 'replay:end';
}

/** Send data over a WebSocket only if the connection is still open. */
export function safeSend(ws: WebSocket, data: string, { duringResume = false, seq, snapshotRevision }: { duringResume?: boolean; seq?: number; snapshotRevision?: number } = {}): boolean {
  if (ws.readyState === WebSocket.OPEN) {
    if (parkedSockets.has(ws) && suppressedWhileParked(data)) return false;
    const tc = currentRequestTraceparent();
    if (tc) {
      const message = JSON.parse(data);
      // Replay carries the original event context, never this request's context.
      if (!message.replayed) data = JSON.stringify({ ...message, tc });
    }
    data = enforceFrameLimit(data);
    noteFrameSize(data);
    const held = heldFrames.get(ws);
    // A reply can go ahead of the snapshot: a phone has no cursor yet, and takes the snapshot after it.
    // Replay can't, because it carries seqs: it waits with the events it might repeat.
    if (held && !duringResume && !held.retrying && isReplayFrame(data)) holdFrame(held, data, undefined, seq);
    else sendWithCursor(ws, data, seq, snapshotRevision);
    return true;
  }
  return false;
}
