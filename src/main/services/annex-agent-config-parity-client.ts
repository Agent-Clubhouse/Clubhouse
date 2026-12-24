/**
 * Controller side of PR 2 remote parity routes (#4667):
 * - readRemoteMcpServers
 * - readRemoteProjectConfigBreakdown
 *
 * Validates all IDs and skill/template names before calling transport and
 * never echoes raw host refusal bodies.
 */
import { isValidPluginId } from '../../shared/manifest-validator';
import {
  AGENT_CONFIG_PARITY_LIMITS,
  isRemoteMcpServersResponse,
  isRemoteProjectConfigBreakdownResponse,
  isSafeRemoteConfigId,
  remoteMcpServersPath,
  remoteProjectConfigBreakdownPath,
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
