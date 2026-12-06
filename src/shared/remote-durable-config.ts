import type { AccessLevel } from './agent-access';
import type { DurableAgentConfig, SourceControlProvider } from './types';

export const DURABLE_CONFIG_LIMITS = {
  maxResponseBytes: 512 * 1024,
  maxBodyBytes: 128 * 1024,
  maxIdLength: 200,
  maxCommandLength: 4096,
  maxPromptLength: 64 * 1024,
  maxModelLength: 256,
  maxMcpServers: 100,
  maxMcpFlagsPerServer: 100,
  maxMcpKeyLength: 128,
  maxMcpValueLength: 4096,
  maxAllowedTools: 200,
  maxToolLength: 512,
} as const;

export const REMOTE_DURABLE_CONFIG_PATCH_KEYS = [
  'quickAgentDefaults',
  'mcpIds',
  'mcpConfigs',
  'effort',
  'mission',
  'buildCommand',
  'testCommand',
  'lintCommand',
  'sourceControlProvider',
] as const;

export type RemoteDurableConfigPatchKey = typeof REMOTE_DURABLE_CONFIG_PATCH_KEYS[number];

export interface RemoteQuickAgentDefaultsPatch {
  systemPrompt?: string | null;
  allowedTools?: string[] | null;
  defaultModel?: string | null;
  access?: AccessLevel | null;
  freeAgentMode?: boolean;
}

export type RemoteMcpConfigsPatch = Record<string, Record<string, string | null> | null> | null;

export interface RemoteDurableConfigPatch {
  quickAgentDefaults?: RemoteQuickAgentDefaultsPatch;
  mcpIds?: string[] | null;
  mcpConfigs?: RemoteMcpConfigsPatch;
  effort?: string | null;
  mission?: string | null;
  buildCommand?: string | null;
  testCommand?: string | null;
  lintCommand?: string | null;
  sourceControlProvider?: SourceControlProvider | null;
}

export interface RemoteDurableConfigResponse {
  version: 1;
  projectId: string;
  agentId: string;
  config: DurableAgentConfig;
}

/** Reject empty, overlong, whitespace-padded, path-traversal, or control-char IDs. */
export function isSafeRemoteConfigId(value: unknown): value is string {
  if (typeof value !== 'string' || !value || value.length > DURABLE_CONFIG_LIMITS.maxIdLength) return false;
  if (value !== value.trim()) return false;
  // eslint-disable-next-line no-control-regex -- intentionally matches ASCII control characters to reject malformed IDs
  if (/[\x00-\x1f\x7f/\\@]/.test(value)) return false;
  if (value === '.' || value === '..' || value.includes('..')) return false;
  return true;
}

export function durableConfigPath(projectId: string, agentId: string, forLaunch = false): string {
  const base = `/api/v1/projects/${encodeURIComponent(projectId)}/agents/${encodeURIComponent(agentId)}/durable-config`;
  return forLaunch ? `${base}?forLaunch=1` : base;
}

export function isRemoteDurableConfigResponse(
  value: unknown,
  projectId: string,
  agentId: string,
): value is RemoteDurableConfigResponse {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const v = value as Record<string, unknown>;
  if (v.version !== 1 || v.projectId !== projectId || v.agentId !== agentId) return false;
  if (!v.config || typeof v.config !== 'object' || Array.isArray(v.config)) return false;
  const cfg = v.config as Record<string, unknown>;
  return cfg.id === agentId && typeof cfg.name === 'string' && typeof cfg.color === 'string' && typeof cfg.createdAt === 'string';
}
