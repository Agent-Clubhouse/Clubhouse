/**
 * Shared contract for remote Dispatcher parity routes (#4663):
 * - GET /api/v1/dispatcher/connectable-agents
 * - GET /api/v1/dispatcher/agent-cards/:agentId
 * - PATCH /api/v1/dispatcher/agent-cards/:agentId
 * - GET /api/v1/dispatcher/teaching
 */
import type { AgentCardFields, AgentCardView } from './dispatcher-agent-card';
import type { ConnectableAgent } from './dispatcher-settings-page';
import type { DispatcherTeaching, TeachingAgent } from './dispatcher-teaching';

export const DISPATCHER_PARITY_LIMITS = {
  maxSmallBodyBytes: 4 * 1024,
  maxCardBodyBytes: 16 * 1024,
  maxResponseBytes: 512 * 1024,
} as const;

export const REMOTE_DISPATCHER_CONNECTABLE_AGENTS_PATH = '/api/v1/dispatcher/connectable-agents';
export const REMOTE_DISPATCHER_TEACHING_PATH = '/api/v1/dispatcher/teaching';

const SAFE_DISPATCHER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const FORBIDDEN_IDS = new Set(['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty']);

export function isSafeRemoteDispatcherId(value: unknown): value is string {
  return (
    typeof value === 'string'
    && value.length > 0
    && value.length <= 200
    && !value.includes('..')
    && !FORBIDDEN_IDS.has(value)
    && SAFE_DISPATCHER_ID_RE.test(value)
  );
}

export function remoteDispatcherAgentCardPath(agentId: string): string {
  return `/api/v1/dispatcher/agent-cards/${encodeURIComponent(agentId)}`;
}

/** Remote projection of ConnectableAgent: omits raw host filesystem projectPath. */
export type RemoteConnectableAgent = Omit<ConnectableAgent, 'projectPath'>;

export interface RemoteConnectableAgentsResponse {
  agents: RemoteConnectableAgent[];
}

export interface RemoteAgentCardResponse {
  agentId: string;
  view: AgentCardView | null;
}

export interface RemoteDispatcherTeachingResponse {
  teaching: DispatcherTeaching;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isOptionalString(value: unknown): boolean {
  return value === undefined || typeof value === 'string';
}

function isRemoteConnectableAgent(value: unknown): value is RemoteConnectableAgent {
  if (!isPlainRecord(value)) return false;
  return (
    typeof value.projectId === 'string'
    && typeof value.projectName === 'string'
    && typeof value.agentId === 'string'
    && typeof value.name === 'string'
    && typeof value.connected === 'boolean'
    && isOptionalString(value.color)
    && (value.emoji === undefined || value.emoji === null || typeof value.emoji === 'string')
    && isOptionalString(value.purpose)
    && !('projectPath' in value)
  );
}

export function isRemoteConnectableAgentsResponse(value: unknown): value is RemoteConnectableAgentsResponse {
  return isPlainRecord(value) && Array.isArray(value.agents) && value.agents.every(isRemoteConnectableAgent);
}

function isAgentCardFieldsPartial(value: unknown): value is Partial<AgentCardFields> {
  if (!isPlainRecord(value)) return false;
  for (const [key, val] of Object.entries(value)) {
    if (key !== 'purpose' && key !== 'contactWhen' && key !== 'owns') return false;
    if (typeof val !== 'string') return false;
  }
  return true;
}

export function isAgentCardView(value: unknown): value is AgentCardView {
  if (!isPlainRecord(value)) return false;
  if (value.state !== 'ready' && value.state !== 'asking' && value.state !== 'none') return false;
  if (value.card !== null && !isAgentCardFieldsPartial(value.card)) return false;
  if (value.waitingToAsk !== undefined && typeof value.waitingToAsk !== 'boolean') return false;
  return true;
}

export function isRemoteAgentCardResponse(value: unknown, expectedAgentId?: string): value is RemoteAgentCardResponse {
  if (!isPlainRecord(value) || typeof value.agentId !== 'string') return false;
  if (expectedAgentId !== undefined && value.agentId !== expectedAgentId) return false;
  return value.view === null || isAgentCardView(value.view);
}

function isTeachingAgent(value: unknown): value is TeachingAgent {
  if (!isPlainRecord(value)) return false;
  return (
    typeof value.id === 'string'
    && typeof value.name === 'string'
    && typeof value.running === 'boolean'
    && isOptionalString(value.purpose)
  );
}

export function isRemoteDispatcherTeachingResponse(value: unknown): value is RemoteDispatcherTeachingResponse {
  if (!isPlainRecord(value) || !isPlainRecord(value.teaching)) return false;
  return Array.isArray(value.teaching.agents) && value.teaching.agents.every(isTeachingAgent);
}
