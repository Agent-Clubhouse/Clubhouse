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
import { isSecretKey, REDACTED, redactSecretValues } from '../telemetry/diag-redaction';
import type { ManagedSetupCommitPrecondition } from './agent-config';
import { isSecretEnvName } from './asset-catalog/validation';

const ALLOWED_PATCH_KEYS = new Set<string>(REMOTE_DURABLE_CONFIG_PATCH_KEYS);
const ALLOWED_QUICK_KEYS = new Set(['systemPrompt', 'allowedTools', 'defaultModel', 'access', 'freeAgentMode']);
const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SOURCE_CONTROL_PROVIDERS = new Set<SourceControlProvider>(['github', 'azure-devops']);

export class DurableConfigRouteError extends Error {
  constructor(readonly code: string, readonly statusCode: number) {
    super(code);
  }
}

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

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isSecretMcpFlag(flag: string): boolean {
  const stripped = flag.replace(/^--?/, '');
  return isSecretKey(flag) || isSecretKey(stripped) || isSecretEnvName(stripped);
}

function redactMcpFlagValue(flag: string, value: string): string {
  if (!value) return value;
  if (isSecretMcpFlag(flag)) return REDACTED;
  return redactSecretValues(value);
}

export function redactMcpConfigsForRemote(
  mcpConfigs: Record<string, Record<string, string>> | undefined,
): Record<string, Record<string, string>> | undefined {
  if (!mcpConfigs) return mcpConfigs;
  const redacted: Record<string, Record<string, string>> = {};
  for (const [serverId, flags] of Object.entries(mcpConfigs)) {
    const cleanFlags: Record<string, string> = {};
    for (const [flag, val] of Object.entries(flags)) {
      cleanFlags[flag] = typeof val === 'string' ? redactMcpFlagValue(flag, val) : val;
    }
    redacted[serverId] = cleanFlags;
  }
  return redacted;
}

export function redactDurableConfigForRemote(config: DurableAgentConfig): DurableAgentConfig {
  const copy = structuredClone(config);
  if (copy.mcpConfigs) {
    copy.mcpConfigs = redactMcpConfigsForRemote(copy.mcpConfigs);
  }
  if (typeof copy.buildCommand === 'string') copy.buildCommand = redactSecretValues(copy.buildCommand);
  if (typeof copy.testCommand === 'string') copy.testCommand = redactSecretValues(copy.testCommand);
  if (typeof copy.lintCommand === 'string') copy.lintCommand = redactSecretValues(copy.lintCommand);
  if (typeof copy.mission === 'string') copy.mission = redactSecretValues(copy.mission);
  if (copy.quickAgentDefaults && typeof copy.quickAgentDefaults.systemPrompt === 'string') {
    copy.quickAgentDefaults.systemPrompt = redactSecretValues(copy.quickAgentDefaults.systemPrompt);
  }
  return copy;
}

function validateSafeString(value: unknown, maxLength: number): string {
  if (typeof value !== 'string' || value.length > maxLength || value.includes('\0')) {
    throw new DurableConfigRouteError('invalid_update', 400);
  }
  return value;
}

function validateQuickDefaultsPatch(raw: unknown): RemoteQuickAgentDefaultsPatch {
  if (!isPlainObject(raw)) throw new DurableConfigRouteError('invalid_update', 400);
  const keys = Object.keys(raw);
  if (keys.length === 0 || keys.some((k) => !ALLOWED_QUICK_KEYS.has(k) || FORBIDDEN_OBJECT_KEYS.has(k))) {
    throw new DurableConfigRouteError('invalid_update', 400);
  }
  const patch: RemoteQuickAgentDefaultsPatch = {};
  if ('systemPrompt' in raw) {
    patch.systemPrompt = raw.systemPrompt === null ? null : validateSafeString(raw.systemPrompt, DURABLE_CONFIG_LIMITS.maxPromptLength);
  }
  if ('defaultModel' in raw) {
    patch.defaultModel = raw.defaultModel === null ? null : validateSafeString(raw.defaultModel, DURABLE_CONFIG_LIMITS.maxModelLength);
  }
  if ('allowedTools' in raw) {
    if (raw.allowedTools === null) {
      patch.allowedTools = null;
    } else if (
      Array.isArray(raw.allowedTools)
      && raw.allowedTools.length <= DURABLE_CONFIG_LIMITS.maxAllowedTools
      && raw.allowedTools.every((item) => typeof item === 'string' && item.length <= DURABLE_CONFIG_LIMITS.maxToolLength && !item.includes('\0'))
    ) {
      patch.allowedTools = [...raw.allowedTools];
    } else {
      throw new DurableConfigRouteError('invalid_update', 400);
    }
  }
  if ('access' in raw) {
    if (raw.access === null) {
      patch.access = null;
    } else if (isAccessLevel(raw.access)) {
      patch.access = raw.access;
    } else {
      throw new DurableConfigRouteError('invalid_update', 400);
    }
  }
  if ('freeAgentMode' in raw) {
    if (typeof raw.freeAgentMode !== 'boolean') throw new DurableConfigRouteError('invalid_update', 400);
    patch.freeAgentMode = raw.freeAgentMode;
  }
  return patch;
}

