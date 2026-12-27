/**
 * useWireActivity — tracks MCP tool call activity per wire for animation.
 *
 * Listens for TOOL_ACTIVITY IPC events from the main process and maintains
 * a map of wire keys → activity state. Activity decays after ACTIVITY_DECAY_MS.
 *
 * Wire states:
 * - 'idle'           — one or both endpoints are dead
 * - 'ambient'        — both endpoints alive, no recent traffic
 * - 'active-forward' — recent tool call source→target
 * - 'active-reverse' — recent read_output (data flowing target→source)
 * - 'active-both'    — recent traffic in both directions
 */

import { useCallback, useSyncExternalStore } from 'react';

/** How long activity persists after the last tool call (ms). */
export const ACTIVITY_DECAY_MS = 4000;

/** How often to check for expired activity (ms). */
const DECAY_CHECK_INTERVAL = 500;

export type WireActivityState = 'idle' | 'ambient' | 'active-forward' | 'active-reverse' | 'active-both';

export interface ToolActivityEvent {
  sourceAgentId: string;
  targetId: string;
  direction: 'forward' | 'reverse';
  toolSuffix: string;
  timestamp: number;
}

interface WireTimestamps {
  lastForward: number;
  lastReverse: number;
}

/**
 * Build the canonical wire key for a source→target binding.
 * Must match the key format used in WireOverlay: `${agentId}--${targetId}`.
 */
export function wireKeyFromActivity(sourceAgentId: string, targetId: string): string {
  return `${sourceAgentId}--${targetId}`;
}

/**
 * Compute the activity state for a wire given its timestamps.
 * Exported for testing.
 */
export function computeActivityState(
  timestamps: WireTimestamps | undefined,
  now: number,
  alive: boolean,
): WireActivityState {
  if (!alive) return 'idle';
  if (!timestamps) return 'ambient';

  const fwdActive = (now - timestamps.lastForward) < ACTIVITY_DECAY_MS;
  const revActive = (now - timestamps.lastReverse) < ACTIVITY_DECAY_MS;

  if (fwdActive && revActive) return 'active-both';
  if (fwdActive) return 'active-forward';
  if (revActive) return 'active-reverse';
  return 'ambient';
}

// ── Singleton activity store (shared across all hook consumers) ─────

const activityMap = new Map<string, WireTimestamps>();
const listeners = new Map<string, Set<() => void>>();
let decayTimerId: ReturnType<typeof setInterval> | null = null;

function subscribe(key: string, listener: () => void): () => void {
  const group = listeners.get(key) ?? new Set<() => void>();
  group.add(listener);
  listeners.set(key, group);
  return () => {
    group.delete(listener);
    if (group.size === 0) listeners.delete(key);
  };
}

function notifyListeners(key: string): void {
  listeners.get(key)?.forEach(listener => listener());
}

function stopDecayTimer(): void {
  if (decayTimerId !== null) clearInterval(decayTimerId);
  decayTimerId = null;
}

function expireActivity(): void {
  const cutoff = Date.now() - ACTIVITY_DECAY_MS;
  const changed: string[] = [];
  for (const [key, previous] of activityMap) {
    const lastForward = previous.lastForward > cutoff ? previous.lastForward : 0;
    const lastReverse = previous.lastReverse > cutoff ? previous.lastReverse : 0;
    if (!lastForward && !lastReverse) {
      activityMap.delete(key);
    } else {
      if (lastForward === previous.lastForward && lastReverse === previous.lastReverse) continue;
      activityMap.set(key, { lastForward, lastReverse });
    }
    changed.push(key);
  }
  if (activityMap.size === 0) stopDecayTimer();
  // Both orientations must be current before any subscriber reads them.
  changed.forEach(notifyListeners);
}

function recordDirection(key: string, forward: boolean, timestamp: number): void {
  const previous = activityMap.get(key);
  activityMap.set(key, {
    lastForward: forward ? timestamp : previous?.lastForward ?? 0,
    lastReverse: forward ? previous?.lastReverse ?? 0 : timestamp,
  });
}

/** Record a tool activity event. Exported for testing. */
export function recordActivity(event: ToolActivityEvent): void {
  // The overlay can draw a bidirectional pair in either orientation.
  const key = wireKeyFromActivity(event.sourceAgentId, event.targetId);
  const reverseKey = wireKeyFromActivity(event.targetId, event.sourceAgentId);
  recordDirection(key, event.direction === 'forward', event.timestamp);
  recordDirection(reverseKey, event.direction === 'reverse', event.timestamp);

  // IPC can report activity even when no canvas is mounted. Expire those
  // entries too, and leave no timer running once the last direction expires.
  decayTimerId ??= setInterval(expireActivity, DECAY_CHECK_INTERVAL);
  notifyListeners(key);
  if (reverseKey !== key) notifyListeners(reverseKey);
}

/** Get timestamps for a specific wire. Exported for testing. */
export function getWireTimestamps(wireKey: string): WireTimestamps | undefined {
  return activityMap.get(wireKey);
}

/** Clear all activity data. Exported for testing. */
export function _resetForTesting(): void {
  activityMap.clear();
  stopDecayTimer();
}

// ── React hook ──────────────────────────────────────────────────────

/**
 * Hook that provides the activity state for a specific wire.
 *
 * @param wireKey - The wire key (e.g. "durable_123--durable_456")
 * @param alive - Whether both endpoints are alive/connected
 */
export function useWireActivity(wireKey: string, alive: boolean = true): WireActivityState {
  const subscribeWire = useCallback((listener: () => void) => subscribe(wireKey, listener), [wireKey]);
  const timestamps = useSyncExternalStore(subscribeWire, () => activityMap.get(wireKey));
  return computeActivityState(timestamps, Date.now(), alive);
}

/**
 * Initialize the IPC listener for tool activity events.
 * Call once at app startup. Returns cleanup function.
 */
export function initToolActivityListener(): () => void {
  if (!window.clubhouse?.mcpBinding?.onToolActivity) {
    return () => {};
  }
  return window.clubhouse.mcpBinding.onToolActivity((event) => {
    recordActivity(event);
  });
}
