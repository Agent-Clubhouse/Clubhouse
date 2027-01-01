/** Passing on what paired computers send to the parts of the window that asked: snapshots, chat, boards, imports and terminal output. */
import type { ChatEvent } from '../../shared/chat';
import { tel } from '../telemetry';
import type { ChangedGroupIds } from '../../shared/group-change-events';

/** Listeners for one kind of satellite event. One that throws is logged and doesn't stop the others. */
function listenerSet<Args extends unknown[]>(name: string) {
  const listeners = new Set<(...args: Args) => void>();
  return {
    /** Returns the function that stops listening. */
    on(listener: (...args: Args) => void): () => void {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    emit(...args: Args): void {
      for (const listener of [...listeners]) {
        // An earlier listener may have removed this one.
        if (!listeners.has(listener)) continue;
        try { listener(...args); } catch (err) {
          console.warn(`[annex-client] ${name} listener threw:`, err);
          tel.exception(err, { handled: true });
        }
      }
    },
  };
}

export const snapshotBus = listenerSet<[satelliteId: string]>('snapshot');
export const remoteChatBus = listenerSet<[satelliteId: string, event: ChatEvent]>('chat event');
export const boardBus = listenerSet<[satelliteId: string, ids: ChangedGroupIds]>('board change');
export const importBus = listenerSet<[satelliteId: string]>('import change');

/** Hears each snapshot from a connected satellite (it comes on every connect and reconnect), with its id. */
export const onSatelliteSnapshot = snapshotBus.on;

/** Hears which boards on a satellite changed (#5470). Null: any may have, as after a gap in its events. */
export const onRemoteBoardChanged = boardBus.on;

/** Hears that a satellite's repository imports changed, or may have in a gap in its events (#5470). */
export const onRemoteImportsChanged = importBus.on;

/** Hears each chat event from a connected satellite, with its satellite id (#2390). */
export const onRemoteChatEvent = remoteChatBus.on;

/**
 * Each satellite's pty:data. `seq` is the controller's output seq at the end of `data`,
 * matching `requestPtyBufferSnapshot` (see `unseenPtySuffix`).
 */
export const satellitePtyDataBus = listenerSet<[satelliteId: string, agentId: string, data: string, seq?: number]>('ptyDataBus');

/** Each satellite's pty:exit, for the terminal plugin's listeners. */
export const satellitePtyExitBus = listenerSet<[satelliteId: string, agentId: string, exitCode: number]>('ptyExitBus');

/** Batch PTY data events into 100ms windows to avoid per-keystroke setState. */
const ptyDataBuffer: Array<{ satelliteId: string; agentId: string; data: string; seq?: number }> = [];
let ptyDataFlushTimer: ReturnType<typeof setTimeout> | null = null;

function flushPtyData(): void {
  ptyDataFlushTimer = null;
  const batch = ptyDataBuffer.splice(0);
  for (const { satelliteId, agentId, data, seq } of batch) {
    satellitePtyDataBus.emit(satelliteId, agentId, data, seq);
  }
}

export function enqueuePtyData(satelliteId: string, agentId: string, data: string, seq?: number): void {
  ptyDataBuffer.push({ satelliteId, agentId, data, seq });
  if (!ptyDataFlushTimer) {
    ptyDataFlushTimer = setTimeout(flushPtyData, 100);
  }
}

/** Drops output still waiting to be passed on, so that none reaches the next session after a reconnect. */
export function dropQueuedPtyData(): void {
  if (ptyDataFlushTimer) { clearTimeout(ptyDataFlushTimer); ptyDataFlushTimer = null; }
  ptyDataBuffer.splice(0);
}
