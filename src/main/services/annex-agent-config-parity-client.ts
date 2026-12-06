/**
 * Controller side of PR 2 remote parity routes (#4667):
 * - readRemoteMcpServers
 * - deleteRemoteSkill
 * - readRemoteProjectConfigBreakdown
 * - removeRemotePluginInjectionItem
 *
 * Validates all IDs and skill/template names before calling transport and
 * never echoes raw host refusal bodies.
 */
import { isValidPluginId } from '../../shared/manifest-validator';
import {
  AGENT_CONFIG_PARITY_LIMITS,
  isProviderSkillName,
  isRemoteDeleteSkillResponse,
  isRemoteMcpServersResponse,
  isRemoteProjectConfigBreakdownResponse,
  isRemoteRemovePluginInjectionResponse,
  isSafeRemoteConfigId,
  isValidRemoteRemovalExpectedValue,
  isValidRemoteRemovalItemId,
  remoteDeleteSkillPath,
  remoteMcpServersPath,
  remoteProjectConfigBreakdownPath,
  remoteRemovePluginInjectionPath,
} from '../../shared/remote-agent-config-parity';
import type { McpServerEntry, ProjectConfigBreakdown } from '../../shared/types';

export interface AgentConfigParityRequest {
  method: 'GET' | 'POST' | 'DELETE';
  path: string;
  body?: string;
  headers?: Record<string, string>;
  timeoutMs: number;
  maxResponseBytes: number;
}

export type AgentConfigParityTransport = (
  machine: string,
  input: AgentConfigParityRequest,
) => Promise<{ status: number; body: Buffer }>;

const MAX_RESPONSE = AGENT_CONFIG_PARITY_LIMITS.maxResponseBytes + 1024;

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

export async function readRemoteMcpServers(
  request: AgentConfigParityTransport,
  machine: string,
  projectId: string,
  agentId: string,
): Promise<McpServerEntry[]> {
  assertMachine(machine);
  if (!isSafeRemoteConfigId(projectId) || !isSafeRemoteConfigId(agentId)) {
    throw new Error('Invalid remote agent');
  }
  const response = await request(machine, {
    method: 'GET',
    path: remoteMcpServersPath(projectId, agentId),
    timeoutMs: 15_000,
    maxResponseBytes: MAX_RESPONSE,
  });
  if (response.status !== 200 || response.body.byteLength > MAX_RESPONSE) {
    throw new Error(`The other computer refused the MCP server list read (HTTP ${response.status})`);
  }
  const parsed = parseJson(response.body, 'MCP server list');
  if (!isRemoteMcpServersResponse(parsed, projectId, agentId)) {
    throw new Error('Invalid MCP server list from the other computer');
  }
  return parsed.servers;
}

export async function deleteRemoteSkill(
  request: AgentConfigParityTransport,
  machine: string,
  projectId: string,
  agentId: string,
  skillName: string,
): Promise<void> {
  assertMachine(machine);
  if (!isSafeRemoteConfigId(projectId) || !isSafeRemoteConfigId(agentId)) {
    throw new Error('Invalid remote agent');
  }
  if (!isProviderSkillName(skillName)) {
    throw new Error('Invalid skill name');
  }
  const response = await request(machine, {
    method: 'DELETE',
    path: remoteDeleteSkillPath(projectId, agentId, skillName),
    timeoutMs: 15_000,
    maxResponseBytes: 16 * 1024,
  });
  if (response.status !== 200 || response.body.byteLength > 16 * 1024) {
    throw new Error(`The other computer refused deleting the skill (HTTP ${response.status})`);
  }
  const parsed = parseJson(response.body, 'skill delete result');
  if (!isRemoteDeleteSkillResponse(parsed, projectId, agentId, skillName)) {
    throw new Error('Invalid skill delete result from the other computer');
  }
}

export async function readRemoteProjectConfigBreakdown(
  request: AgentConfigParityTransport,
  machine: string,
  projectId: string,
  knownPluginIds: readonly string[],
): Promise<ProjectConfigBreakdown> {
  assertMachine(machine);
  if (!isSafeRemoteConfigId(projectId)) {
    throw new Error('Invalid remote project');
  }
  if (
    knownPluginIds.length > AGENT_CONFIG_PARITY_LIMITS.maxKnownPluginIds
    || knownPluginIds.some((id) => !isValidPluginId(id))
  ) {
    throw new Error('Invalid plugin id filter');
  }
  const response = await request(machine, {
    method: 'GET',
    path: remoteProjectConfigBreakdownPath(projectId, knownPluginIds),
    timeoutMs: 15_000,
    maxResponseBytes: MAX_RESPONSE,
  });
  if (response.status !== 200 || response.body.byteLength > MAX_RESPONSE) {
    throw new Error(`The other computer refused the project config breakdown read (HTTP ${response.status})`);
  }
  const parsed = parseJson(response.body, 'project config breakdown');
  if (!isRemoteProjectConfigBreakdownResponse(parsed, projectId)) {
    throw new Error('Invalid project config breakdown from the other computer');
  }
  return parsed.breakdown;
}

export async function removeRemotePluginInjectionItem(
  request: AgentConfigParityTransport,
  machine: string,
  projectId: string,
  itemId: string,
  expectedValue: string,
): Promise<boolean> {
  assertMachine(machine);
  if (!isSafeRemoteConfigId(projectId)) {
    throw new Error('Invalid remote project');
  }
  if (!isValidRemoteRemovalItemId(itemId)) {
    throw new Error('Invalid item id');
  }
  if (!isValidRemoteRemovalExpectedValue(expectedValue)) {
    throw new Error('Invalid expected item value');
  }
  const response = await request(machine, {
    method: 'POST',
    path: remoteRemovePluginInjectionPath(projectId),
    body: JSON.stringify({ itemId, expectedValue }),
    headers: { 'content-type': 'application/json' },
    timeoutMs: 15_000,
    maxResponseBytes: 16 * 1024,
  });
  if (response.status !== 200 || response.body.byteLength > 16 * 1024) {
    throw new Error(`The other computer refused removing the project config item (HTTP ${response.status})`);
  }
  const parsed = parseJson(response.body, 'item removal result');
  if (!isRemoteRemovePluginInjectionResponse(parsed, projectId, itemId)) {
    throw new Error('Invalid item removal result from the other computer');
  }
  return parsed.removed;
}
