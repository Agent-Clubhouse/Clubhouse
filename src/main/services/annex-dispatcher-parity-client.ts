/**
 * Controller side of remote Dispatcher parity routes (#4663).
 *
 * Validates all IDs and payloads before calling transport and validates host
 * responses without echoing arbitrary host refusal bodies.
 */
import { cleanCardEdit, type AgentCardFields, type AgentCardView } from '../../shared/dispatcher-agent-card';
import type { DispatcherTeaching } from '../../shared/dispatcher-teaching';
import {
  DISPATCHER_PARITY_LIMITS,
  isRemoteAgentCardResponse,
  isRemoteConnectableAgentsResponse,
  isRemoteDispatcherTeachingResponse,
  isSafeRemoteDispatcherId,
  REMOTE_DISPATCHER_CONNECTABLE_AGENTS_PATH,
  REMOTE_DISPATCHER_TEACHING_PATH,
  remoteDispatcherAgentCardPath,
  type RemoteConnectableAgent,
} from '../../shared/remote-dispatcher-parity';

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
  if (response.status === 409 && response.body.byteLength <= MAX_RESPONSE) {
    let parsed: { error?: unknown; committed?: unknown } | null = null;
    try {
      const raw: unknown = JSON.parse(response.body.toString('utf8'));
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        parsed = raw as { error?: unknown; committed?: unknown };
      }
    } catch {
      // telemetry-exempt: malformed refusal body falls back to generic status error
    }
    if (parsed?.committed === true) {
      throw new Error('dispatcher_parity_committed_connection_changed');
    }
    if (parsed?.error === 'agent_cards_unavailable') {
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
