import { isValidPluginId } from './manifest-validator';
import { isProviderSkillName } from './remote-agent-provider-skills';
import { isSafeRemoteConfigId } from './remote-durable-config';
import type { McpServerEntry, ProjectConfigBreakdown, ProvenancedConfigItem } from './types';

export const AGENT_CONFIG_PARITY_LIMITS = {
  maxResponseBytes: 512 * 1024,
  maxBodyBytes: 32 * 1024,
  maxKnownPluginIds: 200,
  maxItemIdLength: 300,
  maxMcpServerNameLength: 200,
  maxExpectedValueLength: 4096,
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

export interface RemoteRemovePluginInjectionResponse {
  version: 1;
  projectId: string;
  itemId: string;
  removed: boolean;
}

export function isValidRemoteRemovalItemId(itemId: unknown): itemId is string {
  if (typeof itemId !== 'string' || !itemId || itemId.length > AGENT_CONFIG_PARITY_LIMITS.maxItemIdLength) return false;
  // eslint-disable-next-line no-control-regex -- intentionally matches ASCII control characters to reject malformed item IDs
  if (/[\x00-\x1f\x7f]/.test(itemId)) return false;
  const colonIdx = itemId.indexOf(':');
  if (colonIdx <= 0) return false;
  const category = itemId.slice(0, colonIdx);
  const rest = itemId.slice(colonIdx + 1);
  if (!rest) return false;

  if (category === 'instructions') {
    if (!rest.startsWith('plugin:')) return false;
    return isValidPluginId(rest.slice('plugin:'.length));
  }
  if (category === 'allow-rule' || category === 'deny-rule') {
    return /^\d{1,6}$/.test(rest);
  }
  if (category === 'skill' || category === 'agent-template') {
    return isProviderSkillName(rest);
  }
  if (category === 'mcp') {
    return rest.length <= AGENT_CONFIG_PARITY_LIMITS.maxMcpServerNameLength
      && !/[/\\]/.test(rest)
      && rest !== '.'
      && rest !== '..'
      && !rest.includes('..');
  }
  return false;
}

export function isValidRemoteRemovalExpectedValue(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= AGENT_CONFIG_PARITY_LIMITS.maxExpectedValueLength
    && !value.includes('\0');
}

/**
 * Canonical expected value for a breakdown item removal check:
 * - Permission rules: exact stored rule text (`item.value`) so index shifts are detected.
 * - Plugin instruction blocks: plugin id (`provenance.pluginId`).
 * - Skills, agent templates, and MCP servers: item name (`item.label`).
 */
export function expectedRemovalValueForItem(item: ProvenancedConfigItem): string {
  if (item.id.startsWith('allow-rule:') || item.id.startsWith('deny-rule:')) {
    return item.value;
  }
  if (item.id.startsWith('instructions:plugin:')) {
    return item.provenance.source === 'plugin'
      ? item.provenance.pluginId
      : item.id.slice('instructions:plugin:'.length);
  }
  return item.label;
}

export function remoteMcpServersPath(projectId: string, agentId: string): string {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/agents/${encodeURIComponent(agentId)}/mcp-servers`;
}

export function remoteDeleteSkillPath(projectId: string, agentId: string, skillName: string): string {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/agents/${encodeURIComponent(agentId)}/skills/${encodeURIComponent(skillName)}`;
}

export function remoteProjectConfigBreakdownPath(projectId: string, knownPluginIds: readonly string[]): string {
  const base = `/api/v1/projects/${encodeURIComponent(projectId)}/config-breakdown`;
  if (knownPluginIds.length === 0) return base;
  const params = new URLSearchParams();
  for (const id of knownPluginIds) params.append('knownPluginId', id);
  return `${base}?${params.toString()}`;
}

export function remoteRemovePluginInjectionPath(projectId: string): string {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/config-breakdown/remove`;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function isMcpServerEntry(v: unknown): v is McpServerEntry {
  if (!isPlainObject(v)) return false;
  if (typeof v.name !== 'string' || typeof v.command !== 'string') return false;
  if (v.scope !== 'project') return false;
  if (v.args !== undefined && (!Array.isArray(v.args) || !v.args.every((a) => typeof a === 'string'))) return false;
  if (v.env !== undefined && (!isPlainObject(v.env) || !Object.values(v.env).every((val) => typeof val === 'string'))) return false;
  return true;
}

export function isRemoteMcpServersResponse(
  value: unknown,
  projectId: string,
  agentId: string,
): value is RemoteMcpServersResponse {
  if (!isPlainObject(value)) return false;
  return value.version === 1
    && value.projectId === projectId
    && value.agentId === agentId
    && Array.isArray(value.servers)
    && value.servers.every(isMcpServerEntry);
}

export function isRemoteDeleteSkillResponse(
  value: unknown,
  projectId: string,
  agentId: string,
  skillName: string,
): value is RemoteDeleteSkillResponse {
  if (!isPlainObject(value)) return false;
  return value.version === 1
    && value.projectId === projectId
    && value.agentId === agentId
    && value.skillName === skillName
    && value.deleted === true;
}

function isProvenancedItem(v: unknown): boolean {
  if (!isPlainObject(v)) return false;
  if (typeof v.id !== 'string' || typeof v.label !== 'string' || typeof v.value !== 'string') return false;
  if (!isPlainObject(v.provenance)) return false;
  const src = v.provenance.source;
  if (src === 'user' || src === 'built-in') return true;
  return src === 'plugin' && typeof v.provenance.pluginId === 'string';
}

export function isRemoteProjectConfigBreakdownResponse(
  value: unknown,
  projectId: string,
): value is RemoteProjectConfigBreakdownResponse {
  if (!isPlainObject(value) || value.version !== 1 || value.projectId !== projectId) return false;
  const b = value.breakdown;
  if (!isPlainObject(b) || typeof b.userInstructions !== 'string') return false;
  const itemArrays = [b.pluginInstructionBlocks, b.allowRules, b.denyRules, b.skills, b.agentTemplates, b.mcpServers];
  if (!itemArrays.every((arr) => Array.isArray(arr) && arr.every(isProvenancedItem))) return false;
  return Array.isArray(b.orphanedPluginIds) && b.orphanedPluginIds.every((id) => typeof id === 'string');
}

export function isRemoteRemovePluginInjectionResponse(
  value: unknown,
  projectId: string,
  itemId: string,
): value is RemoteRemovePluginInjectionResponse {
  if (!isPlainObject(value)) return false;
  return value.version === 1
    && value.projectId === projectId
    && value.itemId === itemId
    && typeof value.removed === 'boolean';
}

export { isSafeRemoteConfigId, isProviderSkillName, isValidPluginId };
