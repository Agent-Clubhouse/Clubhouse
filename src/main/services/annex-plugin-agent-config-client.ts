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

export interface PluginAgentConfigRequest {
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  path: string;
  body?: string;
  headers?: Record<string, string>;
  timeoutMs: number;
  maxResponseBytes: number;
}

export type PluginAgentConfigTransport = (
  machine: string,
  input: PluginAgentConfigRequest,
) => Promise<{ status: number; body: Buffer }>;

const MAX_RESPONSE = PLUGIN_AGENT_CONFIG_LIMITS.maxResponseBytes + 1024;

function assertProjectTarget(machine: string, projectId: string): void {
  if (!machine || machine.length > 256 || /[\0\r\n]/.test(machine) || !isSafeRemoteConfigId(projectId)) {
    throw new Error('Invalid remote project');
  }
}

function parseJson(body: Buffer, label: string): unknown {
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    throw new Error(`Invalid ${label} from the other computer`);
  }
}

export async function updateRemotePluginAgentDefaults(
  request: PluginAgentConfigTransport,
  machine: string,
  projectId: string,
  pluginId: string,
  parts: PluginAgentDefaultsParts,
): Promise<void> {
  assertProjectTarget(machine, projectId);
  if (!isValidPluginId(pluginId)) throw new Error('Invalid plugin id');
  const body = JSON.stringify(parts);
  if (Buffer.byteLength(body) > PLUGIN_AGENT_CONFIG_LIMITS.maxBodyBytes) throw new Error('Plugin defaults update is too large');
  const response = await request(machine, {
    method: 'PATCH',
    path: remotePluginAgentDefaultsPath(projectId, pluginId),
    body,
    headers: { 'content-type': 'application/json' },
    timeoutMs: 15_000,
    maxResponseBytes: 16 * 1024,
  });
  if (response.status !== 200 || response.body.byteLength > 16 * 1024) {
    throw new Error(`The other computer refused updating plugin defaults (HTTP ${response.status})`);
  }
  const parsed = parseJson(response.body, 'plugin defaults result');
  if (!isRemotePluginAgentDefaultsResponse(parsed, projectId, pluginId)) {
    throw new Error('Invalid plugin defaults result from the other computer');
  }
}

export async function setRemotePluginManagedParts(
  request: PluginAgentConfigTransport,
  machine: string,
  projectId: string,
  pluginId: string,
  update: PluginManagedPartsUpdate,
): Promise<PluginManagedPartsResult> {
  assertProjectTarget(machine, projectId);
  if (!isValidPluginId(pluginId)) throw new Error('Invalid plugin id');
  const body = JSON.stringify(update);
  if (Buffer.byteLength(body) > PLUGIN_AGENT_CONFIG_LIMITS.maxBodyBytes) throw new Error('Plugin managed parts update is too large');
  const response = await request(machine, {
    method: 'POST',
    path: remotePluginManagedPartsPath(projectId, pluginId),
    body,
    headers: { 'content-type': 'application/json' },
    timeoutMs: 15_000,
    maxResponseBytes: 64 * 1024,
  });
  if (response.status !== 200 || response.body.byteLength > 64 * 1024) {
    throw new Error(`The other computer refused setting plugin managed parts (HTTP ${response.status})`);
  }
  const parsed = parseJson(response.body, 'plugin managed parts result');
  if (!isRemotePluginManagedPartsSetResponse(parsed, projectId, pluginId)) {
    throw new Error('Invalid plugin managed parts result from the other computer');
  }
  return parsed.result;
}

export async function readRemotePluginManagedParts(
  request: PluginAgentConfigTransport,
  machine: string,
  projectId: string,
  pluginId: string,
): Promise<PluginManagedParts> {
  assertProjectTarget(machine, projectId);
  if (!isValidPluginId(pluginId)) throw new Error('Invalid plugin id');
  const response = await request(machine, {
    method: 'GET',
    path: remotePluginManagedPartsPath(projectId, pluginId),
    timeoutMs: 15_000,
    maxResponseBytes: MAX_RESPONSE,
  });
  if (response.status !== 200 || response.body.byteLength > MAX_RESPONSE) {
    throw new Error(`The other computer refused reading plugin managed parts (HTTP ${response.status})`);
  }
  const parsed = parseJson(response.body, 'plugin managed parts');
  if (!isRemotePluginManagedPartsReadResponse(parsed, projectId, pluginId)) {
    throw new Error('Invalid plugin managed parts from the other computer');
  }
  return parsed.parts;
}

