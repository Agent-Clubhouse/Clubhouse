/** Bounded, passive display facts for one live runtime open; no transcript or command authority. */
import { isContextRequest } from './context-request';
import { CHAT_DRIVER_IDS, PERMISSION_LEVELS } from './capabilities';
import type { TokenUsage } from './events';
import { providerDescriptor } from '../providers/descriptors';
import { isRecord, onlyKeys } from '../records';
import { closedRecord, isBoolean, isString, line, listOf, nullable, oneOf, optional, whole, type Check, type Checked } from '../shapes';

export const CHAT_DETAILS_MAX_BYTES = 64 * 1024;
export const CHAT_DETAILS_LIST_LIMIT = 64;
const words = line(512, 0);
const id = line(512);
const number = (x: unknown): x is number => Number.isFinite(x) && (x as number) >= 0;
const list = <T>(check: Check<T>) => listOf(check, CHAT_DETAILS_LIST_LIMIT);
const tokens = (x: unknown): x is TokenUsage => isRecord(x) && onlyKeys(x, ['input', 'cachedInput', 'cacheWrite', 'output', 'reasoning', 'total']) && Object.values(x).every(number);
const usage = closedRecord({ tokens: optional(tokens), costUsd: optional(number), costIsEstimate: optional(isBoolean) });
export type DisplayUsage = Checked<typeof usage>;
const isClaudeCode = (x: unknown): x is 'claude-code' => isString(x) && providerDescriptor(x)?.reportedSkillsContract === 'claude_system_init';

const isReport = closedRecord({
  provider: (x: unknown): x is 'claude-code' | 'copilot' => x === 'copilot' || isClaudeCode(x),
  driver: oneOf('claude_agent_sdk', 'claude_stream_json', 'copilot_sdk'), source: oneOf('system/init', 'session.skills_loaded'), nativeSessionId: words,
  skills: optional(nullable(list(words))), mcpTools: optional(nullable(list(words))),
  reportedAt: number, skillsReportedAt: optional(number), mcpToolsReportedAt: optional(number),
});
const isInventory = (x: unknown): x is Checked<typeof isReport> => isReport(x)
  && (x.provider === 'copilot' ? x.driver === 'copilot_sdk' && x.source === 'session.skills_loaded' : x.driver !== 'copilot_sdk' && x.source === 'system/init')
  && (x.skills === undefined || x.skillsReportedAt !== undefined) && (x.mcpTools === undefined || x.mcpToolsReportedAt !== undefined);

const values = {
  cliVersion: words,
  model: nullable(words),
  models: list(closedRecord({ id: words, label: words })),
  effort: closedRecord({ value: nullable(words), isDefault: isBoolean }),
  level: oneOf(...PERMISSION_LEVELS),
  capabilities: closedRecord({ subagents: oneOf('full', 'ids_only', 'none'), usage: oneOf('cost', 'tokens', 'context', 'none'), limits: isBoolean }),
  contextLimits: closedRecord({ effectiveTokens: nullable(number), compactAtTokens: nullable(number), reservedTokens: nullable(number), note: optional(nullable(words)) }),
  contextRequest: isContextRequest,
  mcpServers: list(closedRecord({ name: words, status: oneOf('connected', 'pending', 'needs_auth', 'failed', 'disabled', 'unknown'), error: optional(words) })),
  skills: closedRecord({
    provider: isClaudeCode, driver: oneOf('claude_agent_sdk', 'claude_stream_json'), source: oneOf('system/init'), nativeSessionId: words,
    names: nullable(list(words)), reportedAt: number,
  }),
  inventory: isInventory,
  subagents: list(closedRecord({
    subagentId: words, name: words, description: optional(words), status: oneOf('running', 'completed', 'failed', 'cancelled'),
    parentToolCallId: optional(words), nativeSessionId: optional(words), toolCount: optional(number), usage: optional(tokens),
  })),
  sessionUsage: usage,
  turnUsage: usage,
  turnTotal: tokens,
  context: closedRecord({ used: number, size: number, window: optional(oneOf('input', 'total')) }),
  limits: list(closedRecord({ window: words, utilization: optional(number), status: optional(oneOf('ok', 'warning', 'exceeded')), resetsAt: optional(number) })),
};
export type ChatDetailsField = keyof typeof values;
export type ChatDetailsValues = { [K in ChatDetailsField]?: Checked<(typeof values)[K]> };
export const isChatDetailsValue = <K extends ChatDetailsField>(field: K, value: unknown): value is NonNullable<ChatDetailsValues[K]> => values[field](value);

const byField = (x: unknown): x is Record<string, unknown> => isRecord(x) && onlyKeys(x, Object.keys(values));
const numbers = (x: unknown): x is Partial<Record<ChatDetailsField, number>> => byField(x) && Object.values(x).every(number);
const isEvidence = closedRecord({
  version: oneOf(1),
  /** Opaque display generation, independent of the authentication nonce, changed at each driver open. */
  runId: id,
  agentId: id, sessionId: id, nativeSessionId: nullable(words), providerId: id, driver: oneOf(...CHAT_DRIVER_IDS),
  startedAt: number, startSeq: whole(1), readAt: number, lastSeq: whole(0),
  /** All events from this runtime open were observed; not completeness of a resumed conversation. */
  completeFromStart: isBoolean,
  values: (x: unknown): x is ChatDetailsValues => byField(x) && Object.entries(x).every(([field, value]) => isChatDetailsValue(field as ChatDetailsField, value)),
  observedAt: numbers,
  omitted: (x: unknown): x is Partial<Record<ChatDetailsField, number>> => numbers(x) && Object.values(x).every(whole(0)),
});
export type ChatDetailsEvidence = Checked<typeof isEvidence>;
/** Reject unbounded/unknown structure at the desktop read boundary, not just TypeScript casts. */
export const isChatDetailsEvidence = (value: unknown): value is ChatDetailsEvidence => isEvidence(value)
  && Object.keys(value.values).every((field) => value.observedAt[field as ChatDetailsField] !== undefined)
  // Values are display text bounded above; UTF-8 is at most four bytes per code point.
  && JSON.stringify(value).length * 4 <= CHAT_DETAILS_MAX_BYTES;
