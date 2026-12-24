/** What a headless CLI's own events mean to the rest of the app, and the kinds of event nobody expected. */
import type { HookEventKind, TurnOutcome } from '../../shared/types';
import type { HeadlessSession } from './headless-session';
import { StreamJsonEvent } from './jsonl-parser';

/** Distinct raw event types kept per run, so a CLI can't grow this without bound. */
const MAX_RAW_EVENT_TYPES = 32;
const MAX_RAW_EVENT_TYPE_LENGTH = 48;

/**
 * Facts for diagnosing a run that looks stuck (#2813). Event type names and
 * counts only: never prompt, output or tool content.
 */
export function runDiagnostics(session: HeadlessSession): Record<string, unknown> {
  const now = Date.now();
  return {
    agentId: session.agentId,
    pid: session.process.pid,
    runMs: now - session.startedAt,
    msSinceLastEvent: session.lastOutputAt === undefined ? null : now - session.lastOutputAt,
    resultSeen: session.resultSeenAt !== undefined,
    msSinceResult: session.resultSeenAt === undefined ? null : now - session.resultSeenAt,
    events: session.totalTranscriptEvents,
    rawEventTypes: Object.fromEntries(session.rawEventTypes),
  };
}

export function noteRawEvent(session: HeadlessSession, raw: StreamJsonEvent): void {
  const type = typeof raw?.type === 'string' ? raw.type.slice(0, MAX_RAW_EVENT_TYPE_LENGTH) : '(none)';
  const known = session.rawEventTypes.has(type);
  const key = known || session.rawEventTypes.size < MAX_RAW_EVENT_TYPES ? type : '(other)';
  session.rawEventTypes.set(key, (session.rawEventTypes.get(key) ?? 0) + 1);
}

/**
 * Map stream-json events to normalized hook events for the renderer.
 *
 * With --verbose, Claude Code emits conversation-level events:
 *   { type: "assistant", message: { content: [{ type: "tool_use", name, input }, ...] } }
 *   { type: "user", message: { content: [{ type: "tool_result", ... }] } }
 *   { type: "result", result: "...", cost_usd, duration_ms }
 *
 * Without --verbose (legacy streaming format):
 *   content_block_start, content_block_delta, content_block_stop, result
 */
interface MappedHookEvent {
  kind: HookEventKind;
  outcome?: TurnOutcome;
  toolName?: string;
  toolInput?: Record<string, unknown>;
  message?: string;
  toolUseId?: string;
  timestamp: number;
}

export function resultOutcome(event: StreamJsonEvent): TurnOutcome {
  if (event.subtype === 'cancelled') return 'interrupted';
  return event.is_error === true || (typeof event.subtype === 'string' && event.subtype.startsWith('error'))
    ? 'failed' : 'completed';
}

export function mapToHookEvent(
  event: StreamJsonEvent,
  activeToolBlocks: Map<number, string>,
  toolNamesById: Map<string, string> = new Map(),
): MappedHookEvent[] {
  // The transcript stamp (appendTranscriptEvent) so hook events and persisted
  // events agree on when each step happened.
  const timestamp = typeof event?._ts === 'number' ? event._ts : Date.now();
  const results: MappedHookEvent[] = [];

  // --verbose format: assistant messages contain tool_use blocks
  if (event.type === 'assistant' && event.message) {
    const msg = event.message as { content?: Array<{ type: string; id?: string; name?: string; input?: Record<string, unknown>; text?: string }> };
    if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block.type === 'tool_use' && block.name) {
          const toolUseId = typeof block.id === 'string' && block.id ? block.id : undefined;
          if (toolUseId) {
            // Codex re-reports a file_change's tool_use on completion; one
            // pre_tool per call keeps start/end pairing one-to-one.
            if (toolNamesById.has(toolUseId)) continue;
            toolNamesById.set(toolUseId, block.name);
          }
          results.push({ kind: 'pre_tool', toolName: block.name, toolInput: block.input, ...(toolUseId ? { toolUseId } : {}), timestamp });
        }
      }
    }
  }

  // --verbose format: user messages contain tool_result blocks (tool completed)
  if (event.type === 'user' && event.message) {
    const msg = event.message as { content?: Array<{ type: string; tool_use_id?: string }> };
    if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (block.type === 'tool_result') {
          const toolUseId = typeof block.tool_use_id === 'string' && block.tool_use_id ? block.tool_use_id : undefined;
          const toolName = toolUseId ? toolNamesById.get(toolUseId) : undefined;
          if (toolUseId) toolNamesById.delete(toolUseId);
          results.push({
            kind: 'post_tool',
            ...(toolName ? { toolName } : {}),
            ...(toolUseId ? { toolUseId } : {}),
            timestamp,
          });
        }
      }
    }
  }

  // result event (same in both formats)
  if (event.type === 'result') {
    results.push({
      kind: 'stop',
      outcome: resultOutcome(event),
      message: typeof event.result === 'string' ? event.result : undefined,
      timestamp,
    });
  }

  // Legacy streaming format fallback
  const index = typeof event.index === 'number' ? event.index : -1;
  if (event.type === 'content_block_start' && event.content_block?.type === 'tool_use') {
    const name = event.content_block.name || 'unknown';
    if (index >= 0) activeToolBlocks.set(index, name);
    results.push({ kind: 'pre_tool', toolName: name, timestamp });
  }
  if (event.type === 'content_block_stop' && index >= 0 && activeToolBlocks.has(index)) {
    const toolName = activeToolBlocks.get(index)!;
    activeToolBlocks.delete(index);
    results.push({ kind: 'post_tool', toolName, timestamp });
  }

  return results;
}
