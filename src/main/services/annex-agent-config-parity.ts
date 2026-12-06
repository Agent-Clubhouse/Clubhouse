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
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { isDisposedAgent } from '../../shared/agent-helpers';
import { isValidPluginId } from '../../shared/manifest-validator';
import {
  AGENT_CONFIG_PARITY_LIMITS,
  isValidRemoteRemovalItemId,
  type RemoteDeleteSkillResponse,
  type RemoteMcpServersResponse,
  type RemoteProjectConfigBreakdownResponse,
  type RemoteRemovePluginInjectionResponse,
} from '../../shared/remote-agent-config-parity';
import { isProviderSkillName } from '../../shared/remote-agent-provider-skills';
import { skillsFolderOf } from '../../shared/skills-folder';
import type { DurableAgentConfig, McpServerEntry, ProjectConfigBreakdown } from '../../shared/types';
import { isSecretKey, REDACTED, redactSecretValues } from '../telemetry/diag-redaction';
import type { SettingsConventions } from './agent-settings-service';
import { isSecretEnvName } from './asset-catalog/validation';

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
  removePluginInjectionItem: (projectPath: string, itemId: string) => Promise<boolean>;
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

export function redactProjectConfigBreakdownForRemote(breakdown: ProjectConfigBreakdown): ProjectConfigBreakdown {
  return {
    userInstructions: redactSecretValues(breakdown.userInstructions),
    pluginInstructionBlocks: breakdown.pluginInstructionBlocks.map((item) => ({
      ...item,
      value: redactSecretValues(item.value),
    })),
    allowRules: breakdown.allowRules.map((item) => ({ ...item })),
    denyRules: breakdown.denyRules.map((item) => ({ ...item })),
    skills: breakdown.skills.map((item) => ({ ...item })),
    agentTemplates: breakdown.agentTemplates.map((item) => ({ ...item })),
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
  const servers = rawServers.map(redactMcpServerEntryForRemote);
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

/** Verify `targetDir` stays strictly inside `parentDir` and is not a symbolic link. */
async function assertContainedNonSymlinkTarget(parentDir: string, entryName: string, code: string): Promise<void> {
  const resolvedParent = path.resolve(parentDir);
  const resolvedTarget = path.resolve(resolvedParent, entryName);
  const rel = path.relative(resolvedParent, resolvedTarget);
  if (!rel || rel === '.' || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel) || rel !== entryName) {
    throw new AgentConfigParityError(code, 400);
  }
  try {
    const stat = await fsp.lstat(resolvedTarget);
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
  const breakdown = redactProjectConfigBreakdownForRemote(raw);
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

export async function removePluginInjectionItemForRemote(
  deps: AgentConfigParityHostDeps,
  project: AgentConfigParityProjectRef,
  rawItemId: unknown,
): Promise<RemoteRemovePluginInjectionResponse> {
  const itemId = validateRemovalItemId(rawItemId);
  const removed = await deps.removePluginInjectionItem(project.path, itemId);
  return {
    version: 1,
    projectId: project.id,
    itemId,
    removed,
  };
}
