/**
 * Host side of PR 2 remote parity routes (#4667):
 * - GET    /api/v1/projects/:id/agents/:id/mcp-servers
 * - DELETE /api/v1/projects/:id/agents/:id/skills/:skillName
 * - GET    /api/v1/projects/:id/config-breakdown
 * - POST   /api/v1/projects/:id/config-breakdown/remove
 *
 * Reuses the exact same host functions as local IPC handlers while enforcing
 * strict name/path validation, symlink refusal, and secret redaction.
 */
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { isDisposedAgent } from '../../shared/agent-helpers';
import { isValidPluginId } from '../../shared/manifest-validator';
import {
  AGENT_CONFIG_PARITY_LIMITS,
  expectedRemovalValueForItem,
  isValidRemoteRemovalExpectedValue,
  isValidRemoteRemovalItemId,
  type RemoteDeleteSkillResponse,
  type RemoteMcpServersResponse,
  type RemoteProjectConfigBreakdownResponse,
  type RemoteRemovePluginInjectionResponse,
} from '../../shared/remote-agent-config-parity';
import { isProviderSkillName } from '../../shared/remote-agent-provider-skills';
import { MANAGED_SKILLS_MANIFEST, skillsFolderOf } from '../../shared/skills-folder';
import type { DurableAgentConfig, McpServerEntry, ProjectConfigBreakdown, ProvenancedConfigItem } from '../../shared/types';
import { isSecretKey, REDACTED, redactSecretValues } from '../telemetry/diag-redaction';
import type { SettingsConventions } from './agent-settings-service';
import { isSecretEnvName } from './asset-catalog/validation';
import { PluginInjectionRemovalError, type RemovePluginInjectionOptions } from './config-provenance-service';

const SECRET_FLAG_RE = /^--?([A-Za-z][\w-]*)(?:=(.*))?$/;
const SECRET_FLAG_NAME_RE = /^(?:pass|pwd|pat|cred|creds|key)$/i;

export class AgentConfigParityError extends Error {
  constructor(readonly code: string, readonly statusCode: number) {
    super(code);
  }
}

export interface AgentConfigParityProjectRef {
  id: string;
  path: string;
}

export interface AgentConfigParityHostDeps {
  getDurableConfig: (projectPath: string, agentId: string) => Promise<DurableAgentConfig | null>;
  resolveOrchestrator: (projectPath: string, orchestrator?: string) => Promise<{ id: string; conventions: SettingsConventions }>;
  withAgentTransition: <T>(agentId: string, fn: () => Promise<T>) => Promise<T>;
  readMcpConfig: (worktreePath: string, conv?: SettingsConventions) => Promise<McpServerEntry[]>;
  deleteSkill: (worktreePath: string, skillName: string, conv?: SettingsConventions) => Promise<void>;
  getProjectConfigBreakdown: (projectPath: string, knownPluginIds: string[]) => Promise<ProjectConfigBreakdown>;
  removePluginInjectionItem: (projectPath: string, itemId: string, options?: RemovePluginInjectionOptions) => Promise<boolean>;
}

function isSecretFlagName(name: string): boolean {
  const stripped = name.replace(/^--?/, '');
  return isSecretKey(name) || isSecretKey(stripped) || SECRET_FLAG_NAME_RE.test(stripped) || isSecretEnvName(stripped);
}

function redactArgs(args: readonly string[] | undefined): string[] | undefined {
  if (!args) return undefined;
  const out: string[] = [];
  let redactNext = false;
  for (const arg of args) {
    if (redactNext) {
      out.push(arg ? REDACTED : arg);
      redactNext = false;
      continue;
    }
    const match = SECRET_FLAG_RE.exec(arg);
    if (match && isSecretFlagName(match[1])) {
      if (match[2] !== undefined) {
        const prefix = arg.slice(0, arg.indexOf('=') + 1);
        out.push(match[2] ? `${prefix}${REDACTED}` : arg);
      } else {
        out.push(arg);
        redactNext = true;
      }
      continue;
    }
    out.push(redactSecretValues(arg));
  }
  return out;
}

function redactEnv(env: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!env) return env;
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(env)) {
    if (typeof val !== 'string') {
      out[key] = val;
    } else if (val && (isSecretKey(key) || isSecretEnvName(key))) {
      out[key] = REDACTED;
    } else {
      out[key] = redactSecretValues(val);
    }
  }
  return out;
}

