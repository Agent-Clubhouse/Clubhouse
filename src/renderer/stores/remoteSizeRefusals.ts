/** Terminals on paired computers whose size this window was refused, so each says so once. */
import { isRecord } from '../../shared/records';
import type { SatelliteSnapshot } from '../../shared/types';
import { useToastStore } from './toastStore';

/** Shown when a remote computer refuses a terminal size this desktop requested (#4409). */
export const REMOTE_SIZE_REFUSED_MESSAGE = 'The remote computer refused this terminal size.';
const SIZE_REFUSALS_MAX = 256;
/**
 * Refusals already shown, once per remote terminal (null: a refusal naming no valid agent,
 * once per host). Forgotten when the host disconnects, the agent leaves its snapshot or the
 * shell closes; past the bound the oldest goes first, which can only show a notice again.
 */
const sizeRefusals = new Map<string, { satelliteId: string; agentId: string | null }>();

/**
 * Whether an error event is a host refusing a requested terminal size. If so, its notice
 * shows once for that terminal and nothing else happens: no retry, and the terminal's
 * known size is left as it was.
 */
export function routeSizeRefusal(satelliteId: string, payload: unknown): boolean {
  if (!payload || typeof payload !== 'object') return false;
  const p = payload as Record<string, unknown>;
  if (p.op !== 'pty:resize' || (p.code !== undefined ? p.code : p.message) !== 'invalid_size') return false;
  const agentId = typeof p.agentId === 'string' && p.agentId.length > 0 && p.agentId.length <= 256 ? p.agentId : null;
  const key = JSON.stringify([satelliteId, agentId]);
  if (sizeRefusals.has(key)) return true;
  sizeRefusals.set(key, { satelliteId, agentId });
  if (sizeRefusals.size > SIZE_REFUSALS_MAX) sizeRefusals.delete(sizeRefusals.keys().next().value!);
  useToastStore.getState().addToast(REMOTE_SIZE_REFUSED_MESSAGE, 'error');
  return true;
}

/** A Canvas or plugin shell, by the ids this desktop gives them. Snapshots list agents, never shells. */
const isShellSessionId = (id: string) => id.startsWith('canvas-widget-terminal:') || id.startsWith('plugin:');

/** Forget a shell's shown refusal once the host says it exited or closed. */
export function forgetClosedShellRefusal(satelliteId: string, type: string, payload: unknown): void {
  if ((type !== 'pty:exit' && type !== 'pty:close:ack') || !payload || typeof payload !== 'object') return;
  const p = payload as Record<string, unknown>;
  // An exit names an agent or a shell; a close ack, only a shell.
  const id = type === 'pty:close:ack' ? p.sessionId : p.agentId;
  if (typeof id === 'string' && (type === 'pty:close:ack' || isShellSessionId(id))) sizeRefusals.delete(JSON.stringify([satelliteId, id]));
}

/** Forget a host's shown refusals: all of them, or those of agents not in `present`. */
export function forgetSizeRefusals(satelliteId: string, present?: ReadonlySet<string>): void {
  for (const [key, entry] of sizeRefusals) {
    if (entry.satelliteId !== satelliteId) continue;
    if (!present || (entry.agentId !== null && !isShellSessionId(entry.agentId) && !present.has(entry.agentId))) sizeRefusals.delete(key);
  }
}

/** The agent ids a snapshot lists, or null when it doesn't list them. */
export function snapshotAgentIds(snapshot: SatelliteSnapshot): Set<string> | null {
  if (!isRecord(snapshot.agents)) return null;
  const ids = new Set<string>();
  const add = (entry: unknown) => { if (isRecord(entry) && typeof entry.id === 'string') ids.add(entry.id); };
  for (const list of Object.values(snapshot.agents)) if (Array.isArray(list)) list.forEach(add);
  if (isRecord(snapshot.quickAgents)) for (const list of Object.values(snapshot.quickAgents)) if (Array.isArray(list)) list.forEach(add);
  add(snapshot.dispatcher?.agent);
  return ids;
}

/** For tests: forget every shown refusal; returns how many there were. */
export function _resetSizeRefusalsForTests(): number {
  const count = sizeRefusals.size;
  sizeRefusals.clear();
  return count;
}
