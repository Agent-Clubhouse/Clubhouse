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

const SOURCE_SKILL = {
  name: 'skill', what: 'source skill', tooLarge: 'Source skill content is too large', path: remoteSourceSkillPath,
  isWritten: isRemoteSourceSkillWriteResponse, isDeleted: isRemoteSourceSkillDeleteResponse,
};
const SOURCE_AGENT_TEMPLATE = {
  name: 'template', what: 'source agent template', tooLarge: 'Source agent template content is too large', path: remoteSourceAgentTemplatePath,
  isWritten: isRemoteSourceAgentTemplateWriteResponse, isDeleted: isRemoteSourceAgentTemplateDeleteResponse,
};
type SourceEntry = typeof SOURCE_SKILL | typeof SOURCE_AGENT_TEMPLATE;

function sourceEntryPath(entry: SourceEntry, projectId: string, name: string): string {
  assertProject(projectId);
  if (!isProviderSkillName(name)) throw new Error(`Invalid ${entry.name} name`);
  return entry.path(projectId, name);
}

const writeSourceEntry = (entry: SourceEntry) => async (request: PluginAgentConfigTransport, machine: string, projectId: string, name: string, content: string): Promise<void> => {
  const path = sourceEntryPath(entry, projectId, name);
  const body = JSON.stringify({ content });
  if (Buffer.byteLength(body) > PLUGIN_AGENT_CONFIG_LIMITS.maxBodyBytes) throw new Error(entry.tooLarge);
  await parityCall(request, machine, {
    method: 'POST', path, body, maxResponseBytes: 16 * 1024,
    refused: `writing the ${entry.what}`, result: `${entry.what} write result`, accepts: (value): value is unknown => entry.isWritten(value, projectId, name),
  });
};

const deleteSourceEntry = (entry: SourceEntry) => async (request: PluginAgentConfigTransport, machine: string, projectId: string, name: string): Promise<void> => {
  await parityCall(request, machine, {
    method: 'DELETE', path: sourceEntryPath(entry, projectId, name), maxResponseBytes: 16 * 1024,
    refused: `deleting the ${entry.what}`, result: `${entry.what} delete result`, accepts: (value): value is unknown => entry.isDeleted(value, projectId, name),
  });
};

export const writeRemoteSourceSkill = writeSourceEntry(SOURCE_SKILL);
export const deleteRemoteSourceSkill = deleteSourceEntry(SOURCE_SKILL);
export const writeRemoteSourceAgentTemplate = writeSourceEntry(SOURCE_AGENT_TEMPLATE);
export const deleteRemoteSourceAgentTemplate = deleteSourceEntry(SOURCE_AGENT_TEMPLATE);
