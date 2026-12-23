import { isValidPluginId } from './manifest-validator';
import { isProviderSkillName } from './remote-agent-provider-skills';
import { isSafeRemoteConfigId } from './remote-durable-config';
import type { McpServerEntry, ProjectConfigBreakdown, ProvenancedConfigItem } from './types';
import { isRecord } from './records';
import { either, isString, listOf, oneOf, openRecord, optional, type Check, type Checked } from './shapes';

export const AGENT_CONFIG_PARITY_LIMITS = {
  maxResponseBytes: 512 * 1024,
  maxKnownPluginIds: 200,
} as const;

const isTextByName = (v: unknown): v is Record<string, string> => isRecord(v) && Object.values(v).every(isString);
const isMcpServerEntry: Check<McpServerEntry> = openRecord({
  name: isString, command: isString, scope: oneOf('project'), args: optional(listOf(isString)), env: optional(isTextByName),
});
const isMcpServers = openRecord({ version: oneOf(1), projectId: isString, agentId: isString, servers: listOf(isMcpServerEntry) });
export type RemoteMcpServersResponse = Checked<typeof isMcpServers>;

export interface RemoteDeleteSkillResponse {
  version: 1;
  projectId: string;
  agentId: string;
  skillName: string;
  deleted: true;
}

const isItems = listOf<ProvenancedConfigItem>(openRecord({
  id: isString, label: isString, value: isString,
  provenance: either(openRecord({ source: oneOf('user', 'built-in') }), openRecord({ source: oneOf('plugin'), pluginId: isString })),
}));
const isBreakdown: Check<ProjectConfigBreakdown> = openRecord({
  userInstructions: isString, pluginInstructionBlocks: isItems, allowRules: isItems, denyRules: isItems,
  skills: isItems, agentTemplates: isItems, mcpServers: isItems, orphanedPluginIds: listOf(isString),
});
const isBreakdownAnswer = openRecord({ version: oneOf(1), projectId: isString, breakdown: isBreakdown });
export type RemoteProjectConfigBreakdownResponse = Checked<typeof isBreakdownAnswer>;

export function remoteMcpServersPath(projectId: string, agentId: string): string {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/agents/${encodeURIComponent(agentId)}/mcp-servers`;
}

export function remoteProjectConfigBreakdownPath(projectId: string, knownPluginIds: readonly string[]): string {
  const base = `/api/v1/projects/${encodeURIComponent(projectId)}/config-breakdown`;
  if (knownPluginIds.length === 0) return base;
  const params = new URLSearchParams();
  for (const id of knownPluginIds) params.append('knownPluginId', id);
  return `${base}?${params.toString()}`;
}

export function isRemoteMcpServersResponse(value: unknown, projectId: string, agentId: string): value is RemoteMcpServersResponse {
  return isMcpServers(value) && value.projectId === projectId && value.agentId === agentId;
}

export function isRemoteProjectConfigBreakdownResponse(value: unknown, projectId: string): value is RemoteProjectConfigBreakdownResponse {
  return isBreakdownAnswer(value) && value.projectId === projectId;
}

export { isSafeRemoteConfigId, isProviderSkillName, isValidPluginId };
