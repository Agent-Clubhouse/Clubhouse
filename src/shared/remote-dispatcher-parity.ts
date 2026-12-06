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
 * - GET /api/v1/dispatcher/lead
 * - POST /api/v1/dispatcher/lead
 * - POST /api/v1/dispatcher/lead/take-back
 * - POST /api/v1/dispatcher/lead/follow-again
 * - POST /api/v1/dispatcher/lead/outbox
 */
import type { AgentCardFields, AgentCardView } from './dispatcher-agent-card';
import { isDispatcherBehavior, type DispatcherBehavior, type DispatcherBehaviorAuto, type DispatcherBehaviorState } from './dispatcher-behavior';
import type { DispatcherLeadState, LeadChoice, LeadOutboxHeld, LeadOutboxState } from './dispatcher-lead';
import type { DispatcherModelsState } from './dispatcher-models';
import type { DispatcherPersonality } from './dispatcher-personality';
import type { ConnectableAgent } from './dispatcher-settings-page';
import { isSetupStatus, type DispatcherSetupState, type TryItOutResult } from './dispatcher-setup';
import type { DispatcherTeaching, TeachingAgent } from './dispatcher-teaching';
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
  maxLeadHeldBytes: 400 * 1024,
  maxResponseBytes: 512 * 1024,
} as const;

export const REMOTE_DISPATCHER_CONNECTABLE_AGENTS_PATH = '/api/v1/dispatcher/connectable-agents';
export const REMOTE_DISPATCHER_TEACHING_PATH = '/api/v1/dispatcher/teaching';
export const REMOTE_DISPATCHER_SETUP_STATUS_PATH = '/api/v1/dispatcher/setup/status';
export const REMOTE_DISPATCHER_SETUP_COMPLETE_PATH = '/api/v1/dispatcher/setup/complete';
export const REMOTE_DISPATCHER_TRY_PERSONALITY_PATH = '/api/v1/dispatcher/setup/try-personality';
export const REMOTE_DISPATCHER_LEAD_PATH = '/api/v1/dispatcher/lead';
export const REMOTE_DISPATCHER_LEAD_TAKE_BACK_PATH = '/api/v1/dispatcher/lead/take-back';
export const REMOTE_DISPATCHER_LEAD_FOLLOW_AGAIN_PATH = '/api/v1/dispatcher/lead/follow-again';
export const REMOTE_DISPATCHER_LEAD_OUTBOX_PATH = '/api/v1/dispatcher/lead/outbox';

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

export function remoteDispatcherCheckBehaviorPath(provider: string, level: DispatcherBehavior): string {
  const params = new URLSearchParams({ provider, level });
  return `/api/v1/dispatcher/setup/check-behavior?${params.toString()}`;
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
  return (
    isPlainRecord(value)
    && Array.isArray(value.agents)
    && value.agents.every(isRemoteConnectableAgent)
    && (value.truncated === undefined || typeof value.truncated === 'boolean')
  );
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
  if (value.truncated !== undefined && typeof value.truncated !== 'boolean') return false;
  return Array.isArray(value.teaching.agents) && value.teaching.agents.every(isTeachingAgent);
}

function isDispatcherBehaviorAuto(value: unknown): value is DispatcherBehaviorAuto {
  if (!isPlainRecord(value) || typeof value.ready !== 'boolean') return false;
  if (value.ready) return !('code' in value) || value.code === undefined;
  return (
    value.code === 'presets_off'
    || value.code === 'provider_unsupported'
    || value.code === 'no_valid_mapping'
  );
}

export function isRemoteDispatcherCheckBehaviorResponse(
  value: unknown,
  expectedProvider?: string,
  expectedLevel?: DispatcherBehavior,
): value is RemoteDispatcherCheckBehaviorResponse {
  if (!isPlainRecord(value)) return false;
  if (typeof value.provider !== 'string' || !isDispatcherBehavior(value.level)) return false;
  if (expectedProvider !== undefined && value.provider !== expectedProvider) return false;
  if (expectedLevel !== undefined && value.level !== expectedLevel) return false;
  return isDispatcherBehaviorAuto(value.auto);
}

function isRemoteDispatcherIdentity(value: unknown): value is RemoteDispatcherIdentity {
  if (!isPlainRecord(value)) return false;
  return (
    typeof value.name === 'string'
    && typeof value.color === 'string'
    && (value.emoji === null || typeof value.emoji === 'string')
    && typeof value.hasImageIcon === 'boolean'
  );
}

