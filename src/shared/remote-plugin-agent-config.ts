import { isValidPluginId } from './manifest-validator';
import { isProviderSkillName } from './remote-agent-provider-skills';
import { isSafeRemoteConfigId } from './remote-durable-config';
import { isRecord } from './records';

export const PLUGIN_AGENT_CONFIG_LIMITS = {
  maxBodyBytes: 256 * 1024,
  maxContentBytes: 128 * 1024,
  maxResponseBytes: 512 * 1024,
} as const;

/** Every answer names the project and the plugin, skill or template it is about. */
type Answer<Key extends string, Outcome> = { version: 1; projectId: string } & Record<Key, string> & Outcome;

export type RemotePluginAgentDefaultsResponse = Answer<'pluginId', { saved: true }>;
export type RemotePluginManagedPartsSetResponse = Answer<'pluginId', { result: { notes: string[] } }>;
export type RemotePluginManagedPartsReadResponse = Answer<'pluginId', { parts: { instructions: string | null; mcpServers: string[] } }>;
export type RemoteSourceSkillWriteResponse = Answer<'skillName', { saved: true }>;
export type RemoteSourceSkillDeleteResponse = Answer<'skillName', { deleted: true }>;
export type RemoteSourceAgentTemplateWriteResponse = Answer<'agentName', { saved: true }>;
export type RemoteSourceAgentTemplateDeleteResponse = Answer<'agentName', { deleted: true }>;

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

function isAnswerAbout(v: unknown, projectId: string, key: 'pluginId' | 'skillName' | 'agentName', name: string): v is Record<string, unknown> {
  return isRecord(v) && v.version === 1 && v.projectId === projectId && v[key] === name;
}

export function isRemotePluginAgentDefaultsResponse(v: unknown, projectId: string, pluginId: string): v is RemotePluginAgentDefaultsResponse {
  return isAnswerAbout(v, projectId, 'pluginId', pluginId) && v.saved === true;
}

export function isRemotePluginManagedPartsSetResponse(v: unknown, projectId: string, pluginId: string): v is RemotePluginManagedPartsSetResponse {
  return isAnswerAbout(v, projectId, 'pluginId', pluginId)
    && isRecord(v.result)
    && Array.isArray(v.result.notes)
    && v.result.notes.every((n) => typeof n === 'string');
}

export function isRemotePluginManagedPartsReadResponse(v: unknown, projectId: string, pluginId: string): v is RemotePluginManagedPartsReadResponse {
  return isAnswerAbout(v, projectId, 'pluginId', pluginId)
    && isRecord(v.parts)
    && (v.parts.instructions === null || typeof v.parts.instructions === 'string')
    && Array.isArray(v.parts.mcpServers)
    && v.parts.mcpServers.every((s) => typeof s === 'string');
}

export function isRemoteSourceSkillWriteResponse(v: unknown, projectId: string, skillName: string): v is RemoteSourceSkillWriteResponse {
  return isAnswerAbout(v, projectId, 'skillName', skillName) && v.saved === true;
}

export function isRemoteSourceSkillDeleteResponse(v: unknown, projectId: string, skillName: string): v is RemoteSourceSkillDeleteResponse {
  return isAnswerAbout(v, projectId, 'skillName', skillName) && v.deleted === true;
}

export function isRemoteSourceAgentTemplateWriteResponse(v: unknown, projectId: string, agentName: string): v is RemoteSourceAgentTemplateWriteResponse {
  return isAnswerAbout(v, projectId, 'agentName', agentName) && v.saved === true;
}

export function isRemoteSourceAgentTemplateDeleteResponse(v: unknown, projectId: string, agentName: string): v is RemoteSourceAgentTemplateDeleteResponse {
  return isAnswerAbout(v, projectId, 'agentName', agentName) && v.deleted === true;
}

export { isSafeRemoteConfigId, isValidPluginId, isProviderSkillName };
