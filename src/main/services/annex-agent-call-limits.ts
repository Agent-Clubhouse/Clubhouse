/** Which tools an agent call to another computer may queue, count or only read with, and the limits on those calls (D233). */
import { WAKE_TOOL } from '../../shared/connection-grants';
import { isConfigurationReadTool } from './clubhouse-mcp/grant-check';

/** Tools whose call waits for an offline machine; the rest answer at once. */
export const QUEUED_TOOLS = new Set(['send_message', 'send_file', 'hand_off_request']);
/** Tools that put something in front of the other agent, counted by the loop limit. */
export const LOOP_TOOLS = new Set(['send_message', 'send_file', 'hand_off_request', WAKE_TOOL]);
const READ_TOOLS = new Set(['get_status', 'read_output', 'check_connectivity']);
/** Reads leave no delivery receipt, and say so when the other computer is offline. */
export const isReadTool = (tool: string): boolean => READ_TOOLS.has(tool) || isConfigurationReadTool(tool);

/** Per direction, on the receiving machine (D233). */
export const RATE_LIMIT = { calls: 30, windowMs: 60_000 };
/** Messages between one pair of agents, both ways, counted on both machines (D233). */
export const LOOP_LIMIT = { messages: 40, windowMs: 10 * 60_000 };
export const OUTBOX_MAX_PER_MACHINE = 200;
export const OUTBOX_MAX_TOTAL = 2000;

export const limits = new Map<string, number[]>();

export function hit(key: string, windowMs: number, max: number, now: number): boolean {
  const times = (limits.get(key) ?? []).filter((t) => now - t < windowMs);
  if (times.length >= max) { limits.set(key, times); return false; }
  times.push(now);
  limits.set(key, times);
  // Keys of links gone quiet go, so the map stays as small as the links in use.
  if (limits.size > 500) for (const [k, list] of limits) if (list.every((t) => now - t >= LOOP_LIMIT.windowMs)) limits.delete(k);
  return true;
}

/** One pair of agents, the same key on both machines: each end as `machine/agent`. */
export function pairKey(a: { machine: string; agentId: string }, b: { machine: string; agentId: string }): string {
  return `loop:${[`${a.machine}/${a.agentId}`, `${b.machine}/${b.agentId}`].sort().join('<>')}`;
}

export const LOOP_MESSAGE = 'These two agents have sent each other many messages in a short time, so this connection is paused for a few minutes.';