export function redactMcpServerEntryForRemote(entry: McpServerEntry): McpServerEntry {
  return {
    ...entry,
    command: redactSecretValues(entry.command),
    ...(entry.args !== undefined ? { args: redactArgs(entry.args) } : {}),
    ...(entry.env !== undefined ? { env: redactEnv(entry.env) } : {}),
  };
}

function redactUnknownObjectSecrets(value: unknown): unknown {
  if (typeof value === 'string') return redactSecretValues(value);
  if (Array.isArray(value)) return value.map((item) => redactUnknownObjectSecrets(item));
  if (!value || typeof value !== 'object') return value;
  const obj = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(obj)) {
    if (key === 'args' && Array.isArray(val) && val.every((x) => typeof x === 'string')) {
      out[key] = redactArgs(val as string[]);
    } else if (key === 'env' && val && typeof val === 'object' && !Array.isArray(val)) {
      out[key] = redactEnv(val as Record<string, string>);
    } else if (typeof val === 'string' && val && (isSecretKey(key) || isSecretEnvName(key))) {
      out[key] = REDACTED;
    } else {
      out[key] = redactUnknownObjectSecrets(val);
    }
  }
  return out;
}

function redactMcpServerValueJson(rawJson: string): string {
  try {
    const parsed: unknown = JSON.parse(rawJson);
    return JSON.stringify(redactUnknownObjectSecrets(parsed), null, 2);
  } catch {
    return redactSecretValues(rawJson);
  }
}

function toProjectRelativePath(projectPath: string | undefined, rawPath: string): string {
  if (!rawPath) return '';
  if (!path.isAbsolute(rawPath)) {
    const normalized = rawPath.replace(/\\/g, '/');
    if (normalized === '..' || normalized.startsWith('../') || normalized.includes('/../')) return '';
    return normalized;
  }
  if (!projectPath) return '';
  const rel = path.relative(path.resolve(projectPath), path.resolve(rawPath));
  if (!rel || rel === '.' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return '';
  }
  return rel.split(path.sep).join('/');
}

export function redactProjectConfigBreakdownForRemote(
  breakdown: ProjectConfigBreakdown,
  projectPath?: string,
): ProjectConfigBreakdown {
  return {
    userInstructions: redactSecretValues(breakdown.userInstructions),
    pluginInstructionBlocks: breakdown.pluginInstructionBlocks.map((item) => ({
      ...item,
      value: redactSecretValues(item.value),
    })),
    allowRules: breakdown.allowRules.map((item) => ({ ...item })),
    denyRules: breakdown.denyRules.map((item) => ({ ...item })),
    skills: breakdown.skills.map((item) => ({
      ...item,
      value: toProjectRelativePath(projectPath, item.value),
    })),
    agentTemplates: breakdown.agentTemplates.map((item) => ({
      ...item,
      value: toProjectRelativePath(projectPath, item.value),
    })),
    mcpServers: breakdown.mcpServers.map((item) => ({
      ...item,
      value: redactMcpServerValueJson(item.value),
    })),
    orphanedPluginIds: [...breakdown.orphanedPluginIds],
  };
}

export function validateRemovalItemId(itemId: unknown): string {
  if (!isValidRemoteRemovalItemId(itemId)) {
    throw new AgentConfigParityError('invalid_item_id', 400);
  }
  return itemId;
}

export function validateRemovalExpectedValue(expectedValue: unknown): string {
  if (!isValidRemoteRemovalExpectedValue(expectedValue)) {
    throw new AgentConfigParityError('invalid_expected_value', 400);
  }
  return expectedValue;
}

export async function readMcpServersForRemote(
  deps: AgentConfigParityHostDeps,
  project: AgentConfigParityProjectRef,
  agentId: string,
): Promise<RemoteMcpServersResponse> {
  const agent = await deps.getDurableConfig(project.path, agentId);
  if (!agent || agent.creation || isDisposedAgent(agent)) {
    throw new AgentConfigParityError('agent_not_found', 404);
  }
  const provider = await deps.resolveOrchestrator(project.path, agent.orchestrator);
  const worktreePath = agent.worktreePath || project.path;
  const rawServers = await deps.readMcpConfig(worktreePath, provider.conventions);
  // Match the existing remote mcp-config route policy: exclude global/managed servers.
  const servers = rawServers
    .filter((entry) => entry.scope === 'project')
    .map(redactMcpServerEntryForRemote);
  const response: RemoteMcpServersResponse = {
    version: 1,
    projectId: project.id,
    agentId,
    servers,
  };
  if (Buffer.byteLength(JSON.stringify(response)) > AGENT_CONFIG_PARITY_LIMITS.maxResponseBytes) {
    throw new AgentConfigParityError('mcp_servers_too_large', 413);
  }
  return response;
}

