/**
 * Host side of PR 3 plugin agentConfig routes (#4667):
 * - PATCH  /api/v1/projects/:id/plugins/:pluginId/agent-defaults
 * - POST   /api/v1/projects/:id/plugins/:pluginId/managed-parts
 * - GET    /api/v1/projects/:id/plugins/:pluginId/managed-parts
 * - POST   /api/v1/projects/:id/source-skills/:skillName
 * - DELETE /api/v1/projects/:id/source-skills/:skillName
 * - POST   /api/v1/projects/:id/source-agent-templates/:agentName
 * - DELETE /api/v1/projects/:id/source-agent-templates/:agentName
 *
 * Reuses the exact same host validation and writers as local IPC handlers while
 * enforcing strict plugin/skill/template name checks, containment and symlink
 * refusal, and secret redaction on read.
 */
import { isValidPluginId } from '../../shared/manifest-validator';
import { assertPluginAgentDefaultsParts, withPluginParts, type PluginAgentDefaultsParts } from '../../shared/plugin-agent-defaults';
import { isProviderSkillName } from '../../shared/remote-agent-provider-skills';
import {
  PLUGIN_AGENT_CONFIG_LIMITS,
  type RemotePluginAgentDefaultsResponse,
  type RemotePluginManagedPartsReadResponse,
  type RemotePluginManagedPartsSetResponse,
  type RemoteSourceAgentTemplateDeleteResponse,
  type RemoteSourceAgentTemplateWriteResponse,
  type RemoteSourceSkillDeleteResponse,
  type RemoteSourceSkillWriteResponse,
} from '../../shared/remote-plugin-agent-config';
import type { PluginManifest, PluginPermission } from '../../shared/plugin-types';
import type { ProjectAgentDefaults } from '../../shared/types';
import { redactSecretValues } from '../telemetry/diag-redaction';
import {
  InvalidEntryNameError,
  InvalidEntryPathError,
  assertSafeExistingEntryTarget,
  resolveSourceEntryRootSegments,
} from './agent-settings-service';
import type { PluginManagedParts, PluginManagedPartsResult, PluginManagedPartsUpdate } from './plugin-parts';

export class PluginAgentConfigError extends Error {
  constructor(readonly code: string, readonly statusCode: number) {
    super(code);
  }
}

export interface PluginAgentConfigProjectRef {
  id: string;
  path: string;
}

export interface PluginAgentConfigHostDeps {
  getPluginManifest: (pluginId: string) => Promise<Pick<PluginManifest, 'id' | 'permissions'> | undefined>;
  updateProjectAgentDefaults: (
    projectPath: string,
    updater: (current: ProjectAgentDefaults) => ProjectAgentDefaults | null,
  ) => Promise<ProjectAgentDefaults | null>;
  setPluginManagedParts: (projectPath: string, pluginId: string, update: PluginManagedPartsUpdate) => Promise<PluginManagedPartsResult>;
  readPluginManagedParts: (projectPath: string, pluginId: string) => Promise<PluginManagedParts>;
  writeSourceSkillContent: (projectPath: string, skillName: string, content: string) => Promise<void>;
  deleteSourceSkill: (projectPath: string, skillName: string) => Promise<void>;
  writeSourceAgentTemplateContent: (projectPath: string, agentName: string, content: string) => Promise<void>;
  deleteSourceAgentTemplate: (projectPath: string, agentName: string) => Promise<void>;
}

function assertPluginId(pluginId: string): void {
  if (!isValidPluginId(pluginId)) {
    throw new PluginAgentConfigError('invalid_plugin_id', 400);
  }
}

async function assertPluginAuthorized(
  deps: PluginAgentConfigHostDeps,
  pluginId: string,
  requiredPermissions: readonly PluginPermission[],
): Promise<void> {
  const manifest = await deps.getPluginManifest(pluginId);
  const perms = manifest?.permissions;
  if (!manifest || !Array.isArray(perms) || !requiredPermissions.every((perm) => perms.includes(perm))) {
    throw new PluginAgentConfigError('plugin_not_authorized', 403);
  }
}

function assertSafeContent(content: unknown): string {
  if (typeof content !== 'string' || content.includes('\0') || Buffer.byteLength(content, 'utf8') > PLUGIN_AGENT_CONFIG_LIMITS.maxContentBytes) {
    throw new PluginAgentConfigError('invalid_content', 400);
  }
  return content;
}

function isEntryValidationError(err: unknown, kind: 'skill' | 'agent template'): boolean {
  return (err instanceof InvalidEntryNameError || err instanceof InvalidEntryPathError)
    && err.kind === kind;
}

async function assertSafeSourceEntry(
  projectPath: string,
  entryName: string,
  kind: 'skill' | 'agent template',
  code: string,
): Promise<void> {
  try {
    const rootSegments = await resolveSourceEntryRootSegments(projectPath, kind);
    await assertSafeExistingEntryTarget(projectPath, rootSegments, entryName, kind);
  } catch (err) {
    if (isEntryValidationError(err, kind)) {
      throw new PluginAgentConfigError(code, 400);
    }
    throw err;
  }
}

