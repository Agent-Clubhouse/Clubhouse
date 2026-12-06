/**
 * Controller side of remote Dispatcher parity routes (#4663).
 *
 * Validates all IDs and payloads before calling transport and validates host
 * responses without echoing arbitrary host refusal bodies.
 */
import { cleanCardEdit, type AgentCardFields, type AgentCardView } from '../../shared/dispatcher-agent-card';
import { isDispatcherBehavior, type DispatcherBehavior, type DispatcherBehaviorAuto } from '../../shared/dispatcher-behavior';
import type { DispatcherLeadState } from '../../shared/dispatcher-lead';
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
  isRemoteDispatcherLeadResponse,
  isRemoteDispatcherQueueLeadResponse,
  isRemoteDispatcherSetupStateResponse,
  isRemoteDispatcherTeachingResponse,
  isRemoteDispatcherTryPersonalityResponse,
  isSafeRemoteDispatcherId,
  isSafeRemoteDispatcherMachineId,
  REMOTE_DISPATCHER_CONNECTABLE_AGENTS_PATH,
  REMOTE_DISPATCHER_LEAD_FOLLOW_AGAIN_PATH,
  REMOTE_DISPATCHER_LEAD_OUTBOX_PATH,
  REMOTE_DISPATCHER_LEAD_PATH,
  REMOTE_DISPATCHER_LEAD_TAKE_BACK_PATH,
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

export interface DispatcherParityRequest {
  method: 'GET' | 'POST' | 'PATCH';
  path: string;
  body?: string;
  headers?: Record<string, string>;
  timeoutMs: number;
  maxResponseBytes: number;
}

export type DispatcherParityTransport = (
  machine: string,
  input: DispatcherParityRequest,
) => Promise<{ status: number; body: Buffer }>;

const MAX_RESPONSE = DISPATCHER_PARITY_LIMITS.maxResponseBytes + 1024;

function assertMachine(machine: string): void {
  if (!machine || machine.length > 256 || /[\0\r\n]/.test(machine)) {
    throw new Error('Invalid remote host');
  }
}

function parseJson(body: Buffer, label: string): unknown {
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    throw new Error(`Invalid ${label} from the other computer`);
  }
}

function throwWriteRefusal(response: { status: number; body: Buffer }, defaultMessage: string): never {
  if ((response.status === 400 || response.status === 409) && response.body.byteLength <= MAX_RESPONSE) {
    let parsed: { error?: unknown; committed?: unknown } | null = null;
    try {
      const raw: unknown = JSON.parse(response.body.toString('utf8'));
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        parsed = raw as { error?: unknown; committed?: unknown };
      }
    } catch {
      // telemetry-exempt: malformed refusal body falls back to generic status error
    }
    if (response.status === 400 && parsed?.error === 'card_contains_redacted_placeholder') {
      throw new Error('Cannot save an agent card containing a redacted secret placeholder.');
    }
    if (response.status === 409 && parsed?.committed === true) {
      throw new Error('dispatcher_parity_committed_connection_changed');
    }
    if (response.status === 409 && parsed?.error === 'agent_cards_unavailable') {
      throw new Error("Agent descriptions aren't available yet.");
    }
  }
  throw new Error(`${defaultMessage} (HTTP ${response.status})`);
}

export async function listRemoteConnectableAgents(
  request: DispatcherParityTransport,
  machine: string,
): Promise<RemoteConnectableAgent[]> {
  assertMachine(machine);
  const response = await request(machine, {
    method: 'GET',
    path: REMOTE_DISPATCHER_CONNECTABLE_AGENTS_PATH,
    timeoutMs: 15_000,
    maxResponseBytes: MAX_RESPONSE,
  });
  if (response.status !== 200 || response.body.byteLength > MAX_RESPONSE) {
    throw new Error(`The other computer refused listing connectable agents (HTTP ${response.status})`);
  }
  const parsed = parseJson(response.body, 'connectable agents');
  if (!isRemoteConnectableAgentsResponse(parsed)) {
    throw new Error('Invalid connectable agents from the other computer');
  }
  return parsed.agents;
}

