/**
 * How large a frame to a phone or paired computer may be, and what it gives up to fit: the one check every
 * outgoing frame passes, a terminal's buffer, and a snapshot. Logs types, sizes and counts, never contents.
 */
import type { ChatEvent } from '../../shared/chat';
import { ANNEX_FRAME_MAX_BYTES, MOBILE_WS_FRAME_MAX_BYTES, SNAPSHOT_FRAME_MAX_BYTES } from '../../shared/icon-limits';
import { recordFrameOverLimit, recordSnapshot, type SnapshotResult, type SnapshotTrigger } from '../telemetry/annex-telemetry';
import { boundChatEvent } from './annex-chat-bounds';
import { TERMINAL_UNAVAILABLE } from './annex-controller-shells';
import { appLog } from './log-service';
import * as ptyManager from './pty-manager';

export interface SnapshotIconStats {
  iconCount: number;
  iconBytes: number;
  iconsLeftOut: number;
}

/** A frame this size is worth knowing about: a phone can't take one over MOBILE_WS_FRAME_MAX_BYTES. */
const LARGE_FRAME_LOG_BYTES = 4 * 1024 * 1024;

const LARGE_FRAME_LOG_INTERVAL_MS = 60_000;

const lastLargeFrameLog = new Map<string, number>();

/** Logs a large frame's type and size, never its contents, at most once a minute for each type. */
export function noteFrameSize(data: string, type?: string): void {
  // A character is at most three UTF-8 bytes, so most frames skip the count.
  if (data.length * 3 < LARGE_FRAME_LOG_BYTES) return;
  const bytes = Buffer.byteLength(data);
  if (bytes < LARGE_FRAME_LOG_BYTES) return;
  const frameType = type ?? data.match(/^\{"type":"([^"]+)"/)?.[1] ?? 'other';
  const now = Date.now();
  if (now - (lastLargeFrameLog.get(frameType) ?? -Infinity) < LARGE_FRAME_LOG_INTERVAL_MS) return;
  lastLargeFrameLog.set(frameType, now);
  appLog('core:annex', bytes > MOBILE_WS_FRAME_MAX_BYTES ? 'error' : 'warn', 'Sending a large WebSocket frame', {
    meta: { type: frameType, bytes, mobileLimitBytes: MOBILE_WS_FRAME_MAX_BYTES },
  });
}

/**
 * What a frame of each type becomes when it's over the limit, keeping what it means.
 * Types not here go as they are and are counted: each either has its own bound before this
 * or holds facts that can't be left out. A snapshot isn't here because it has its own
 * limits, in fitSnapshotFrame.
 */
const FRAME_FALLBACKS: Readonly<Record<string, (message: { payload: Record<string, unknown> }) => object>> = {
  // Replay and anything else sending one that didn't start in broadcastAndBuffer.
  'chat:event': (message) => {
    const { event } = message.payload as { event: ChatEvent };
    return { ...message, payload: { ...message.payload, event: boundChatEvent(event, Buffer.byteLength(JSON.stringify(event))) } };
  },
  // A marker naming what changed, with no state. Its reader fetches it through the route a truncated snapshot uses.
  'canvas:state': (message) => {
    const { projectId, scope, state } = message.payload as { projectId?: string | null; scope?: string; state?: unknown };
    return { type: 'canvas:state', payload: { projectId: projectId ?? null, ...(scope && { scope }), stateOmitted: { version: 1, reason: 'frame_limit', bytes: Buffer.byteLength(JSON.stringify(state) ?? '') } } };
  },
  // readBoundedPtyBuffer stops this first. An empty ack would read as a real, blank terminal.
  'pty:attach:ack': (message) => ({ type: 'error', payload: { message: TERMINAL_UNAVAILABLE, op: 'pty:attach', agentId: message.payload.agentId } }),
};

const lastFrameLimitLog = new Map<string, number>();

/**
 * The one check every outgoing frame passes, direct, broadcast or replayed: over
 * ANNEX_FRAME_MAX_BYTES of encoded bytes, it takes its type's fallback. Logs the
 * type and sizes, never the contents.
 */