export async function updatePluginAgentDefaultsForRemote(
  deps: PluginAgentConfigHostDeps,
  project: PluginAgentConfigProjectRef,
  pluginId: string,
  rawParts: unknown,
): Promise<RemotePluginAgentDefaultsResponse> {
  assertPluginId(pluginId);
  try {
    assertPluginAgentDefaultsParts(rawParts);
  } catch {
    throw new PluginAgentConfigError('invalid_plugin_defaults', 400);
  }
  const parts = rawParts as PluginAgentDefaultsParts;
  const required: PluginPermission[] = ['agent-config'];
  if ('allow' in parts || 'deny' in parts) required.push('agent-config.permissions');
  if ('mcpServers' in parts) required.push('agent-config.mcp');
  await assertPluginAuthorized(deps, pluginId, required);
  await deps.updateProjectAgentDefaults(project.path, (current) => withPluginParts(current, pluginId, parts));
  return { version: 1, projectId: project.id, pluginId, saved: true };
}

export async function setPluginManagedPartsForRemote(
  deps: PluginAgentConfigHostDeps,
  project: PluginAgentConfigProjectRef,
  pluginId: string,
  rawUpdate: unknown,
): Promise<RemotePluginManagedPartsSetResponse> {
  assertPluginId(pluginId);
  try {
    assertPluginAgentDefaultsParts(rawUpdate);
  } catch {
    throw new PluginAgentConfigError('invalid_managed_parts', 400);
  }
  const update = rawUpdate as Record<string, unknown>;
  if ('allow' in update || 'deny' in update) {
    throw new PluginAgentConfigError('invalid_managed_parts', 400);
  }
  const required: PluginPermission[] = ['agent-config'];
  if ('mcpServers' in update) required.push('agent-config.mcp');
  await assertPluginAuthorized(deps, pluginId, required);
  const result = await deps.setPluginManagedParts(project.path, pluginId, update as PluginManagedPartsUpdate);
  return { version: 1, projectId: project.id, pluginId, result };
}

export async function readPluginManagedPartsForRemote(
  deps: PluginAgentConfigHostDeps,
  project: PluginAgentConfigProjectRef,
  pluginId: string,
): Promise<RemotePluginManagedPartsReadResponse> {
  assertPluginId(pluginId);
  await assertPluginAuthorized(deps, pluginId, ['agent-config']);
  const raw = await deps.readPluginManagedParts(project.path, pluginId);
  const parts: PluginManagedParts = {
    instructions: raw.instructions === null ? null : redactSecretValues(raw.instructions),
    mcpServers: [...raw.mcpServers],
  };
  const response: RemotePluginManagedPartsReadResponse = {
    version: 1,
    projectId: project.id,
    pluginId,
    parts,
  };
  if (Buffer.byteLength(JSON.stringify(response)) > PLUGIN_AGENT_CONFIG_LIMITS.maxResponseBytes) {
    throw new PluginAgentConfigError('managed_parts_too_large', 413);
  }
  return response;
}

export async function writeSourceSkillForRemote(
  deps: PluginAgentConfigHostDeps,
  project: PluginAgentConfigProjectRef,
  skillName: string,
  rawContent: unknown,
): Promise<RemoteSourceSkillWriteResponse> {
  if (!isProviderSkillName(skillName)) {
    throw new PluginAgentConfigError('invalid_skill_name', 400);
  }
  const content = assertSafeContent(rawContent);
  await assertSafeSourceEntry(project.path, skillName, 'skill', 'invalid_skill_name');
  await deps.writeSourceSkillContent(project.path, skillName, content);
  return { version: 1, projectId: project.id, skillName, saved: true };
}

export async function deleteSourceSkillForRemote(
  deps: PluginAgentConfigHostDeps,
  project: PluginAgentConfigProjectRef,
  skillName: string,
): Promise<RemoteSourceSkillDeleteResponse> {
  if (!isProviderSkillName(skillName)) {
    throw new PluginAgentConfigError('invalid_skill_name', 400);
  }
  await assertSafeSourceEntry(project.path, skillName, 'skill', 'invalid_skill_name');
  await deps.deleteSourceSkill(project.path, skillName);
  return { version: 1, projectId: project.id, skillName, deleted: true };
}

export async function writeSourceAgentTemplateForRemote(
  deps: PluginAgentConfigHostDeps,
  project: PluginAgentConfigProjectRef,
  agentName: string,
  rawContent: unknown,
): Promise<RemoteSourceAgentTemplateWriteResponse> {
  if (!isProviderSkillName(agentName)) {
    throw new PluginAgentConfigError('invalid_template_name', 400);
  }
  const content = assertSafeContent(rawContent);
  await assertSafeSourceEntry(project.path, agentName, 'agent template', 'invalid_template_name');
  await deps.writeSourceAgentTemplateContent(project.path, agentName, content);
  return { version: 1, projectId: project.id, agentName, saved: true };
}

export async function deleteSourceAgentTemplateForRemote(
  deps: PluginAgentConfigHostDeps,
  project: PluginAgentConfigProjectRef,
  agentName: string,
): Promise<RemoteSourceAgentTemplateDeleteResponse> {
  if (!isProviderSkillName(agentName)) {
    throw new PluginAgentConfigError('invalid_template_name', 400);
  }
  await assertSafeSourceEntry(project.path, agentName, 'agent template', 'invalid_template_name');
  await deps.deleteSourceAgentTemplate(project.path, agentName);
  return { version: 1, projectId: project.id, agentName, deleted: true };
}