export async function readRemoteAgentCard(
  request: DispatcherParityTransport,
  machine: string,
  agentId: string,
): Promise<AgentCardView | null> {
  assertMachine(machine);
  if (!isSafeRemoteDispatcherId(agentId)) throw new Error('Invalid remote agent');
  const response = await request(machine, {
    method: 'GET',
    path: remoteDispatcherAgentCardPath(agentId),
    timeoutMs: 15_000,
    maxResponseBytes: MAX_RESPONSE,
  });
  if (response.status !== 200 || response.body.byteLength > MAX_RESPONSE) {
    throw new Error(`The other computer refused reading the agent card (HTTP ${response.status})`);
  }
  const parsed = parseJson(response.body, 'agent card');
  if (!isRemoteAgentCardResponse(parsed, agentId)) {
    throw new Error('Invalid agent card from the other computer');
  }
  return parsed.view;
}

export async function saveRemoteAgentCard(
  request: DispatcherParityTransport,
  machine: string,
  agentId: string,
  fields: Partial<AgentCardFields>,
): Promise<AgentCardView> {
  assertMachine(machine);
  if (!isSafeRemoteDispatcherId(agentId)) throw new Error('Invalid remote agent');
  const cleaned = cleanCardEdit(fields);
  const response = await request(machine, {
    method: 'PATCH',
    path: remoteDispatcherAgentCardPath(agentId),
    body: JSON.stringify(cleaned),
    headers: { 'content-type': 'application/json' },
    timeoutMs: 15_000,
    maxResponseBytes: MAX_RESPONSE,
  });
  if (response.status !== 200 || response.body.byteLength > MAX_RESPONSE) {
    throwWriteRefusal(response, 'The other computer refused saving the agent card');
  }
  const parsed = parseJson(response.body, 'saved agent card');
  if (!isRemoteAgentCardResponse(parsed, agentId) || parsed.view === null) {
    throw new Error('Invalid saved agent card from the other computer');
  }
  return parsed.view;
}

export async function readRemoteDispatcherTeaching(
  request: DispatcherParityTransport,
  machine: string,
): Promise<DispatcherTeaching> {
  assertMachine(machine);
  const response = await request(machine, {
    method: 'GET',
    path: REMOTE_DISPATCHER_TEACHING_PATH,
    timeoutMs: 15_000,
    maxResponseBytes: MAX_RESPONSE,
  });
  if (response.status !== 200 || response.body.byteLength > MAX_RESPONSE) {
    throw new Error(`The other computer refused reading Dispatcher teaching (HTTP ${response.status})`);
  }
  const parsed = parseJson(response.body, 'Dispatcher teaching');
  if (!isRemoteDispatcherTeachingResponse(parsed)) {
    throw new Error('Invalid Dispatcher teaching from the other computer');
  }
  return parsed.teaching;
}

export async function checkRemoteDispatcherBehavior(
  request: DispatcherParityTransport,
  machine: string,
  provider: string,
  level: DispatcherBehavior,
): Promise<DispatcherBehaviorAuto> {
  assertMachine(machine);
  if (!isSafeRemoteDispatcherId(provider)) throw new Error('Invalid provider');
  if (!isDispatcherBehavior(level)) throw new Error('Invalid Behavior');
  const response = await request(machine, {
    method: 'GET',
    path: remoteDispatcherCheckBehaviorPath(provider, level),
    timeoutMs: 15_000,
    maxResponseBytes: MAX_RESPONSE,
  });
  if (response.status !== 200 || response.body.byteLength > MAX_RESPONSE) {
    throw new Error(`The other computer refused checking Dispatcher behavior (HTTP ${response.status})`);
  }
  const parsed = parseJson(response.body, 'Dispatcher behavior check');
  if (!isRemoteDispatcherCheckBehaviorResponse(parsed, provider, level)) {
    throw new Error('Invalid Dispatcher behavior check from the other computer');
  }
  return parsed.auto;
}

