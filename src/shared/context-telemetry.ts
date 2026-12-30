import type { BuiltinProviderId } from './providers/descriptors';

export const CONTEXT_EVENT_KINDS = ['snapshot', 'turn', 'compaction', 'clear', 'fresh_start'] as const;
export const CONTEXT_AGENT_ROLES = ['dispatcher', 'controller', 'orchestrator', 'durable', 'helper', 'quick', 'unknown'] as const;
export const CONTEXT_AGENT_STATES = ['running', 'idle', 'sleeping'] as const;
export const CONTEXT_COMPACTION_TRIGGERS = ['auto', 'manual'] as const;

export type ContextEventKind = typeof CONTEXT_EVENT_KINDS[number];
export type ContextAgentRole = typeof CONTEXT_AGENT_ROLES[number];
export type ContextAgentState = typeof CONTEXT_AGENT_STATES[number];
export type ContextCompactionTrigger = typeof CONTEXT_COMPACTION_TRIGGERS[number];

/** One JSONL record. A missing provider reading is always represented by null. */
export interface ContextTelemetryRecord {
  schemaVersion: 1;
  timestamp: string;
  eventKind: ContextEventKind;
  role: ContextAgentRole;
  agentIdHash: string;
  projectIdHash: string | null;
  sessionIdHash: string | null;
  provider: BuiltinProviderId | null;
  model: string | null;
  sessionAgeMs: number | null;
  state: ContextAgentState;
  contextWindowTokens: number | null;
  usedTokens: number | null;
  fillRatio: number | null;
  inputTokens: number | null;
  cachedInputTokens: number | null;
  outputTokens: number | null;
  cacheWriteTokens: number | null;
  compactAtTokens: number | null;
  compactionTrigger: ContextCompactionTrigger | null;
  compactionBeforeTokens: number | null;
  compactionAfterTokens: number | null;
}

export const CONTEXT_SNAPSHOT_EVENT = 'clubhouse.agent.context_snapshot';