function validateMcpConfigsPatch(raw: unknown): RemoteMcpConfigsPatch {
  if (raw === null) return null;
  if (!isPlainObject(raw)) throw new DurableConfigRouteError('invalid_update', 400);
  const serverEntries = Object.entries(raw);
  if (serverEntries.length > DURABLE_CONFIG_LIMITS.maxMcpServers) {
    throw new DurableConfigRouteError('invalid_update', 400);
  }
  const out: Record<string, Record<string, string | null> | null> = {};
  for (const [serverId, flags] of serverEntries) {
    if (
      !serverId
      || serverId.length > DURABLE_CONFIG_LIMITS.maxMcpKeyLength
      || serverId.includes('\0')
      || FORBIDDEN_OBJECT_KEYS.has(serverId)
    ) {
      throw new DurableConfigRouteError('invalid_update', 400);
    }
    if (flags === null) {
      out[serverId] = null;
      continue;
    }
    if (!isPlainObject(flags)) throw new DurableConfigRouteError('invalid_update', 400);
    const flagEntries = Object.entries(flags);
    if (flagEntries.length > DURABLE_CONFIG_LIMITS.maxMcpFlagsPerServer) {
      throw new DurableConfigRouteError('invalid_update', 400);
    }
    const cleanFlags: Record<string, string | null> = {};
    for (const [flag, val] of flagEntries) {
      if (
        !flag
        || flag.length > DURABLE_CONFIG_LIMITS.maxMcpKeyLength
        || flag.includes('\0')
        || FORBIDDEN_OBJECT_KEYS.has(flag)
      ) {
        throw new DurableConfigRouteError('invalid_update', 400);
      }
      if (val === null) {
        cleanFlags[flag] = null;
      } else {
        cleanFlags[flag] = validateSafeString(val, DURABLE_CONFIG_LIMITS.maxMcpValueLength);
      }
    }
    out[serverId] = cleanFlags;
  }
  return out;
}

