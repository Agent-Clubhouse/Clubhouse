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
} from '../../shared/remote-plugin-agent-config';
import type { PluginManifest, PluginPermission } from '../../shared/plugin-types';
import type { ProjectAgentDefaults } from '../../shared/types';
import { redactSecretValues } from '../telemetry/diag-redaction';
import {
  assertSafeExistingEntryTarget,
  resolveSourceEntryRootSegments,
} from './agent-settings-service';
import { AgentConfigParityError, isEntryValidationError, withinLimit } from './annex-agent-config-parity';
import type { PluginManagedParts, PluginManagedPartsResult, PluginManagedPartsUpdate } from './plugin-parts';

export interface PluginAgentConfigProjectRef {
  id: string;
  path: string;
}

export interface PluginAgentConfigHostDeps {
  getPluginManifest: (pluginId: string) => Promise<Pick<PluginManifest, 'id' | 'permissions'> | undefined>;
  listPluginManifests: () => Promise<Array<Pick<PluginManifest, 'id' | 'permissions'>>>;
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
    throw new AgentConfigParityError('invalid_plugin_id', 400);
  }
}

function holdsPermissions(manifest: Pick<PluginManifest, 'permissions'> | undefined, required: readonly PluginPermission[]): boolean {
  const perms = manifest?.permissions;
  return Array.isArray(perms) && required.every((perm) => perms.includes(perm));
}

async function assertPluginAuthorized(
  deps: PluginAgentConfigHostDeps,
  pluginId: string,
  requiredPermissions: readonly PluginPermission[],
): Promise<void> {
  if (!holdsPermissions(await deps.getPluginManifest(pluginId), requiredPermissions)) throw new AgentConfigParityError('plugin_not_authorized', 403);
}

/**
 * The same check for a source skill or template. The plugin API names each `plugin-<plugin id>-<name>`. Both parts
 * may hold dashes, so a name can fit two plugins, and one that may do this is enough. With plugins `a` and `a-b`,
 * `plugin-a-b-lint` is `b-lint` of `a` or `lint` of `a-b`. The name doesn't say which, so when only one of the two
 * has the permission, the entry can be changed whichever plugin made it.
 */
async function assertSourceEntryPluginAuthorized(deps: PluginAgentConfigHostDeps, entryName: string): Promise<void> {
  const owners = (await deps.listPluginManifests()).filter(({ id }) => {
    const prefix = `plugin-${id}-`;
    return entryName.length > prefix.length && entryName.startsWith(prefix);
  });
  if (!owners.some((manifest) => holdsPermissions(manifest, ['agent-config']))) throw new AgentConfigParityError('plugin_not_authorized', 403);
}

function assertSafeContent(content: unknown): string {
  if (typeof content !== 'string' || content.includes('\0') || Buffer.byteLength(content, 'utf8') > PLUGIN_AGENT_CONFIG_LIMITS.maxContentBytes) {
    throw new AgentConfigParityError('invalid_content', 400);
  }
  return content;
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
      throw new AgentConfigParityError(code, 400);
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
    throw new AgentConfigParityError('invalid_plugin_defaults', 400);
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
    throw new AgentConfigParityError('invalid_managed_parts', 400);
  }
  const update = rawUpdate as Record<string, unknown>;
  if ('allow' in update || 'deny' in update) {
    throw new AgentConfigParityError('invalid_managed_parts', 400);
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
  return withinLimit(response, PLUGIN_AGENT_CONFIG_LIMITS.maxResponseBytes, 'managed_parts_too_large');
}

/** Writes and deletes one kind of saved text by name: the name is checked first, then the content, the place on disk and the plugin it belongs to. */
function sourceEntries<Named extends object>(
  kind: 'skill' | 'agent template',
  invalidName: string,
  named: (name: string) => Named,
  writer: 'writeSourceSkillContent' | 'writeSourceAgentTemplateContent',
  remover: 'deleteSourceSkill' | 'deleteSourceAgentTemplate',
) {
  const assertName = (name: string): void => {
    if (!isProviderSkillName(name)) throw new AgentConfigParityError(invalidName, 400);
  };
  return {
    write: async (deps: PluginAgentConfigHostDeps, project: PluginAgentConfigProjectRef, name: string, rawContent: unknown) => {
      assertName(name);
      const content = assertSafeContent(rawContent);
      await assertSafeSourceEntry(project.path, name, kind, invalidName);
      await assertSourceEntryPluginAuthorized(deps, name);
      await deps[writer](project.path, name, content);
      return { version: 1 as const, projectId: project.id, ...named(name), saved: true as const };
    },
    remove: async (deps: PluginAgentConfigHostDeps, project: PluginAgentConfigProjectRef, name: string) => {
      assertName(name);
      await assertSafeSourceEntry(project.path, name, kind, invalidName);
      await assertSourceEntryPluginAuthorized(deps, name);
      await deps[remover](project.path, name);
      return { version: 1 as const, projectId: project.id, ...named(name), deleted: true as const };
    },
  };
}

export const { write: writeSourceSkillForRemote, remove: deleteSourceSkillForRemote } = sourceEntries(
  'skill', 'invalid_skill_name', (skillName) => ({ skillName }), 'writeSourceSkillContent', 'deleteSourceSkill',
);
export const { write: writeSourceAgentTemplateForRemote, remove: deleteSourceAgentTemplateForRemote } = sourceEntries(
  'agent template', 'invalid_template_name', (agentName) => ({ agentName }), 'writeSourceAgentTemplateContent', 'deleteSourceAgentTemplate',
);