const MANAGED_MANIFEST_MAX_BYTES = 64 * 1024;

/**
 * Read lowercase skill names listed in `.clubhouse-managed-skills.json`.
 * Missing manifest means no managed skills; an unreadable, symlinked, or malformed
 * manifest fails closed so managed skills are never silently deleted.
 */
async function readManagedSkillNames(skillsDir: string): Promise<Set<string>> {
  const manifestPath = path.join(skillsDir, MANAGED_SKILLS_MANIFEST);
  let stat: fs.Stats;
  try {
    stat = await fsp.lstat(manifestPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return new Set();
    throw new AgentConfigParityError('managed_skills_manifest_invalid', 409);
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MANAGED_MANIFEST_MAX_BYTES) {
    throw new AgentConfigParityError('managed_skills_manifest_invalid', 409);
  }
  let handle: fsp.FileHandle;
  try {
    handle = await fsp.open(manifestPath, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch {
    throw new AgentConfigParityError('managed_skills_manifest_invalid', 409);
  }
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.size > MANAGED_MANIFEST_MAX_BYTES) {
      throw new AgentConfigParityError('managed_skills_manifest_invalid', 409);
    }
    const raw = (await handle.readFile({ encoding: 'utf8' }));
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new AgentConfigParityError('managed_skills_manifest_invalid', 409);
    }
    const skills = (parsed as { skills?: unknown }).skills;
    if (!Array.isArray(skills) || skills.length > 4096 || !skills.every(isProviderSkillName)) {
      throw new AgentConfigParityError('managed_skills_manifest_invalid', 409);
    }
    return new Set(skills.map((name) => name.toLowerCase()));
  } catch (err) {
    if (err instanceof AgentConfigParityError) throw err;
    throw new AgentConfigParityError('managed_skills_manifest_invalid', 409);
  } finally {
    await handle.close();
  }
}

/**
 * Verify `entryName` stays lexically inside `parentDir` and neither `parentDir` nor the
 * leaf entry is a symbolic link. Note: this checks parent and leaf `lstat` only; full
 * canonical-root ancestor verification and dev/ino pinning across deletion will reuse
 * the shared helper once #4865 lands on main.
 */
async function assertContainedNonSymlinkTarget(parentDir: string, entryName: string, code: string): Promise<void> {
  const resolvedParent = path.resolve(parentDir);
  const resolvedTarget = path.resolve(resolvedParent, entryName);
  const rel = path.relative(resolvedParent, resolvedTarget);
  if (!rel || rel === '.' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel) || rel !== entryName) {
    throw new AgentConfigParityError(code, 400);
  }
  for (const candidate of [resolvedParent, resolvedTarget]) {
    try {
      const stat = await fsp.lstat(candidate);
      if (stat.isSymbolicLink()) {
        throw new AgentConfigParityError(code, 400);
      }
    } catch (err) {
      if (err instanceof AgentConfigParityError) throw err;
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT' && (err as NodeJS.ErrnoException).code !== 'ENOTDIR') {
        throw err;
      }
    }
  }
}

export async function deleteSkillForRemote(
  deps: AgentConfigParityHostDeps,
  project: AgentConfigParityProjectRef,
  agentId: string,
  skillName: string,
): Promise<RemoteDeleteSkillResponse> {
  if (!isProviderSkillName(skillName)) {
    throw new AgentConfigParityError('invalid_skill_name', 400);
  }
  return deps.withAgentTransition(agentId, async () => {
    const agent = await deps.getDurableConfig(project.path, agentId);
    if (!agent || agent.creation || isDisposedAgent(agent)) {
      throw new AgentConfigParityError('agent_not_found', 404);
    }
    const provider = await deps.resolveOrchestrator(project.path, agent.orchestrator);
    const worktreePath = agent.worktreePath || project.path;
    const skillsDir = path.join(worktreePath, skillsFolderOf(provider.conventions));
    await assertContainedNonSymlinkTarget(skillsDir, skillName, 'invalid_skill_name');
    const managedNames = await readManagedSkillNames(skillsDir);
    if (managedNames.has(skillName.toLowerCase())) {
      throw new AgentConfigParityError('managed_skill_refused', 403);
    }
    await deps.deleteSkill(worktreePath, skillName, provider.conventions);
    return {
      version: 1,
      projectId: project.id,
      agentId,
      skillName,
      deleted: true,
    };
  });
}

