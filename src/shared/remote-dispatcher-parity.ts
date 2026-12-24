/**
 * Shared contract for remote Dispatcher parity routes (#4663):
 * - GET /api/v1/dispatcher/connectable-agents
 * - GET /api/v1/dispatcher/agent-cards/:agentId
 * - PATCH /api/v1/dispatcher/agent-cards/:agentId
 * - GET /api/v1/dispatcher/teaching
 * - GET /api/v1/dispatcher/setup/check-behavior
 * - POST /api/v1/dispatcher/setup/status
 * - POST /api/v1/dispatcher/setup/complete
 * - POST /api/v1/dispatcher/setup/try-personality
 * - GET /api/v1/dispatcher/lead, and its POSTs (lead, take-back, follow-again,
 *   outbox): Lead is retired (#5646). They stay for older readers and answer
 *   as a computer with no lead (annex-dispatcher-parity.ts).
 */
import type { AgentCardView } from './dispatcher-agent-card';
import type { DispatcherBehavior, DispatcherBehaviorAuto, DispatcherBehaviorState } from './dispatcher-behavior';
import type { DispatcherLeadState } from './dispatcher-lead';
import type { DispatcherModelsState } from './dispatcher-models';
import type { DispatcherPersonality } from './dispatcher-personality';
import type { ConnectableAgent } from './dispatcher-settings-page';
import type { DispatcherSetupState, TryItOutResult } from './dispatcher-setup';
import type { DispatcherTeaching } from './dispatcher-teaching';
import type { DispatcherOffReason, DispatcherProviderPending } from './dispatcher-types';
import { ICON_DATA_URL_MAX_LENGTH } from './icon-limits';

export const DISPATCHER_PARITY_LIMITS = {
  maxSmallBodyBytes: 4 * 1024,
  maxCardBodyBytes: 16 * 1024,
  // 64,000 JS chars (local IPC cap) can expand up to 6 bytes/char when JSON-escaped; add 4 KiB overhead.
  maxLeadOutboxBodyBytes: 64_000 * 6 + 4 * 1024,
  maxSetupBodyBytes: ICON_DATA_URL_MAX_LENGTH + 32 * 1024,
  maxListItems: 500,
  maxListPayloadBytes: 448 * 1024,
} as const;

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

export interface RemoteDispatcherIdentity {
  name: string;
  color: string;
  emoji: string | null;
  hasImageIcon: boolean;
}

/** Remote projection of DispatcherState returned by setup routes: omits raw host paths and unredacted config. */
export interface RemoteDispatcherSetupState {
  enabled: boolean;
  savedOn: boolean;
  offReason: DispatcherOffReason | null;
  classic: boolean;
  agentId: string | null;
  chatAgentId: string | null;
  behavior: DispatcherBehaviorState;
  models: DispatcherModelsState;
  personality: DispatcherPersonality;
  setup: DispatcherSetupState;
  providerPending?: DispatcherProviderPending;
  identity: RemoteDispatcherIdentity | null;
}

export interface RemoteDispatcherCheckBehaviorResponse {
  provider: string;
  level: DispatcherBehavior;
  auto: DispatcherBehaviorAuto;
}

export interface RemoteDispatcherSetupStateResponse {
  state: RemoteDispatcherSetupState;
}

export interface RemoteDispatcherTryPersonalityResponse {
  result: TryItOutResult;
}

/** Remote projection of ConnectableAgent: omits raw host filesystem projectPath. */
export type RemoteConnectableAgent = Omit<ConnectableAgent, 'projectPath'>;

export interface RemoteConnectableAgentsResponse {
  agents: RemoteConnectableAgent[];
  truncated?: boolean;
}

export interface RemoteAgentCardResponse {
  agentId: string;
  view: AgentCardView | null;
}

export interface RemoteDispatcherTeachingResponse {
  teaching: DispatcherTeaching;
  truncated?: boolean;
}

export function isSafeRemoteDispatcherMachineId(value: unknown): value is string {
  return (
    typeof value === 'string'
    && value.length > 0
    && value.length <= 200
    && !value.includes('@')
    && !/[\0\r\n]/.test(value)
  );
}

export interface RemoteDispatcherLeadResponse {
  lead: DispatcherLeadState;
  truncated?: boolean;
}
