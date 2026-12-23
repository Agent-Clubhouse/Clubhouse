/**
 * Host side of GET/PATCH /api/v1/projects/:id/agents/:id/durable-config (#4667).
 *
 * Reads and partially updates a durable agent's saved record through the same
 * host functions and validation as local `agent:get-durable-config` and
 * `agent:update-durable-config`. Secret MCP values and embedded secret tokens
 * are redacted on read, and partial writes preserve unset fields and saved
 * legacy values.
 */
import { isDeepStrictEqual } from 'node:util';
import { isAccessLevel, isLegacyFreeAgent } from '../../shared/agent-access';
import { isDisposedAgent, isEffortValue } from '../../shared/agent-helpers';
import {
  DURABLE_CONFIG_LIMITS,
  REMOTE_DURABLE_CONFIG_PATCH_KEYS,
  type RemoteDurableConfigPatch,
  type RemoteDurableConfigResponse,
  type RemoteMcpConfigsPatch,
  type RemoteQuickAgentDefaultsPatch,
} from '../../shared/remote-durable-config';
import type { DurableAgentConfig, DurableConfigUpdates, QuickAgentDefaults, SourceControlProvider } from '../../shared/types';
import { REDACTED } from '../telemetry/diag-redaction';
import type { ManagedSetupCommitPrecondition } from './agent-config';
import { AgentConfigParityError, withinLimit } from './annex-agent-config-parity';
import {
  redactDurableConfigForRemote,
  redactMcpConfigsForRemote,
  redactMcpFlagValue,
} from './remote-durable-config-redaction';
import { isPlainRecord } from '../../shared/records';

export { redactDurableConfigForRemote, redactMcpConfigsForRemote };

const ALLOWED_PATCH_KEYS = new Set<string>(REMOTE_DURABLE_CONFIG_PATCH_KEYS);
const ALLOWED_QUICK_KEYS = new Set(['systemPrompt', 'allowedTools', 'defaultModel', 'access', 'freeAgentMode']);
const COMMAND_KEYS = ['mission', 'buildCommand', 'testCommand', 'lintCommand'] as const;
const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SOURCE_CONTROL_PROVIDERS = new Set<SourceControlProvider>(['github', 'azure-devops']);

export interface DurableConfigHostDeps {
  getDurableConfig: (projectPath: string, agentId: string, options?: { forLaunch: boolean }) => Promise<DurableAgentConfig | null>;
  updateDurableConfig: (
    projectPath: string,
    agentId: string,
    updates: DurableConfigUpdates,
    precondition?: ManagedSetupCommitPrecondition,
  ) => Promise<void>;
  withSavedAccess: <T extends DurableAgentConfig>(record: T, projectPath?: string) => T;
}

export interface DurableConfigProjectRef {
  id: string;
  path: string;
}

const invalidUpdate = () => new AgentConfigParityError('invalid_update', 400);

/** An object with some of these fields and no others. */
function patchObject(raw: unknown, allowed: ReadonlySet<string>): Record<string, unknown> {
  if (!isPlainRecord(raw)) throw invalidUpdate();
  const keys = Object.keys(raw);
  if (keys.length === 0 || keys.some((k) => !allowed.has(k) || FORBIDDEN_OBJECT_KEYS.has(k))) throw invalidUpdate();
  return raw;
}

/** The sent value, where null clears what is saved. */
function clearable<T>(value: unknown, valid: (value: unknown) => value is T): T | null {
  if (value === null) return null;
  if (valid(value)) return value;
  throw invalidUpdate();
}

const safeString = (maxLength: number) => (value: unknown): value is string =>
  typeof value === 'string' && value.length <= maxLength && !value.includes('\0');
const listOf = (maxItems: number, valid: (item: unknown) => boolean) => (value: unknown): value is string[] =>
  Array.isArray(value) && value.length <= maxItems && value.every(valid);
const mcpKey = (value: unknown): value is string => value !== '' && safeString(DURABLE_CONFIG_LIMITS.maxMcpKeyLength)(value);
const sourceControlProvider = (value: unknown): value is SourceControlProvider => SOURCE_CONTROL_PROVIDERS.has(value as SourceControlProvider);

