/**
 * Controller side of GET/PATCH /api/v1/projects/:id/agents/:id/durable-config (#4667).
 *
 * Reads and partially updates a remote durable agent's saved record over the
 * paired host connection. Never echoes raw host refusal bodies.
 */
import {
  DURABLE_CONFIG_LIMITS,
  durableConfigPath,
  isRemoteDurableConfigResponse,
  isSafeRemoteConfigId,
  type RemoteDurableConfigPatch,
} from '../../shared/remote-durable-config';
import type { DurableAgentConfig } from '../../shared/types';

export interface DurableConfigRequest {
  method: 'GET' | 'PATCH';
  path: string;
  body?: string;
  headers?: Record<string, string>;
  timeoutMs: number;
  maxResponseBytes: number;
}

export type DurableConfigTransport = (
  machine: string,
  input: DurableConfigRequest,
) => Promise<{ status: number; body: Buffer }>;

const MAX_RESPONSE = DURABLE_CONFIG_LIMITS.maxResponseBytes + 1024;

function assertTarget(machine: string, projectId: string, agentId: string): void {
  if (!machine || machine.length > 256 || /[\0\r\n]/.test(machine) || !isSafeRemoteConfigId(projectId) || !isSafeRemoteConfigId(agentId)) {
    throw new Error('Invalid remote agent');
  }
}

function parseResponse(body: Buffer, projectId: string, agentId: string): DurableAgentConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString('utf8'));
  } catch {
    throw new Error('Invalid durable configuration from the other computer');
  }
  if (!isRemoteDurableConfigResponse(parsed, projectId, agentId)) {
    throw new Error('Invalid durable configuration from the other computer');
  }
  return parsed.config;
}

export async function readRemoteDurableConfig(
  request: DurableConfigTransport,
  machine: string,
  projectId: string,
  agentId: string,
  forLaunch = false,
): Promise<DurableAgentConfig | null> {
  assertTarget(machine, projectId, agentId);
  const response = await request(machine, {
    method: 'GET',
    path: durableConfigPath(projectId, agentId, forLaunch),
    timeoutMs: 15_000,
    maxResponseBytes: MAX_RESPONSE,
  });
  if (response.status === 404) return null;
  if (response.status === 413) throw new Error('This agent configuration is too large to read from another computer');
  if (response.status !== 200 || response.body.byteLength > MAX_RESPONSE) {
    throw new Error(`The other computer refused the durable configuration read (HTTP ${response.status})`);
  }
  return parseResponse(response.body, projectId, agentId);
}

export async function updateRemoteDurableConfig(
  request: DurableConfigTransport,
  machine: string,
  projectId: string,
  agentId: string,
  patch: RemoteDurableConfigPatch,
): Promise<DurableAgentConfig> {
  assertTarget(machine, projectId, agentId);
  const body = JSON.stringify(patch);
  if (Buffer.byteLength(body) > DURABLE_CONFIG_LIMITS.maxBodyBytes) {
    throw new Error('Durable configuration update is too large');
  }
  const response = await request(machine, {
    method: 'PATCH',
    path: durableConfigPath(projectId, agentId),
    body,
    headers: { 'content-type': 'application/json' },
    timeoutMs: 15_000,
    maxResponseBytes: MAX_RESPONSE,
  });
  if (response.status !== 200 || response.body.byteLength > MAX_RESPONSE) {
    throw new Error(`The other computer refused the durable configuration update (HTTP ${response.status})`);
  }
  return parseResponse(response.body, projectId, agentId);
}