export async function setRemoteDispatcherSetupStatus(
  request: DispatcherParityTransport,
  machine: string,
  status: Exclude<DispatcherSetupStatus, 'pending'>,
): Promise<RemoteDispatcherSetupState> {
  assertMachine(machine);
  if (status !== 'later' && status !== 'done') throw new Error('Invalid setup status');
  const response = await request(machine, {
    method: 'POST',
    path: REMOTE_DISPATCHER_SETUP_STATUS_PATH,
    body: JSON.stringify({ status }),
    headers: { 'content-type': 'application/json' },
    timeoutMs: 15_000,
    maxResponseBytes: MAX_RESPONSE,
  });
  if (response.status !== 200 || response.body.byteLength > MAX_RESPONSE) {
    throwWriteRefusal(response, 'The other computer refused updating Dispatcher setup status');
  }
  const parsed = parseJson(response.body, 'Dispatcher setup state');
  if (!isRemoteDispatcherSetupStateResponse(parsed)) {
    throw new Error('Invalid Dispatcher setup state from the other computer');
  }
  return parsed.state;
}

export async function completeRemoteDispatcherSetup(
  request: DispatcherParityTransport,
  machine: string,
  input: DispatcherSetupInput,
): Promise<RemoteDispatcherSetupState> {
  assertMachine(machine);
  const cleaned = cleanSetupInput(input);
  if (!isSafeRemoteDispatcherId(cleaned.provider)) throw new Error('Invalid provider');
  const response = await request(machine, {
    method: 'POST',
    path: REMOTE_DISPATCHER_SETUP_COMPLETE_PATH,
    body: JSON.stringify(cleaned),
    headers: { 'content-type': 'application/json' },
    timeoutMs: 30_000,
    maxResponseBytes: MAX_RESPONSE,
  });
  if (response.status !== 200 || response.body.byteLength > MAX_RESPONSE) {
    throwWriteRefusal(response, 'The other computer refused completing Dispatcher setup');
  }
  const parsed = parseJson(response.body, 'Dispatcher setup state');
  if (!isRemoteDispatcherSetupStateResponse(parsed)) {
    throw new Error('Invalid Dispatcher setup state from the other computer');
  }
  return parsed.state;
}

export async function tryRemoteDispatcherPersonality(
  request: DispatcherParityTransport,
  machine: string,
  req: TryItOutRequest,
): Promise<TryItOutResult> {
  assertMachine(machine);
  const cleaned = cleanTryItOutRequest(req);
  if (!isSafeRemoteDispatcherId(cleaned.provider)) throw new Error('Invalid provider');
  const response = await request(machine, {
    method: 'POST',
    path: REMOTE_DISPATCHER_TRY_PERSONALITY_PATH,
    body: JSON.stringify(cleaned),
    headers: { 'content-type': 'application/json' },
    timeoutMs: TRY_IT_OUT_TIMEOUT_MS + 10_000,
    maxResponseBytes: MAX_RESPONSE,
  });
  if (response.status !== 200 || response.body.byteLength > MAX_RESPONSE) {
    throw new Error(`The other computer refused trying Dispatcher personality (HTTP ${response.status})`);
  }
  const parsed = parseJson(response.body, 'Dispatcher try-personality result');
  if (!isRemoteDispatcherTryPersonalityResponse(parsed)) {
    throw new Error('Invalid Dispatcher try-personality result from the other computer');
  }
  return parsed.result;
}

export async function readRemoteDispatcherLead(
  request: DispatcherParityTransport,
  machine: string,
): Promise<DispatcherLeadState> {
  assertMachine(machine);
  const response = await request(machine, {
    method: 'GET',
    path: REMOTE_DISPATCHER_LEAD_PATH,
    timeoutMs: 15_000,
    maxResponseBytes: MAX_RESPONSE,
  });
  if (response.status !== 200 || response.body.byteLength > MAX_RESPONSE) {
    throw new Error(`The other computer refused reading Dispatcher lead state (HTTP ${response.status})`);
  }
  const parsed = parseJson(response.body, 'Dispatcher lead state');
  if (!isRemoteDispatcherLeadResponse(parsed)) {
    throw new Error('Invalid Dispatcher lead state from the other computer');
  }
  return parsed.lead;
}