function validateQuickDefaultsPatch(sent: unknown): RemoteQuickAgentDefaultsPatch {
  const raw = patchObject(sent, ALLOWED_QUICK_KEYS);
  const patch: RemoteQuickAgentDefaultsPatch = {};
  if ('systemPrompt' in raw) patch.systemPrompt = clearable(raw.systemPrompt, safeString(DURABLE_CONFIG_LIMITS.maxPromptLength));
  if ('defaultModel' in raw) patch.defaultModel = clearable(raw.defaultModel, safeString(DURABLE_CONFIG_LIMITS.maxModelLength));
  if ('allowedTools' in raw) {
    patch.allowedTools = clearable(raw.allowedTools, listOf(DURABLE_CONFIG_LIMITS.maxAllowedTools, safeString(DURABLE_CONFIG_LIMITS.maxToolLength)));
  }
  if ('access' in raw) patch.access = clearable(raw.access, isAccessLevel);
  if ('freeAgentMode' in raw) {
    if (typeof raw.freeAgentMode !== 'boolean') throw invalidUpdate();
    patch.freeAgentMode = raw.freeAgentMode;
  }
  return patch;
}

/** The entries of an object with at most `max` safe keys. */
function mcpEntries(raw: unknown, max: number): [string, unknown][] {
  if (!isPlainRecord(raw)) throw invalidUpdate();
  const entries = Object.entries(raw);
  if (entries.length > max || entries.some(([key]) => !mcpKey(key) || FORBIDDEN_OBJECT_KEYS.has(key))) throw invalidUpdate();
  return entries;
}

function validateMcpConfigsPatch(raw: unknown): RemoteMcpConfigsPatch {
  if (raw === null) return null;
  const out: Record<string, Record<string, string | null> | null> = {};
  for (const [serverId, flags] of mcpEntries(raw, DURABLE_CONFIG_LIMITS.maxMcpServers)) {
    out[serverId] = flags === null ? null : Object.fromEntries(mcpEntries(flags, DURABLE_CONFIG_LIMITS.maxMcpFlagsPerServer)
      .map(([flag, value]) => [flag, clearable(value, safeString(DURABLE_CONFIG_LIMITS.maxMcpValueLength))]));
  }
  return out;
}

export function validateRemoteDurableConfigPatch(sent: unknown): RemoteDurableConfigPatch {
  const raw = patchObject(sent, ALLOWED_PATCH_KEYS);
  const patch: RemoteDurableConfigPatch = {};
  if ('quickAgentDefaults' in raw) patch.quickAgentDefaults = validateQuickDefaultsPatch(raw.quickAgentDefaults);
  if ('mcpIds' in raw) patch.mcpIds = clearable(raw.mcpIds, listOf(DURABLE_CONFIG_LIMITS.maxMcpServers, mcpKey));
  if ('mcpConfigs' in raw) patch.mcpConfigs = validateMcpConfigsPatch(raw.mcpConfigs);
  if ('effort' in raw) patch.effort = clearable(raw.effort, isEffortValue);
  for (const key of COMMAND_KEYS) {
    if (key in raw) patch[key] = clearable(raw[key], safeString(DURABLE_CONFIG_LIMITS.maxCommandLength));
  }
  if ('sourceControlProvider' in raw) patch.sourceControlProvider = clearable(raw.sourceControlProvider, sourceControlProvider);
  return patch;
}

/**
 * Build a minimal DurableConfigUpdates from a validated partial patch and the
 * existing saved record so omitted fields and legacy fields are never dropped.
 */
