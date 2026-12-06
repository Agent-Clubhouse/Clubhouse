import { isValidPluginId } from './manifest-validator';
import { isProviderSkillName } from './remote-agent-provider-skills';
import { isSafeRemoteConfigId } from './remote-durable-config';

export const PLUGIN_AGENT_CONFIG_LIMITS = {
  maxBodyBytes: 256 * 1024,
  maxContentBytes: 128 * 1024,
  maxResponseBytes: 512 * 1024,
} as const;

export interface RemotePluginAgentDefaultsResponse {
  version: 1;
  projectId: string;
  pluginId: string;
  saved: true;
}

export interface RemotePluginManagedPartsSetResponse {
  version: 1;
  projectId: string;
  pluginId: string;
  result: { notes: string[] };
}

export interface RemotePluginManagedPartsReadResponse {
  version: 1;
  projectId: string;
  pluginId: string;
  parts: { instructions: string | null; mcpServers: string[] };
}

export interface RemoteSourceSkillWriteResponse {
  version: 1;
  projectId: string;
  skillName: string;
  saved: true;
}

export interface RemoteSourceSkillDeleteResponse {
  version: 1;
  projectId: string;
  skillName: string;
  deleted: true;
}

export interface RemoteSourceAgentTemplateWriteResponse {
  version: 1;
  projectId: string;
  agentName: string;
  saved: true;
}

export interface RemoteSourceAgentTemplateDeleteResponse {
  version: 1;
  projectId: string;
  agentName: string;
  deleted: true;
}

export function remotePluginAgentDefaultsPath(projectId: string, pluginId: string): string {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/plugins/${encodeURIComponent(pluginId)}/agent-defaults`;
}

export function remotePluginManagedPartsPath(projectId: string, pluginId: string): string {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/plugins/${encodeURIComponent(pluginId)}/managed-parts`;
}

export function remoteSourceSkillPath(projectId: string, skillName: string): string {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/source-skills/${encodeURIComponent(skillName)}`;
}

export function remoteSourceAgentTemplatePath(projectId: string, agentName: string): string {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/source-agent-templates/${encodeURIComponent(agentName)}`;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

export function isRemotePluginAgentDefaultsResponse(
  v: unknown,
  projectId: string,
  pluginId: string,
): v is RemotePluginAgentDefaultsResponse {
  return isPlainObject(v) && v.version === 1 && v.projectId === projectId && v.pluginId === pluginId && v.saved === true;
}

export function isRemotePluginManagedPartsSetResponse(
  v: unknown,
  projectId: string,
  pluginId: string,
): v is RemotePluginManagedPartsSetResponse {
  return isPlainObject(v)
    && v.version === 1
    && v.projectId === projectId
    && v.pluginId === pluginId
    && isPlainObject(v.result)
    && Array.isArray(v.result.notes)
    && v.result.notes.every((n) => typeof n === 'string');
}

export function isRemotePluginManagedPartsReadResponse(
  v: unknown,
  projectId: string,
  pluginId: string,
): v is RemotePluginManagedPartsReadResponse {
  return isPlainObject(v)
    && v.version === 1
    && v.projectId === projectId
    && v.pluginId === pluginId
    && isPlainObject(v.parts)
    && (v.parts.instructions === null || typeof v.parts.instructions === 'string')
    && Array.isArray(v.parts.mcpServers)
    && v.parts.mcpServers.every((s) => typeof s === 'string');
}

export function isRemoteSourceSkillWriteResponse(
  v: unknown,
  projectId: string,
  skillName: string,
): v is RemoteSourceSkillWriteResponse {
  return isPlainObject(v) && v.version === 1 && v.projectId === projectId && v.skillName === skillName && v.saved === true;
}

export function isRemoteSourceSkillDeleteResponse(
  v: unknown,
  projectId: string,
  skillName: string,
): v is RemoteSourceSkillDeleteResponse {
  return isPlainObject(v) && v.version === 1 && v.projectId === projectId && v.skillName === skillName && v.deleted === true;
}

export function isRemoteSourceAgentTemplateWriteResponse(
  v: unknown,
  projectId: string,
  agentName: string,
): v is RemoteSourceAgentTemplateWriteResponse {
  return isPlainObject(v) && v.version === 1 && v.projectId === projectId && v.agentName === agentName && v.saved === true;
}

export function isRemoteSourceAgentTemplateDeleteResponse(
  v: unknown,
  projectId: string,
  agentName: string,
): v is RemoteSourceAgentTemplateDeleteResponse {
  return isPlainObject(v) && v.version === 1 && v.projectId === projectId && v.agentName === agentName && v.deleted === true;
}

export { isSafeRemoteConfigId, isValidPluginId, isProviderSkillName };
