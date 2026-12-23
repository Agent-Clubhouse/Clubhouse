import { isValidPluginId } from './manifest-validator';
import { isProviderSkillName } from './remote-agent-provider-skills';
import { isSafeRemoteConfigId } from './remote-durable-config';
import type { McpServerEntry, ProjectConfigBreakdown } from './types';
import { isRecord } from './records';

export const AGENT_CONFIG_PARITY_LIMITS = {
  maxResponseBytes: 512 * 1024,
  maxKnownPluginIds: 200,
} as const;

export interface RemoteMcpServersResponse {
  version: 1;
  projectId: string;
  agentId: string;
  servers: McpServerEntry[];
}

export interface RemoteDeleteSkillResponse {
  version: 1;
  projectId: string;
  agentId: string;
  skillName: string;
  deleted: true;
}

export interface RemoteProjectConfigBreakdownResponse {
  version: 1;
  projectId: string;
  breakdown: ProjectConfigBreakdown;
}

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

function isMcpServerEntry(v: unknown): v is McpServerEntry {
  if (!isRecord(v)) return false;
  if (typeof v.name !== 'string' || typeof v.command !== 'string') return false;
  if (v.scope !== 'project') return false;
  if (v.args !== undefined && (!Array.isArray(v.args) || !v.args.every((a) => typeof a === 'string'))) return false;
  if (v.env !== undefined && (!isRecord(v.env) || !Object.values(v.env).every((val) => typeof val === 'string'))) return false;
  return true;
}

export function isRemoteMcpServersResponse(
  value: unknown,
  projectId: string,
  agentId: string,
): value is RemoteMcpServersResponse {
  if (!isRecord(value)) return false;
  return value.version === 1
    && value.projectId === projectId
    && value.agentId === agentId
    && Array.isArray(value.servers)
    && value.servers.every(isMcpServerEntry);
}

function isProvenancedItem(v: unknown): boolean {
  if (!isRecord(v)) return false;
  if (typeof v.id !== 'string' || typeof v.label !== 'string' || typeof v.value !== 'string') return false;
  if (!isRecord(v.provenance)) return false;
  const src = v.provenance.source;
  if (src === 'user' || src === 'built-in') return true;
  return src === 'plugin' && typeof v.provenance.pluginId === 'string';
}

export function isRemoteProjectConfigBreakdownResponse(
  value: unknown,
  projectId: string,
): value is RemoteProjectConfigBreakdownResponse {
  if (!isRecord(value) || value.version !== 1 || value.projectId !== projectId) return false;
  const b = value.breakdown;
  if (!isRecord(b) || typeof b.userInstructions !== 'string') return false;
  const itemArrays = [b.pluginInstructionBlocks, b.allowRules, b.denyRules, b.skills, b.agentTemplates, b.mcpServers];
  if (!itemArrays.every((arr) => Array.isArray(arr) && arr.every(isProvenancedItem))) return false;
  return Array.isArray(b.orphanedPluginIds) && b.orphanedPluginIds.every((id) => typeof id === 'string');
}

export { isSafeRemoteConfigId, isProviderSkillName, isValidPluginId };