export function mergeDurableConfigPatch(
  existing: DurableAgentConfig,
  patch: RemoteDurableConfigPatch,
): DurableConfigUpdates {
  const updates: DurableConfigUpdates = {};

  if (patch.quickAgentDefaults !== undefined) {
    const merged: QuickAgentDefaults = existing.quickAgentDefaults ? structuredClone(existing.quickAgentDefaults) : {};
    const q = patch.quickAgentDefaults;
    if ('systemPrompt' in q) {
      if (q.systemPrompt && q.systemPrompt.trim()) merged.systemPrompt = q.systemPrompt;
      else delete merged.systemPrompt;
    }
    if ('allowedTools' in q) {
      if (q.allowedTools && q.allowedTools.length > 0) merged.allowedTools = [...q.allowedTools];
      else delete merged.allowedTools;
    }
    if ('defaultModel' in q) {
      if (q.defaultModel && q.defaultModel.trim() && q.defaultModel.trim() !== 'default') merged.defaultModel = q.defaultModel.trim();
      else delete merged.defaultModel;
    }
    if ('access' in q) {
      if (q.access) {
        merged.access = q.access;
        if (isLegacyFreeAgent(q.access)) merged.freeAgentMode = true;
        else delete merged.freeAgentMode;
      } else {
        delete merged.access;
      }
    }
    if ('freeAgentMode' in q) {
      if (q.freeAgentMode) merged.freeAgentMode = true;
      else delete merged.freeAgentMode;
    }
    updates.quickAgentDefaults = merged;
  }

  if (patch.mcpIds !== undefined) {
    updates.mcpIds = patch.mcpIds === null ? null : [...patch.mcpIds];
  }

  if (patch.mcpConfigs !== undefined) {
    if (patch.mcpConfigs === null) {
      updates.mcpConfigs = null;
    } else {
      const merged: Record<string, Record<string, string>> = existing.mcpConfigs ? structuredClone(existing.mcpConfigs) : {};
      for (const [serverId, flagPatch] of Object.entries(patch.mcpConfigs)) {
        if (flagPatch === null) {
          delete merged[serverId];
          continue;
        }
        const entry = { ...(merged[serverId] ?? {}) };
        for (const [flag, val] of Object.entries(flagPatch)) {
          if (val === null || val === '') {
            delete entry[flag];
          } else if (val === REDACTED && flag in entry && redactMcpFlagValue(flag, entry[flag]) !== entry[flag]) {
            // Preserve the existing secret value when a UI round-trips the redacted sentinel.
          } else {
            entry[flag] = val;
          }
        }
        if (Object.keys(entry).length > 0) merged[serverId] = entry;
        else delete merged[serverId];
      }
      updates.mcpConfigs = Object.keys(merged).length > 0 ? merged : null;
    }
  }

  if (patch.effort !== undefined) updates.effort = patch.effort;
  for (const key of COMMAND_KEYS) {
    if (key in patch) updates[key] = patch[key] ?? '';
  }
  if (patch.sourceControlProvider !== undefined) updates.sourceControlProvider = patch.sourceControlProvider;

  return updates;
}

/** The saved record as another computer may see it. */
function durableConfigResponse(
  deps: DurableConfigHostDeps,
  project: DurableConfigProjectRef,
  agentId: string,
  config: DurableAgentConfig | null,
): RemoteDurableConfigResponse {
  if (!config || isDisposedAgent(config)) throw new AgentConfigParityError('agent_not_found', 404);
  const response: RemoteDurableConfigResponse = {
    version: 1,
    projectId: project.id,
    agentId,
    config: redactDurableConfigForRemote(deps.withSavedAccess(config, project.path)),
  };
  return withinLimit(response, DURABLE_CONFIG_LIMITS.maxResponseBytes, 'durable_config_too_large');
}

export async function readDurableConfigForRemote(
  deps: DurableConfigHostDeps,
  project: DurableConfigProjectRef,
  agentId: string,
  forLaunch: boolean,
): Promise<RemoteDurableConfigResponse> {
  const config = await deps.getDurableConfig(project.path, agentId, ...(forLaunch ? [{ forLaunch: true }] : []));
  return durableConfigResponse(deps, project, agentId, config);
}

export async function updateDurableConfigForRemote(
  deps: DurableConfigHostDeps,
  project: DurableConfigProjectRef,
  agentId: string,
  rawPatch: unknown,
): Promise<RemoteDurableConfigResponse> {
  const patch = validateRemoteDurableConfigPatch(rawPatch);
  const existing = await deps.getDurableConfig(project.path, agentId);
  if (!existing || isDisposedAgent(existing)) throw new AgentConfigParityError('agent_not_found', 404);
  const updates = mergeDurableConfigPatch(existing, patch);
  const needsMergePrecondition = patch.quickAgentDefaults !== undefined || patch.mcpConfigs !== undefined;
  const precondition: ManagedSetupCommitPrecondition | undefined = needsMergePrecondition
    ? {
      prepare: async () => undefined,
      check: (latest) => {
        if (
          latest.createdAt !== existing.createdAt
          || (patch.quickAgentDefaults !== undefined && !isDeepStrictEqual(latest.quickAgentDefaults, existing.quickAgentDefaults))
          || (patch.mcpConfigs !== undefined && !isDeepStrictEqual(latest.mcpConfigs, existing.mcpConfigs))
        ) {
          throw new AgentConfigParityError('durable_config_stale', 409);
        }
      },
    }
    : undefined;
  await deps.updateDurableConfig(project.path, agentId, updates, precondition);
  const saved = await deps.getDurableConfig(project.path, agentId);
  return durableConfigResponse(deps, project, agentId, saved);
}