export async function readProjectConfigBreakdownForRemote(
  deps: AgentConfigParityHostDeps,
  project: AgentConfigParityProjectRef,
  knownPluginIds: readonly string[],
): Promise<RemoteProjectConfigBreakdownResponse> {
  if (
    knownPluginIds.length > AGENT_CONFIG_PARITY_LIMITS.maxKnownPluginIds
    || knownPluginIds.some((id) => !isValidPluginId(id))
  ) {
    throw new AgentConfigParityError('invalid_query', 400);
  }
  const raw = await deps.getProjectConfigBreakdown(project.path, [...knownPluginIds]);
  const breakdown = redactProjectConfigBreakdownForRemote(raw, project.path);
  const response: RemoteProjectConfigBreakdownResponse = {
    version: 1,
    projectId: project.id,
    breakdown,
  };
  if (Buffer.byteLength(JSON.stringify(response)) > AGENT_CONFIG_PARITY_LIMITS.maxResponseBytes) {
    throw new AgentConfigParityError('config_breakdown_too_large', 413);
  }
  return response;
}

function findBreakdownItem(breakdown: ProjectConfigBreakdown, itemId: string): ProvenancedConfigItem | undefined {
  if (itemId.startsWith('instructions:plugin:')) {
    return breakdown.pluginInstructionBlocks.find((item) => item.id === itemId);
  }
  if (itemId.startsWith('allow-rule:')) {
    return breakdown.allowRules.find((item) => item.id === itemId);
  }
  if (itemId.startsWith('deny-rule:')) {
    return breakdown.denyRules.find((item) => item.id === itemId);
  }
  if (itemId.startsWith('skill:')) {
    return breakdown.skills.find((item) => item.id === itemId);
  }
  if (itemId.startsWith('agent-template:')) {
    return breakdown.agentTemplates.find((item) => item.id === itemId);
  }
  if (itemId.startsWith('mcp:')) {
    return breakdown.mcpServers.find((item) => item.id === itemId);
  }
  return undefined;
}

export async function removePluginInjectionItemForRemote(
  deps: AgentConfigParityHostDeps,
  project: AgentConfigParityProjectRef,
  rawItemId: unknown,
  rawExpectedValue: unknown,
): Promise<RemoteRemovePluginInjectionResponse> {
  const itemId = validateRemovalItemId(rawItemId);
  const expectedValue = validateRemovalExpectedValue(rawExpectedValue);

  // Reload live breakdown on host and refuse unless the target is plugin-owned and matches expectedValue.
  const breakdown = await deps.getProjectConfigBreakdown(project.path, []);
  const current = findBreakdownItem(breakdown, itemId);
  if (!current) {
    throw new AgentConfigParityError('breakdown_item_stale', 409);
  }
  if (current.provenance.source !== 'plugin') {
    throw new AgentConfigParityError('not_plugin_item', 403);
  }
  if (expectedRemovalValueForItem(current) !== expectedValue) {
    throw new AgentConfigParityError('breakdown_item_stale', 409);
  }

  if (itemId.startsWith('skill:')) {
    const skillName = itemId.slice('skill:'.length);
    await assertContainedNonSymlinkTarget(path.join(project.path, '.clubhouse', 'skills'), skillName, 'invalid_item_id');
  } else if (itemId.startsWith('agent-template:')) {
    const templateName = itemId.slice('agent-template:'.length);
    await assertContainedNonSymlinkTarget(path.join(project.path, '.clubhouse', 'agents'), `${templateName}.md`, 'invalid_item_id');
  }

  let removed: boolean;
  try {
    removed = await deps.removePluginInjectionItem(project.path, itemId, { expectedValue, pluginOnly: true });
  } catch (err) {
    if (err instanceof PluginInjectionRemovalError) {
      throw new AgentConfigParityError(err.code, err.code === 'not_plugin_item' ? 403 : 409);
    }
    throw err;
  }
  if (!removed) {
    throw new AgentConfigParityError('breakdown_item_stale', 409);
  }
  return {
    version: 1,
    projectId: project.id,
    itemId,
    removed,
  };
}
