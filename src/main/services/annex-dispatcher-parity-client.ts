/**
 * Controller side of remote Dispatcher parity routes (#4663).
 *
 * Validates all IDs and payloads before calling transport and validates host
 * responses without echoing arbitrary host refusal bodies.
 */
import { cleanCardEdit, type AgentCardFields, type AgentCardView } from '../../shared/dispatcher-agent-card';
import { isDispatcherBehavior, type DispatcherBehavior, type DispatcherBehaviorAuto } from '../../shared/dispatcher-behavior';
import {
  cleanSetupInput,
  cleanTryItOutRequest,
  type DispatcherSetupInput,
  type DispatcherSetupStatus,
  type TryItOutRequest,
  type TryItOutResult,
} from '../../shared/dispatcher-setup';
import type { DispatcherTeaching } from '../../shared/dispatcher-teaching';
import {
  DISPATCHER_PARITY_LIMITS,
  isRemoteAgentCardResponse,
  isRemoteConnectableAgentsResponse,
  isRemoteDispatcherCheckBehaviorResponse,
  isRemoteDispatcherSetupStateResponse,
  isRemoteDispatcherTeachingResponse,
  isRemoteDispatcherTryPersonalityResponse,
  isSafeRemoteDispatcherId,
  REMOTE_DISPATCHER_CONNECTABLE_AGENTS_PATH,
  REMOTE_DISPATCHER_SETUP_COMPLETE_PATH,
  REMOTE_DISPATCHER_SETUP_STATUS_PATH,
  REMOTE_DISPATCHER_TEACHING_PATH,
  REMOTE_DISPATCHER_TRY_PERSONALITY_PATH,
  remoteDispatcherAgentCardPath,
  remoteDispatcherCheckBehaviorPath,
  type RemoteConnectableAgent,
  type RemoteDispatcherSetupState,
} from '../../shared/remote-dispatcher-parity';
import { TRY_IT_OUT_TIMEOUT_MS } from './dispatcher/dispatcher-setup';
import { parityCall, type ParityTransport, type ParityRefusal } from './annex-parity-call';

export type DispatcherParityTransport = ParityTransport;

const MAX_RESPONSE = DISPATCHER_PARITY_LIMITS.maxResponseBytes + 1024;

function explain({ status, error, committed }: ParityRefusal): string | undefined {
  if (status === 400 && error === 'card_contains_redacted_placeholder') return 'Cannot save an agent card containing a redacted secret placeholder.';
  if (status !== 409) return undefined;
  if (committed === true) return 'dispatcher_parity_committed_connection_changed';
  return error === 'agent_cards_unavailable' ? "Agent descriptions aren't available yet." : undefined;
}

export async function listRemoteConnectableAgents(
  request: DispatcherParityTransport,
  machine: string,
): Promise<RemoteConnectableAgent[]> {
  return (await parityCall(request, machine, {
    method: 'GET', path: REMOTE_DISPATCHER_CONNECTABLE_AGENTS_PATH, maxResponseBytes: MAX_RESPONSE,
    refused: 'listing connectable agents', result: 'connectable agents', accepts: isRemoteConnectableAgentsResponse,
  })).agents;
}

export async function readRemoteAgentCard(
  request: DispatcherParityTransport,
  machine: string,
  agentId: string,
): Promise<AgentCardView | null> {
  if (!isSafeRemoteDispatcherId(agentId)) throw new Error('Invalid remote agent');
  return (await parityCall(request, machine, {
    method: 'GET', path: remoteDispatcherAgentCardPath(agentId), maxResponseBytes: MAX_RESPONSE,
    refused: 'reading the agent card', result: 'agent card', accepts: (value) => isRemoteAgentCardResponse(value, agentId),
  })).view;
}

