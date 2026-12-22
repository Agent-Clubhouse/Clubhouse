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
import { parityCall, type ParityTransport } from './annex-parity-call';

export type AgentConfigParityTransport = ParityTransport;

const MAX_RESPONSE = AGENT_CONFIG_PARITY_LIMITS.maxResponseBytes + 1024;

export async function readRemoteMcpServers(
  request: AgentConfigParityTransport,
  machine: string,
  projectId: string,
  agentId: string,
): Promise<McpServerEntry[]> {
  if (!isSafeRemoteConfigId(projectId) || !isSafeRemoteConfigId(agentId)) {
    throw new Error('Invalid remote agent');
  }
  return (await parityCall(request, machine, {
    method: 'GET', path: remoteMcpServersPath(projectId, agentId), maxResponseBytes: MAX_RESPONSE,
    refused: 'the MCP server list read', result: 'MCP server list', accepts: (value) => isRemoteMcpServersResponse(value, projectId, agentId),
  })).servers;
}

export async function deleteRemoteSkill(
  request: AgentConfigParityTransport,
  machine: string,
  projectId: string,
  agentId: string,
  skillName: string,
): Promise<void> {
  if (!isSafeRemoteConfigId(projectId) || !isSafeRemoteConfigId(agentId)) {
    throw new Error('Invalid remote agent');
  }
  if (!isProviderSkillName(skillName)) {
    throw new Error('Invalid skill name');
  }
  await parityCall(request, machine, {
    method: 'DELETE', path: remoteDeleteSkillPath(projectId, agentId, skillName), maxResponseBytes: 16 * 1024,
    refused: 'deleting the skill', result: 'skill delete result', accepts: (value) => isRemoteDeleteSkillResponse(value, projectId, agentId, skillName),
  });
}

export async function readRemoteProjectConfigBreakdown(
  request: AgentConfigParityTransport,
  machine: string,
  projectId: string,
  knownPluginIds: readonly string[],
): Promise<ProjectConfigBreakdown> {
  if (!isSafeRemoteConfigId(projectId)) {
    throw new Error('Invalid remote project');
  }
  if (
    knownPluginIds.length > AGENT_CONFIG_PARITY_LIMITS.maxKnownPluginIds
    || knownPluginIds.some((id) => !isValidPluginId(id))
  ) {
    throw new Error('Invalid plugin id filter');
  }
  return (await parityCall(request, machine, {
    method: 'GET', path: remoteProjectConfigBreakdownPath(projectId, knownPluginIds), maxResponseBytes: MAX_RESPONSE,
    refused: 'the project config breakdown read', result: 'project config breakdown', accepts: (value) => isRemoteProjectConfigBreakdownResponse(value, projectId),
  })).breakdown;
}

export async function removeRemotePluginInjectionItem(
  request: AgentConfigParityTransport,
  machine: string,
  projectId: string,
  itemId: string,
  expectedValue: string,
): Promise<boolean> {
  if (!isSafeRemoteConfigId(projectId)) {
    throw new Error('Invalid remote project');
  }
  if (!isValidRemoteRemovalItemId(itemId)) {
    throw new Error('Invalid item id');
  }
  if (!isValidRemoteRemovalExpectedValue(expectedValue)) {
    throw new Error('Invalid expected item value');
  }
  return (await parityCall(request, machine, {
    method: 'POST', path: remoteRemovePluginInjectionPath(projectId), body: JSON.stringify({ itemId, expectedValue }), maxResponseBytes: 16 * 1024,
    refused: 'removing the project config item', result: 'item removal result', accepts: (value) => isRemoteRemovePluginInjectionResponse(value, projectId, itemId),
  })).removed;
}