export async function writeRemoteSourceSkill(
  request: PluginAgentConfigTransport,
  machine: string,
  projectId: string,
  skillName: string,
  content: string,
): Promise<void> {
  assertProjectTarget(machine, projectId);
  if (!isProviderSkillName(skillName)) throw new Error('Invalid skill name');
  const body = JSON.stringify({ content });
  if (Buffer.byteLength(body) > PLUGIN_AGENT_CONFIG_LIMITS.maxBodyBytes) throw new Error('Source skill content is too large');
  const response = await request(machine, {
    method: 'POST',
    path: remoteSourceSkillPath(projectId, skillName),
    body,
    headers: { 'content-type': 'application/json' },
    timeoutMs: 15_000,
    maxResponseBytes: 16 * 1024,
  });
  if (response.status !== 200 || response.body.byteLength > 16 * 1024) {
    throw new Error(`The other computer refused writing the source skill (HTTP ${response.status})`);
  }
  const parsed = parseJson(response.body, 'source skill write result');
  if (!isRemoteSourceSkillWriteResponse(parsed, projectId, skillName)) {
    throw new Error('Invalid source skill write result from the other computer');
  }
}

export async function deleteRemoteSourceSkill(
  request: PluginAgentConfigTransport,
  machine: string,
  projectId: string,
  skillName: string,
): Promise<void> {
  assertProjectTarget(machine, projectId);
  if (!isProviderSkillName(skillName)) throw new Error('Invalid skill name');
  const response = await request(machine, {
    method: 'DELETE',
    path: remoteSourceSkillPath(projectId, skillName),
    timeoutMs: 15_000,
    maxResponseBytes: 16 * 1024,
  });
  if (response.status !== 200 || response.body.byteLength > 16 * 1024) {
    throw new Error(`The other computer refused deleting the source skill (HTTP ${response.status})`);
  }
  const parsed = parseJson(response.body, 'source skill delete result');
  if (!isRemoteSourceSkillDeleteResponse(parsed, projectId, skillName)) {
    throw new Error('Invalid source skill delete result from the other computer');
  }
}

export async function writeRemoteSourceAgentTemplate(
  request: PluginAgentConfigTransport,
  machine: string,
  projectId: string,
  agentName: string,
  content: string,
): Promise<void> {
  assertProjectTarget(machine, projectId);
  if (!isProviderSkillName(agentName)) throw new Error('Invalid template name');
  const body = JSON.stringify({ content });
  if (Buffer.byteLength(body) > PLUGIN_AGENT_CONFIG_LIMITS.maxBodyBytes) throw new Error('Source agent template content is too large');
  const response = await request(machine, {
    method: 'POST',
    path: remoteSourceAgentTemplatePath(projectId, agentName),
    body,
    headers: { 'content-type': 'application/json' },
    timeoutMs: 15_000,
    maxResponseBytes: 16 * 1024,
  });
  if (response.status !== 200 || response.body.byteLength > 16 * 1024) {
    throw new Error(`The other computer refused writing the source agent template (HTTP ${response.status})`);
  }
  const parsed = parseJson(response.body, 'source agent template write result');
  if (!isRemoteSourceAgentTemplateWriteResponse(parsed, projectId, agentName)) {
    throw new Error('Invalid source agent template write result from the other computer');
  }
}

export async function deleteRemoteSourceAgentTemplate(
  request: PluginAgentConfigTransport,
  machine: string,
  projectId: string,
  agentName: string,
): Promise<void> {
  assertProjectTarget(machine, projectId);
  if (!isProviderSkillName(agentName)) throw new Error('Invalid template name');
  const response = await request(machine, {
    method: 'DELETE',
    path: remoteSourceAgentTemplatePath(projectId, agentName),
    timeoutMs: 15_000,
    maxResponseBytes: 16 * 1024,
  });
  if (response.status !== 200 || response.body.byteLength > 16 * 1024) {
    throw new Error(`The other computer refused deleting the source agent template (HTTP ${response.status})`);
  }
  const parsed = parseJson(response.body, 'source agent template delete result');
  if (!isRemoteSourceAgentTemplateDeleteResponse(parsed, projectId, agentName)) {
    throw new Error('Invalid source agent template delete result from the other computer');
  }
}