export async function saveRemoteAgentCard(
  request: DispatcherParityTransport,
  machine: string,
  agentId: string,
  fields: Partial<AgentCardFields>,
): Promise<AgentCardView> {
  if (!isSafeRemoteDispatcherId(agentId)) throw new Error('Invalid remote agent');
  const cleaned = cleanCardEdit(fields);
  const parsed = await parityCall(request, machine, {
    method: 'PATCH', path: remoteDispatcherAgentCardPath(agentId), body: JSON.stringify(cleaned), maxResponseBytes: MAX_RESPONSE,
    refused: 'saving the agent card', result: 'saved agent card', accepts: (value) => isRemoteAgentCardResponse(value, agentId), explain,
  });
  if (parsed.view === null) throw new Error('Invalid saved agent card from the other computer');
  return parsed.view;
}

export async function readRemoteDispatcherTeaching(
  request: DispatcherParityTransport,
  machine: string,
): Promise<DispatcherTeaching> {
  return (await parityCall(request, machine, {
    method: 'GET', path: REMOTE_DISPATCHER_TEACHING_PATH, maxResponseBytes: MAX_RESPONSE,
    refused: 'reading Dispatcher teaching', result: 'Dispatcher teaching', accepts: isRemoteDispatcherTeachingResponse,
  })).teaching;
}

export async function checkRemoteDispatcherBehavior(
  request: DispatcherParityTransport,
  machine: string,
  provider: string,
  level: DispatcherBehavior,
): Promise<DispatcherBehaviorAuto> {
  if (!isSafeRemoteDispatcherId(provider)) throw new Error('Invalid provider');
  if (!isDispatcherBehavior(level)) throw new Error('Invalid Behavior');
  return (await parityCall(request, machine, {
    method: 'GET', path: remoteDispatcherCheckBehaviorPath(provider, level), maxResponseBytes: MAX_RESPONSE,
    refused: 'checking Dispatcher behavior', result: 'Dispatcher behavior check', accepts: (value) => isRemoteDispatcherCheckBehaviorResponse(value, provider, level),
  })).auto;
}

export async function setRemoteDispatcherSetupStatus(
  request: DispatcherParityTransport,
  machine: string,
  status: Exclude<DispatcherSetupStatus, 'pending'>,
): Promise<RemoteDispatcherSetupState> {
  if (status !== 'later' && status !== 'done') throw new Error('Invalid setup status');
  return (await parityCall(request, machine, {
    method: 'POST', path: REMOTE_DISPATCHER_SETUP_STATUS_PATH, body: JSON.stringify({ status }), maxResponseBytes: MAX_RESPONSE,
    refused: 'updating Dispatcher setup status', result: 'Dispatcher setup state', accepts: isRemoteDispatcherSetupStateResponse, explain,
  })).state;
}

export async function completeRemoteDispatcherSetup(
  request: DispatcherParityTransport,
  machine: string,
  input: DispatcherSetupInput,
): Promise<RemoteDispatcherSetupState> {
  const cleaned = cleanSetupInput(input);
  if (!isSafeRemoteDispatcherId(cleaned.provider)) throw new Error('Invalid provider');
  return (await parityCall(request, machine, {
    method: 'POST', path: REMOTE_DISPATCHER_SETUP_COMPLETE_PATH, body: JSON.stringify(cleaned), timeoutMs: 30_000, maxResponseBytes: MAX_RESPONSE,
    refused: 'completing Dispatcher setup', result: 'Dispatcher setup state', accepts: isRemoteDispatcherSetupStateResponse, explain,
  })).state;
}

export async function tryRemoteDispatcherPersonality(
  request: DispatcherParityTransport,
  machine: string,
  req: TryItOutRequest,
): Promise<TryItOutResult> {
  const cleaned = cleanTryItOutRequest(req);
  if (!isSafeRemoteDispatcherId(cleaned.provider)) throw new Error('Invalid provider');
  return (await parityCall(request, machine, {
    method: 'POST', path: REMOTE_DISPATCHER_TRY_PERSONALITY_PATH, body: JSON.stringify(cleaned), timeoutMs: TRY_IT_OUT_TIMEOUT_MS + 10_000, maxResponseBytes: MAX_RESPONSE,
    refused: 'trying Dispatcher personality', result: 'Dispatcher try-personality result', accepts: isRemoteDispatcherTryPersonalityResponse,
  })).result;
}