export function isRemoteDispatcherSetupStateResponse(value: unknown): value is RemoteDispatcherSetupStateResponse {
  if (!isPlainRecord(value) || !isPlainRecord(value.state)) return false;
  const s = value.state;
  if ('path' in s || 'chatPath' in s || 'config' in s) return false;
  if (typeof s.enabled !== 'boolean' || typeof s.savedOn !== 'boolean' || typeof s.classic !== 'boolean') return false;
  if (s.offReason !== null && s.offReason !== 'switch_off' && s.offReason !== 'experimental_off' && s.offReason !== 'classic_layout') return false;
  if (s.agentId !== null && typeof s.agentId !== 'string') return false;
  if (s.chatAgentId !== null && typeof s.chatAgentId !== 'string') return false;
  if (!isPlainRecord(s.behavior) || !isPlainRecord(s.models) || !isPlainRecord(s.personality) || !isPlainRecord(s.setup)) return false;
  if (!isSetupStatus(s.setup.status) || typeof s.setup.upgrade !== 'boolean') return false;
  if (s.identity !== null && !isRemoteDispatcherIdentity(s.identity)) return false;
  return true;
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

export interface RemoteDispatcherQueueLeadResponse {
  id: string;
}

export function isRemoteDispatcherTryPersonalityResponse(value: unknown): value is RemoteDispatcherTryPersonalityResponse {
  if (!isPlainRecord(value) || !isPlainRecord(value.result)) return false;
  if (value.result.ok === true) return typeof value.result.text === 'string';
  if (value.result.ok === false) return typeof value.result.error === 'string';
  return false;
}

function isLeadChoice(value: unknown): value is LeadChoice {
  if (!isPlainRecord(value)) return false;
  return (
    typeof value.machine === 'string'
    && typeof value.name === 'string'
    && typeof value.self === 'boolean'
    && typeof value.online === 'boolean'
    && (value.dispatcherOn === null || typeof value.dispatcherOn === 'boolean')
  );
}

function isLeadOutboxHeld(value: unknown): value is LeadOutboxHeld {
  if (!isPlainRecord(value)) return false;
  return (
    typeof value.id === 'string'
    && typeof value.machine === 'string'
    && typeof value.text === 'string'
    && typeof value.queuedAt === 'string'
  );
}

function isLeadOutboxState(value: unknown): value is LeadOutboxState {
  if (!isPlainRecord(value)) return false;
  return (
    typeof value.waiting === 'number'
    && (value.oldestAt === null || typeof value.oldestAt === 'string')
    && typeof value.expired === 'number'
    && (value.failed === null || typeof value.failed === 'string')
    && (value.held === undefined || (Array.isArray(value.held) && value.held.every(isLeadOutboxHeld)))
  );
}

export function isRemoteDispatcherLeadResponse(value: unknown): value is RemoteDispatcherLeadResponse {
  if (!isPlainRecord(value) || !isPlainRecord(value.lead)) return false;
  if (value.truncated !== undefined && typeof value.truncated !== 'boolean') return false;
  const l = value.lead;
  if (typeof l.available !== 'boolean' || typeof l.canChoose !== 'boolean') return false;
  if (l.role !== 'peer' && l.role !== 'lead' && l.role !== 'follower') return false;
  if (l.lead !== null && !isLeadChoice(l.lead)) return false;
  if (!Array.isArray(l.choices) || !l.choices.every(isLeadChoice)) return false;
  if (!Array.isArray(l.confirmedBy) || !l.confirmedBy.every((v) => typeof v === 'string')) return false;
  if (!Array.isArray(l.waitingOn) || !l.waitingOn.every((v) => typeof v === 'string')) return false;
  if (l.clearedFor !== null && typeof l.clearedFor !== 'string') return false;
  if (l.changedByName !== null && typeof l.changedByName !== 'string') return false;
  if (l.changedAt !== null && typeof l.changedAt !== 'string') return false;
  if (typeof l.following !== 'boolean' || typeof l.tookBack !== 'boolean') return false;
  if (l.leadLastSeen !== null && typeof l.leadLastSeen !== 'string') return false;
  if (!isLeadOutboxState(l.outbox)) return false;
  if (!isPlainRecord(l.localNews) || typeof l.localNews.count !== 'number' || typeof l.localNews.needsUser !== 'boolean') return false;
  return true;
}

export function isRemoteDispatcherQueueLeadResponse(value: unknown): value is RemoteDispatcherQueueLeadResponse {
  return isPlainRecord(value) && typeof value.id === 'string' && value.id.length > 0;
}
