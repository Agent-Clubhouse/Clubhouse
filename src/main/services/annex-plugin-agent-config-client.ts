/**
 * Controller side of PR 3 plugin agentConfig routes (#4667).
 * Validates all IDs, plugin IDs, and skill/template names before calling
 * transport and never echoes raw host refusal bodies.
 */
import type { PluginAgentDefaultsParts } from '../../shared/plugin-agent-defaults';
import {
  PLUGIN_AGENT_CONFIG_LIMITS,
  isProviderSkillName,
  isRemotePluginAgentDefaultsResponse,
  isRemotePluginManagedPartsReadResponse,
  isRemotePluginManagedPartsSetResponse,
  isRemoteSourceAgentTemplateDeleteResponse,
  isRemoteSourceAgentTemplateWriteResponse,
  isRemoteSourceSkillDeleteResponse,
  isRemoteSourceSkillWriteResponse,
  isSafeRemoteConfigId,
  isValidPluginId,
  remotePluginAgentDefaultsPath,
  remotePluginManagedPartsPath,
  remoteSourceAgentTemplatePath,
  remoteSourceSkillPath,
} from '../../shared/remote-plugin-agent-config';
import type { PluginManagedParts, PluginManagedPartsResult, PluginManagedPartsUpdate } from './plugin-parts';
import { parityCall, type ParityTransport } from './annex-parity-call';

export type PluginAgentConfigTransport = ParityTransport;

const MAX_RESPONSE = PLUGIN_AGENT_CONFIG_LIMITS.maxResponseBytes + 1024;

function assertProject(projectId: string): void {
  if (!isSafeRemoteConfigId(projectId)) throw new Error('Invalid remote project');
}

export async function updateRemotePluginAgentDefaults(
  request: PluginAgentConfigTransport,
  machine: string,
  projectId: string,
  pluginId: string,
  parts: PluginAgentDefaultsParts,
): Promise<void> {
  assertProject(projectId);
  if (!isValidPluginId(pluginId)) throw new Error('Invalid plugin id');
  const body = JSON.stringify(parts);
  if (Buffer.byteLength(body) > PLUGIN_AGENT_CONFIG_LIMITS.maxBodyBytes) throw new Error('Plugin defaults update is too large');
  await parityCall(request, machine, {
    method: 'PATCH', path: remotePluginAgentDefaultsPath(projectId, pluginId), body, maxResponseBytes: 16 * 1024,
    refused: 'updating plugin defaults', result: 'plugin defaults result', accepts: (value) => isRemotePluginAgentDefaultsResponse(value, projectId, pluginId),
  });
}

export async function setRemotePluginManagedParts(
  request: PluginAgentConfigTransport,
  machine: string,
  projectId: string,
  pluginId: string,
  update: PluginManagedPartsUpdate,
): Promise<PluginManagedPartsResult> {
  assertProject(projectId);
  if (!isValidPluginId(pluginId)) throw new Error('Invalid plugin id');
  const body = JSON.stringify(update);
  if (Buffer.byteLength(body) > PLUGIN_AGENT_CONFIG_LIMITS.maxBodyBytes) throw new Error('Plugin managed parts update is too large');
  return (await parityCall(request, machine, {
    method: 'POST', path: remotePluginManagedPartsPath(projectId, pluginId), body, maxResponseBytes: 64 * 1024,
    refused: 'setting plugin managed parts', result: 'plugin managed parts result', accepts: (value) => isRemotePluginManagedPartsSetResponse(value, projectId, pluginId),
  })).result;
}

export async function readRemotePluginManagedParts(
  request: PluginAgentConfigTransport,
  machine: string,
  projectId: string,
  pluginId: string,
): Promise<PluginManagedParts> {
  assertProject(projectId);
  if (!isValidPluginId(pluginId)) throw new Error('Invalid plugin id');
  return (await parityCall(request, machine, {
    method: 'GET', path: remotePluginManagedPartsPath(projectId, pluginId), maxResponseBytes: MAX_RESPONSE,
    refused: 'reading plugin managed parts', result: 'plugin managed parts', accepts: (value) => isRemotePluginManagedPartsReadResponse(value, projectId, pluginId),
  })).parts;
}

export async function writeRemoteSourceSkill(
  request: PluginAgentConfigTransport,
  machine: string,
  projectId: string,
  skillName: string,
  content: string,
): Promise<void> {
  assertProject(projectId);
  if (!isProviderSkillName(skillName)) throw new Error('Invalid skill name');
  const body = JSON.stringify({ content });
  if (Buffer.byteLength(body) > PLUGIN_AGENT_CONFIG_LIMITS.maxBodyBytes) throw new Error('Source skill content is too large');
  await parityCall(request, machine, {
    method: 'POST', path: remoteSourceSkillPath(projectId, skillName), body, maxResponseBytes: 16 * 1024,
    refused: 'writing the source skill', result: 'source skill write result', accepts: (value) => isRemoteSourceSkillWriteResponse(value, projectId, skillName),
  });
}

export async function deleteRemoteSourceSkill(
  request: PluginAgentConfigTransport,
  machine: string,
  projectId: string,
  skillName: string,
): Promise<void> {
  assertProject(projectId);
  if (!isProviderSkillName(skillName)) throw new Error('Invalid skill name');
  await parityCall(request, machine, {
    method: 'DELETE', path: remoteSourceSkillPath(projectId, skillName), maxResponseBytes: 16 * 1024,
    refused: 'deleting the source skill', result: 'source skill delete result', accepts: (value) => isRemoteSourceSkillDeleteResponse(value, projectId, skillName),
  });
}

export async function writeRemoteSourceAgentTemplate(
  request: PluginAgentConfigTransport,
  machine: string,
  projectId: string,
  agentName: string,
  content: string,
): Promise<void> {
  assertProject(projectId);
  if (!isProviderSkillName(agentName)) throw new Error('Invalid template name');
  const body = JSON.stringify({ content });
  if (Buffer.byteLength(body) > PLUGIN_AGENT_CONFIG_LIMITS.maxBodyBytes) throw new Error('Source agent template content is too large');
  await parityCall(request, machine, {
    method: 'POST', path: remoteSourceAgentTemplatePath(projectId, agentName), body, maxResponseBytes: 16 * 1024,
    refused: 'writing the source agent template', result: 'source agent template write result', accepts: (value) => isRemoteSourceAgentTemplateWriteResponse(value, projectId, agentName),
  });
}

export async function deleteRemoteSourceAgentTemplate(
  request: PluginAgentConfigTransport,
  machine: string,
  projectId: string,
  agentName: string,
): Promise<void> {
  assertProject(projectId);
  if (!isProviderSkillName(agentName)) throw new Error('Invalid template name');
  await parityCall(request, machine, {
    method: 'DELETE', path: remoteSourceAgentTemplatePath(projectId, agentName), maxResponseBytes: 16 * 1024,
    refused: 'deleting the source agent template', result: 'source agent template delete result', accepts: (value) => isRemoteSourceAgentTemplateDeleteResponse(value, projectId, agentName),
  });
}