export async function setRemoteDispatcherLead(
  request: DispatcherParityTransport,
  machine: string,
  leadMachine: string | null,
): Promise<DispatcherLeadState> {
  assertMachine(machine);
  if (leadMachine !== null && !isSafeRemoteDispatcherMachineId(leadMachine)) {
    throw new Error('Invalid lead machine');
  }
  const response = await request(machine, {
    method: 'POST',
    path: REMOTE_DISPATCHER_LEAD_PATH,
    body: JSON.stringify({ machine: leadMachine }),
    headers: { 'content-type': 'application/json' },
    timeoutMs: 15_000,
    maxResponseBytes: MAX_RESPONSE,
  });
  if (response.status !== 200 || response.body.byteLength > MAX_RESPONSE) {
    throwWriteRefusal(response, 'The other computer refused changing the lead Dispatcher');
  }
  const parsed = parseJson(response.body, 'Dispatcher lead state');
  if (!isRemoteDispatcherLeadResponse(parsed)) {
    throw new Error('Invalid Dispatcher lead state from the other computer');
  }
  return parsed.lead;
}

export async function takeBackRemoteDispatcherFromLead(
  request: DispatcherParityTransport,
  machine: string,
): Promise<DispatcherLeadState> {
  assertMachine(machine);
  const response = await request(machine, {
    method: 'POST',
    path: REMOTE_DISPATCHER_LEAD_TAKE_BACK_PATH,
    body: '{}',
    headers: { 'content-type': 'application/json' },
    timeoutMs: 15_000,
    maxResponseBytes: MAX_RESPONSE,
  });
  if (response.status !== 200 || response.body.byteLength > MAX_RESPONSE) {
    throwWriteRefusal(response, 'The other computer refused taking back its Dispatcher');
  }
  const parsed = parseJson(response.body, 'Dispatcher lead state');
  if (!isRemoteDispatcherLeadResponse(parsed)) {
    throw new Error('Invalid Dispatcher lead state from the other computer');
  }
  return parsed.lead;
}

export async function followRemoteDispatcherLeadAgain(
  request: DispatcherParityTransport,
  machine: string,
): Promise<DispatcherLeadState> {
  assertMachine(machine);
  const response = await request(machine, {
    method: 'POST',
    path: REMOTE_DISPATCHER_LEAD_FOLLOW_AGAIN_PATH,
    body: '{}',
    headers: { 'content-type': 'application/json' },
    timeoutMs: 15_000,
    maxResponseBytes: MAX_RESPONSE,
  });
  if (response.status !== 200 || response.body.byteLength > MAX_RESPONSE) {
    throwWriteRefusal(response, 'The other computer refused following the lead Dispatcher again');
  }
  const parsed = parseJson(response.body, 'Dispatcher lead state');
  if (!isRemoteDispatcherLeadResponse(parsed)) {
    throw new Error('Invalid Dispatcher lead state from the other computer');
  }
  return parsed.lead;
}

export async function queueRemoteMessageForLead(
  request: DispatcherParityTransport,
  machine: string,
  text: string,
): Promise<{ id: string }> {
  assertMachine(machine);
  if (typeof text !== 'string' || !text.trim() || text.length > 64_000) {
    throw new Error('Invalid message text');
  }
  const response = await request(machine, {
    method: 'POST',
    path: REMOTE_DISPATCHER_LEAD_OUTBOX_PATH,
    body: JSON.stringify({ text }),
    headers: { 'content-type': 'application/json' },
    timeoutMs: 15_000,
    maxResponseBytes: MAX_RESPONSE,
  });
  if (response.status !== 200 || response.body.byteLength > MAX_RESPONSE) {
    throwWriteRefusal(response, 'The other computer refused queuing the message for the lead Dispatcher');
  }
  const parsed = parseJson(response.body, 'queued lead message');
  if (!isRemoteDispatcherQueueLeadResponse(parsed)) {
    throw new Error('Invalid queued lead message response from the other computer');
  }
  return parsed;
}