export function enforceFrameLimit(data: string, type?: string): string {
  // A character is at most three UTF-8 bytes, so most frames skip the count.
  if (data.length * 3 < ANNEX_FRAME_MAX_BYTES) return data;
  const bytes = Buffer.byteLength(data);
  if (bytes <= ANNEX_FRAME_MAX_BYTES) return data;
  const frameType = type ?? data.match(/^\{"type":"([^"]+)"/)?.[1] ?? 'other';
  if (frameType === 'snapshot') return data;
  const fallback = FRAME_FALLBACKS[frameType];
  const bounded = fallback ? JSON.stringify(fallback(JSON.parse(data))) : data;
  const boundedBytes = Buffer.byteLength(bounded);
  // A fallback can leave what it can't shorten, and that's still a frame over the limit.
  reportFrameOverLimit(frameType, boundedBytes <= ANNEX_FRAME_MAX_BYTES ? 'fallback' : 'sent_over_limit', bytes, boundedBytes);
  return bounded;
}

export function reportFrameOverLimit(type: string, action: 'fallback' | 'sent_over_limit', bytes: number, boundedBytes: number): void {
  recordFrameOverLimit(type, action);
  const now = Date.now();
  if (now - (lastFrameLimitLog.get(type) ?? -Infinity) < LARGE_FRAME_LOG_INTERVAL_MS) return;
  lastFrameLimitLog.set(type, now);
  appLog('core:annex', 'warn', 'A frame was over its limit', {
    meta: { type, action, bytes, boundedBytes, limitBytes: ANNEX_FRAME_MAX_BYTES },
  });
}

/** A terminal's buffer in a frame, leaving room for the rest of it. */
const PTY_BUFFER_MAX_ENCODED_BYTES = ANNEX_FRAME_MAX_BYTES - 1024;

/**
 * A terminal's buffer for a phone, for the attach ack and the buffer route alike. The
 * mirror and raw output both fit themselves by leaving out scrollback, down to the
 * screen alone. This is the final check, for when that's still over. Null means
 * there's no faithful terminal to send, and the caller says so rather than sending an
 * empty one: Clubhouse Go showed 147 draws that as a blank screen with the wrong cursor.
 */
export async function readBoundedPtyBuffer(agentId: string, frameType: string) {
  const snapshot = await ptyManager.getSerializedBufferSnapshot(agentId, { maxEncodedBytes: PTY_BUFFER_MAX_ENCODED_BYTES });
  // JSON at most sextuples a character, so most buffers skip the encoding.
  if (snapshot.data.length * 6 + 2 <= PTY_BUFFER_MAX_ENCODED_BYTES) return snapshot;
  const bytes = Buffer.byteLength(JSON.stringify(snapshot.data));
  if (bytes <= PTY_BUFFER_MAX_ENCODED_BYTES) return snapshot;
  reportFrameOverLimit(frameType, 'fallback', bytes, 0);
  return null;
}

/** How a socket gets icons: `refs` if it opted in with `?iconRefs=1` at connect, else inline thumbnails. */
export type SnapshotForm = 'inline' | 'refs';

const SNAPSHOT_LOG_INTERVAL_MS = 60_000;

let lastSnapshotLog: { result: string; atMs: number } | null = null;

/** Forgets what was logged, so the next frame of each type is logged at once. */
export function resetFrameLogs(): void {
  lastLargeFrameLog.clear();
  lastFrameLimitLog.clear();
  lastSnapshotLog = null;
}

/** Sizes and counts of a snapshot being sent, never its contents. At most once a minute unless the result changes. */
export function reportSnapshot(result: SnapshotResult, trigger: SnapshotTrigger, bytes: number, items: number, icons: SnapshotIconStats): void {
  recordSnapshot(result, trigger, { bytes, items, ...icons });
  const now = Date.now();
  if (lastSnapshotLog?.result === result && now - lastSnapshotLog.atMs < SNAPSHOT_LOG_INTERVAL_MS) return;
  lastSnapshotLog = { result, atMs: now };
  appLog('core:annex', result === 'ok' ? 'info' : 'warn', 'Sending a snapshot', {
    meta: { result, trigger, bytes, items, ...icons },
  });
}