export function validateRemoteDurableConfigPatch(raw: unknown): RemoteDurableConfigPatch {
  if (!isPlainObject(raw)) throw new DurableConfigRouteError('invalid_update', 400);
  const keys = Object.keys(raw);
  if (keys.length === 0 || keys.some((k) => !ALLOWED_PATCH_KEYS.has(k) || FORBIDDEN_OBJECT_KEYS.has(k))) {
    throw new DurableConfigRouteError('invalid_update', 400);
  }
  const patch: RemoteDurableConfigPatch = {};
  if ('quickAgentDefaults' in raw) {
    patch.quickAgentDefaults = validateQuickDefaultsPatch(raw.quickAgentDefaults);
  }
  if ('mcpIds' in raw) {
    if (raw.mcpIds === null) {
      patch.mcpIds = null;
    } else if (
      Array.isArray(raw.mcpIds)
      && raw.mcpIds.length <= DURABLE_CONFIG_LIMITS.maxMcpServers
      && raw.mcpIds.every((id) => typeof id === 'string' && id.length > 0 && id.length <= DURABLE_CONFIG_LIMITS.maxMcpKeyLength && !id.includes('\0'))
    ) {
      patch.mcpIds = [...raw.mcpIds];
    } else {
      throw new DurableConfigRouteError('invalid_update', 400);
    }
  }
  if ('mcpConfigs' in raw) {
    patch.mcpConfigs = validateMcpConfigsPatch(raw.mcpConfigs);
  }
  if ('effort' in raw) {
    if (raw.effort === null) {
      patch.effort = null;
    } else if (isEffortValue(raw.effort)) {
      patch.effort = raw.effort;
    } else {
      throw new DurableConfigRouteError('invalid_update', 400);
    }
  }
  if ('mission' in raw) {
    patch.mission = raw.mission === null ? null : validateSafeString(raw.mission, DURABLE_CONFIG_LIMITS.maxCommandLength);
  }
  if ('buildCommand' in raw) {
    patch.buildCommand = raw.buildCommand === null ? null : validateSafeString(raw.buildCommand, DURABLE_CONFIG_LIMITS.maxCommandLength);
  }
  if ('testCommand' in raw) {
    patch.testCommand = raw.testCommand === null ? null : validateSafeString(raw.testCommand, DURABLE_CONFIG_LIMITS.maxCommandLength);
  }
  if ('lintCommand' in raw) {
    patch.lintCommand = raw.lintCommand === null ? null : validateSafeString(raw.lintCommand, DURABLE_CONFIG_LIMITS.maxCommandLength);
  }
  if ('sourceControlProvider' in raw) {
    if (raw.sourceControlProvider === null) {
      patch.sourceControlProvider = null;
    } else if (typeof raw.sourceControlProvider === 'string' && SOURCE_CONTROL_PROVIDERS.has(raw.sourceControlProvider as SourceControlProvider)) {
      patch.sourceControlProvider = raw.sourceControlProvider as SourceControlProvider;
    } else {
      throw new DurableConfigRouteError('invalid_update', 400);
    }
  }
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
  if ('mission' in patch) updates.mission = patch.mission ?? '';
  if ('buildCommand' in patch) updates.buildCommand = patch.buildCommand ?? '';
  if ('testCommand' in patch) updates.testCommand = patch.testCommand ?? '';
  if ('lintCommand' in patch) updates.lintCommand = patch.lintCommand ?? '';
  if (patch.sourceControlProvider !== undefined) updates.sourceControlProvider = patch.sourceControlProvider;

  return updates;
}

export async function readDurableConfigForRemote(
  deps: DurableConfigHostDeps,
  project: DurableConfigProjectRef,
  agentId: string,
  forLaunch: boolean,
): Promise<RemoteDurableConfigResponse> {
  const config = await deps.getDurableConfig(project.path, agentId, ...(forLaunch ? [{ forLaunch: true }] : []));
  if (!config || isDisposedAgent(config)) throw new DurableConfigRouteError('agent_not_found', 404);
  const withAccess = deps.withSavedAccess(config, project.path);
  const redacted = redactDurableConfigForRemote(withAccess);
  const response: RemoteDurableConfigResponse = {
    version: 1,
    projectId: project.id,
    agentId,
    config: redacted,
  };
  if (Buffer.byteLength(JSON.stringify(response)) > DURABLE_CONFIG_LIMITS.maxResponseBytes) {
    throw new DurableConfigRouteError('durable_config_too_large', 413);
  }
  return response;
}

export async function updateDurableConfigForRemote(
  deps: DurableConfigHostDeps,
  project: DurableConfigProjectRef,
  agentId: string,
  rawPatch: unknown,
): Promise<RemoteDurableConfigResponse> {
  const patch = validateRemoteDurableConfigPatch(rawPatch);
  const existing = await deps.getDurableConfig(project.path, agentId);
  if (!existing || isDisposedAgent(existing)) throw new DurableConfigRouteError('agent_not_found', 404);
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
          throw new DurableConfigRouteError('durable_config_stale', 409);
        }
      },
    }
    : undefined;
  await deps.updateDurableConfig(project.path, agentId, updates, precondition);
  const saved = await deps.getDurableConfig(project.path, agentId);
  if (!saved || isDisposedAgent(saved)) throw new DurableConfigRouteError('agent_not_found', 404);
  const withAccess = deps.withSavedAccess(saved, project.path);
  const redacted = redactDurableConfigForRemote(withAccess);
  const response: RemoteDurableConfigResponse = {
    version: 1,
    projectId: project.id,
    agentId,
    config: redacted,
  };
  if (Buffer.byteLength(JSON.stringify(response)) > DURABLE_CONFIG_LIMITS.maxResponseBytes) {
    throw new DurableConfigRouteError('durable_config_too_large', 413);
  }
  return response;
}
