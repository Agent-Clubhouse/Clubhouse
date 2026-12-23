/**
 * Host side of PR 2 remote parity routes (#4667):
 * - GET    /api/v1/projects/:id/agents/:id/mcp-servers
 * - DELETE /api/v1/projects/:id/agents/:id/skills/:skillName
 * - GET    /api/v1/projects/:id/config-breakdown
 *
 * Reuses the exact same host functions as local IPC handlers while enforcing
 * strict name/path validation, symlink refusal, and secret redaction.
 */
import { redactArgs, redactEnv } from './annex-config-format';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { isDisposedAgent } from '../../shared/agent-helpers';
import { isValidPluginId } from '../../shared/manifest-validator';
import {
  AGENT_CONFIG_PARITY_LIMITS,
  type RemoteDeleteSkillResponse,
  type RemoteMcpServersResponse,
  type RemoteProjectConfigBreakdownResponse,
} from '../../shared/remote-agent-config-parity';
import { isProviderSkillName } from '../../shared/remote-agent-provider-skills';
import { MANAGED_SKILLS_MANIFEST, skillsFolderOf } from '../../shared/skills-folder';
import type { DurableAgentConfig, McpServerEntry, ProjectConfigBreakdown } from '../../shared/types';
import { isSecretKey, REDACTED, redactSecretValues } from '../telemetry/diag-redaction';
import {
  InvalidEntryNameError,
  InvalidEntryPathError,
  assertSafeExistingEntryTarget,
  splitSafeEntrySubdir,
  type SettingsConventions,
} from './agent-settings-service';
import { isSecretEnvName } from './asset-catalog/validation';

/** A refusal of the saved-setup routes, with its answer. */
export class AgentConfigParityError extends Error {
  constructor(readonly code: string, readonly statusCode: number) {
    super(code);
  }
}

/** `response`, unless it is too large to send. */
export function withinLimit<T>(response: T, maxBytes: number, tooLarge: string): T {
  if (Buffer.byteLength(JSON.stringify(response)) > maxBytes) throw new AgentConfigParityError(tooLarge, 413);
  return response;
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

export function redactMcpServerValueJson(rawJson: string): string {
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
  return withinLimit(response, AGENT_CONFIG_PARITY_LIMITS.maxResponseBytes, 'mcp_servers_too_large');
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

export function isEntryValidationError(err: unknown, kind: 'skill' | 'agent template'): boolean {
  return (err instanceof InvalidEntryNameError || err instanceof InvalidEntryPathError)
    && err.kind === kind;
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
    let canonicalSkillsDir: string | null;
    try {
      const rootSegments = splitSafeEntrySubdir(skillsFolderOf(provider.conventions), 'skill');
      canonicalSkillsDir = await assertSafeExistingEntryTarget(worktreePath, rootSegments, skillName, 'skill');
    } catch (err) {
      if (isEntryValidationError(err, 'skill')) {
        throw new AgentConfigParityError('invalid_skill_name', 400);
      }
      throw err;
    }
    if (canonicalSkillsDir) {
      const managedNames = await readManagedSkillNames(canonicalSkillsDir);
      if (managedNames.has(skillName.toLowerCase())) {
        throw new AgentConfigParityError('managed_skill_refused', 403);
      }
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
  return withinLimit(response, AGENT_CONFIG_PARITY_LIMITS.maxResponseBytes, 'config_breakdown_too_large');
}