/**
 * What a snapshot can do without, in the order it's given up. Canvases go first: they
 * have a route of their own, and phones don't draw them from here. Absent rather than
 * empty, because a client reads an empty field as nothing being there. The icon maps
 * are the exception: a phone keeps old icons only when both are absent, so both are
 * sent empty, and its routes still serve them.
 */
const SNAPSHOT_TRUNCATION_STEPS: ReadonlyArray<{ result: SnapshotResult; omitted: string[]; apply: (payload: Record<string, unknown>) => void }> = [
  {
    result: 'canvas_omitted',
    omitted: ['canvasState', 'appCanvasState'],
    apply: (payload) => { delete payload.canvasState; delete payload.appCanvasState; },
  },
  {
    result: 'icons_dropped',
    omitted: ['agentIcons', 'projectIcons'],
    apply: (payload) => { payload.agentIcons = {}; payload.projectIcons = {}; },
  },
];

/**
 * The same for a socket that fetches its images. Refs go absent, not empty: absent
 * means unknown, so a phone keeps what it has, where `{}` would mean every image was removed.
 */
const SNAPSHOT_REFS_TRUNCATION_STEPS: typeof SNAPSHOT_TRUNCATION_STEPS = [
  SNAPSHOT_TRUNCATION_STEPS[0],
  { result: 'icons_dropped', omitted: ['iconRefs'], apply: (payload) => { delete payload.iconRefs; } },
];

/**
 * A snapshot as one frame, at most SNAPSHOT_FRAME_MAX_BYTES if what can be given up
 * gets it there. `snapshotTruncated` says what was, and that the absence doesn't
 * mean it's gone. The fields left can't be given up, so past that it's reported.
 */
export function fitSnapshotFrame(formPayload: Record<string, unknown>, { form, phone, trigger, items, icons: sentIcons }: { form: SnapshotForm; phone: boolean; trigger: SnapshotTrigger; items: number; icons: SnapshotIconStats }): string {
  let frame = JSON.stringify({ type: 'snapshot', payload: formPayload });
  let bytes = Buffer.byteLength(frame);
  // Completeness is optional. It must never make a legacy catalog unsendable.
  if (bytes > SNAPSHOT_FRAME_MAX_BYTES && formPayload.agentObservation) {
    delete formPayload.agentObservation;
    frame = JSON.stringify({ type: 'snapshot', payload: formPayload });
    bytes = Buffer.byteLength(frame);
  }
  if (bytes <= SNAPSHOT_FRAME_MAX_BYTES) {
    reportSnapshot(sentIcons.iconsLeftOut > 0 ? 'icons_left_out' : 'ok', trigger, bytes, items, sentIcons);
    return frame;
  }
  const fullBytes = bytes;
  const reduced: Record<string, unknown> = { ...formPayload };
  const omitted: string[] = [];
  let result: SnapshotResult = 'ok';
  for (const step of form === 'refs' ? SNAPSHOT_REFS_TRUNCATION_STEPS : SNAPSHOT_TRUNCATION_STEPS) {
    // Canvases are already out of a phone's snapshot, so there's nothing to give up here.
    if (phone && step.result === 'canvas_omitted') continue;
    step.apply(reduced);
    omitted.push(...step.omitted);
    result = step.result;
    frame = JSON.stringify({ type: 'snapshot', payload: { ...reduced, snapshotTruncated: { version: 1, reason: 'frame_limit', omitted, bytes: fullBytes } } });
    bytes = Buffer.byteLength(frame);
    if (bytes <= SNAPSHOT_FRAME_MAX_BYTES) break;
  }
  const iconsGone = omitted.includes('agentIcons') || omitted.includes('iconRefs');
  reportSnapshot(bytes > MOBILE_WS_FRAME_MAX_BYTES ? 'over_mobile_limit' : result, trigger, bytes, items, iconsGone
    ? { iconCount: 0, iconBytes: 0, iconsLeftOut: sentIcons.iconCount + sentIcons.iconsLeftOut }
    : sentIcons);
  return frame;
}
