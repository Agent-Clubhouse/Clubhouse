/**
 * Host read handlers for the #4013 remote parity tail:
 * - `agent:get-summary-instruction` (`GET /api/v1/agents/:id/summary-instruction`)
 * - `agent:read-cli-config-scopes` (`GET /api/v1/projects/:id/agents/:id/cli-config-scopes`)
 *
 * Both reads are credential-free, strictly validate route segments (never taking
 * caller-supplied paths or providers), recheck authorization across every async
 * boundary, redact tokens/env values/home paths, and cap UTF-8 response size.
 */
import * as os from 'os';
import * as path from 'path';
import type { CliConfigProvider, CliConfigScope, CliConfigScopes } from '../../shared/cli-config-scopes';
import type { DurableAgentConfig, Project } from '../../shared/types';
import { isValidParityId } from '../../shared/remote-agent-parity';
import { redactSecretValues } from '../telemetry/diag-redaction';

export const ANNEX_AGENT_READS_LIMITS = {
  summaryInstructionMaxResponseBytes: 8 * 1024,
  cliConfigScopesMaxResponseBytes: 256 * 1024,
  legacySettingsMaxBytes: 256 * 1024,
  maxValueBytes: 256,
} as const;

export interface AgentReadsParityReply {
  status: number;
  body: unknown;
}

export interface CliConfigEnvRoots {
  claudeConfigDir?: string;
  codexHome?: string;
  copilotHome?: string;
  programFiles?: string;
  programData?: string;
}

export interface AnnexAgentReadsParityDeps {
  buildSummaryInstruction: (agentId: string) => Promise<string> | string;
  projectRegistryMutationState: () => Promise<{ generation: number; pending: boolean }> | { generation: number; pending: boolean };
  peekProjectsChecked: (options: { strict: true }) => Promise<{ readable: boolean; projects: readonly Project[] }>;
  peekDurableConfigsChecked: (projectPath: string, options: { strict: true }) => Promise<{ readable: boolean; agents: readonly DurableAgentConfig[] }>;
  captureReadOnlyAgentTargetWitness: (input: { project: Project; agent: DurableAgentConfig }) => Promise<{ current: () => boolean }> | { current: () => boolean };
  readOnlyWorktreeFile: (root: string, relPath: string, maxBytes: number) => Promise<{ state: 'ok'; bytes: Uint8Array } | { state: string }>;
  readCliConfigScopes: (provider: CliConfigProvider) => Promise<CliConfigScopes>;
  allowedCliConfigKeys: (provider: CliConfigProvider) => Promise<readonly string[]> | readonly string[];
  homeDir: () => string;
  envRoots: () => Promise<CliConfigEnvRoots> | CliConfigEnvRoots;
}

const SUPPORTED_PROVIDERS = new Set<CliConfigProvider>(['claude-code', 'codex-cli', 'copilot-cli']);
const UNAVAILABLE_SCOPES: CliConfigScopes = { status: 'unavailable', scopes: [] };
const UNSUPPORTED_SCOPES: CliConfigScopes = { status: 'unsupported', scopes: [] };

const refuse = (status: number, error: string): AgentReadsParityReply => ({ status, body: { error } });
const revoked = (): AgentReadsParityReply => refuse(403, 'authorization_revoked');

function boundedReply(status: number, body: unknown, maxBytes: number): AgentReadsParityReply {
  const encoded = JSON.stringify(body);
  if (Buffer.byteLength(encoded, 'utf8') > maxBytes) {
    return refuse(500, 'response_too_large');
  }
  return { status, body };
}

function decodeStrictParityId(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw);
    return isValidParityId(decoded) && !decoded.includes('..') ? decoded : null;
  } catch {
    // telemetry-exempt: malformed percent-encoding is answered as invalid_id.
    return null;
  }
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeSlash(input: string): string {
  return input.replace(/\\/g, '/').replace(/\/+$/, '');
}

function isWindowsAbsolute(input: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(input);
}

/**
 * Replaces a directory root prefix at a path boundary (supporting both `/` and `\`
 * spellings and Windows case-insensitivity). Returns null when the path does not
 * start with the given root.
 */
function replacePathPrefix(filePath: string, root: string | undefined, replacement: string): string | null {
  if (!root) return null;
  const normRoot = normalizeSlash(root);
  if (!normRoot || normRoot === '/') return null;
  const normFile = filePath.replace(/\\/g, '/');
  const caseInsensitive = isWindowsAbsolute(normRoot) || isWindowsAbsolute(normFile);
  const cmpFile = caseInsensitive ? normFile.toLowerCase() : normFile;
  const cmpRoot = caseInsensitive ? normRoot.toLowerCase() : normRoot;
  if (cmpFile === cmpRoot) return replacement;
  if (cmpFile.startsWith(`${cmpRoot}/`)) {
    return `${replacement}${normFile.slice(normRoot.length)}`;
  }
  return null;
}

/**
 * Strips occurrences of the host home directory (in native, forward-slash, or
 * JSON-escaped forms) from text so no host username or home path leaves the host.
 */
export function redactHomePathForRemote(input: string, homeDir: string, replacement = '~'): string {
  const trimmed = homeDir.replace(/[\\/]+$/, '');
  if (!trimmed || trimmed === '/') return input;
  const spellings = new Set<string>([
    trimmed,
    trimmed.replace(/\\/g, '/'),
    trimmed.replace(/\//g, '\\'),
    trimmed.replace(/\\/g, '\\\\'),
  ]);
  const pattern = [...spellings]
    .filter((s) => s.length > 1)
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp)
    .join('|');
  if (!pattern) return input;
  const flags = isWindowsAbsolute(trimmed) ? 'gi' : 'g';
  const re = new RegExp(`(?:${pattern})(?![A-Za-z0-9_.-])`, flags);
  return input.replace(re, replacement);
}

function containsControlChars(input: string): boolean {
  for (let i = 0; i < input.length; i += 1) {
    const code = input.charCodeAt(i);
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function sanitizeCliConfigFilePath(
  scope: CliConfigScope,
  homeDir: string,
  envRoots: CliConfigEnvRoots,
): string {
  const raw = scope.file;
  const envEntries: Array<[string | undefined, string]> = scope.owner === 'user'
    ? [
      [envRoots.claudeConfigDir, '$CLAUDE_CONFIG_DIR'],
      [envRoots.codexHome, '$CODEX_HOME'],
      [envRoots.copilotHome, '$COPILOT_HOME'],
    ]
    : [
      [envRoots.programFiles, '%ProgramFiles%'],
      [envRoots.programData, '%ProgramData%'],
    ];

  // Check env overrides first so an env dir inside home never leaks its custom path.
  let sanitized: string | null = null;
  for (const [root, token] of envEntries) {
    sanitized = replacePathPrefix(raw, root, token);
    if (sanitized !== null) break;
  }
  if (sanitized === null) {
    sanitized = replacePathPrefix(raw, homeDir, '~');
  }
  if (sanitized === null && scope.owner === 'user') {
    const base = path.posix.basename(raw.replace(/\\/g, '/')) || 'settings';
    sanitized = `<user-config>/${base}`;
  }
  const normalized = (sanitized ?? raw).replace(/\\/g, '/');
  return redactSecretValues(redactHomePathForRemote(normalized, homeDir));
}

function sanitizeCliConfigValue(
  rawValue: string,
  homeDir: string,
  envRoots: CliConfigEnvRoots,
): string {
  if (
    Buffer.byteLength(rawValue, 'utf8') > ANNEX_AGENT_READS_LIMITS.maxValueBytes
    || containsControlChars(rawValue)
  ) {
    return '[redacted]';
  }
  let cleaned = redactSecretValues(rawValue);
  cleaned = redactHomePathForRemote(cleaned, homeDir);
  for (const root of [
    envRoots.claudeConfigDir,
    envRoots.codexHome,
    envRoots.copilotHome,
    envRoots.programFiles,
    envRoots.programData,
  ]) {
    if (!root) continue;
    cleaned = redactHomePathForRemote(cleaned, root, '<env>');
  }
  return cleaned !== rawValue ? '[redacted]' : rawValue;
}

export function sanitizeCliConfigScopesForRemote(
  raw: CliConfigScopes,
  provider: CliConfigProvider,
  allowedKeys: ReadonlySet<string>,
  homeDir: string,
  envRoots: CliConfigEnvRoots,
): CliConfigScopes {
  if (raw.status !== 'ok') {
    return { status: raw.status, scopes: [] };
  }
  const scopes: CliConfigScope[] = raw.scopes.map((scope) => ({
    scope: scope.scope,
    owner: scope.owner,
    readOnly: true,
    label: redactSecretValues(scope.label),
    file: sanitizeCliConfigFilePath(scope, homeDir, envRoots),
    state: scope.state,
    values: scope.values
      .filter((entry) => allowedKeys.has(entry.key))
      .map((entry) => ({
        key: entry.key,
        value: sanitizeCliConfigValue(entry.value, homeDir, envRoots),
      })),
  }));
  // Keep provider referenced for type clarity without mutating the local CliConfigScopes shape.
  void provider;
  return { status: 'ok', scopes };
}

export function createAnnexAgentReadsParityHost(deps: AnnexAgentReadsParityDeps) {
  async function getSummaryInstruction(
    rawAgentId: string,
    authorized: () => boolean,
  ): Promise<AgentReadsParityReply> {
    if (!authorized()) return revoked();
    const agentId = decodeStrictParityId(rawAgentId);
    if (!agentId) return refuse(400, 'invalid_id');
    const raw = await deps.buildSummaryInstruction(agentId);
    if (!authorized()) return revoked();
    const homeDir = deps.homeDir();
    const instruction = redactSecretValues(redactHomePathForRemote(raw, homeDir));
    return boundedReply(200, { instruction }, ANNEX_AGENT_READS_LIMITS.summaryInstructionMaxResponseBytes);
  }

  async function readCliConfigScopesForAgent(
    rawProjectId: string,
    rawAgentId: string,
    authorized: () => boolean,
  ): Promise<AgentReadsParityReply> {
    if (!authorized()) return revoked();
    const projectId = decodeStrictParityId(rawProjectId);
    const agentId = decodeStrictParityId(rawAgentId);
    if (!projectId || !agentId) return refuse(400, 'invalid_id');

    try {
      const generation = await deps.projectRegistryMutationState();
      if (!authorized()) return revoked();
      if (generation.pending) return { status: 200, body: UNAVAILABLE_SCOPES };

      const registry = await deps.peekProjectsChecked({ strict: true });
      if (!authorized()) return revoked();
      const projects = registry.projects.filter((project) => project.id === projectId);
      if (!registry.readable || projects.length !== 1) {
        return { status: 200, body: UNAVAILABLE_SCOPES };
      }
      const project = projects[0];

      const primary = await deps.peekDurableConfigsChecked(project.path, { strict: true });
      if (!authorized()) return revoked();
      const agents = primary.agents.filter((agent) => agent.id === agentId);
      if (!primary.readable || agents.length !== 1 || agents[0].creation || agents[0].disposedAt || !agents[0].createdAt) {
        return { status: 200, body: UNAVAILABLE_SCOPES };
      }
      const agent = agents[0];

      const witness = await deps.captureReadOnlyAgentTargetWitness({ project, agent });
      const stillCurrent = async (): Promise<boolean> => {
        const latest = await deps.projectRegistryMutationState();
        return !latest.pending && latest.generation === generation.generation && witness.current();
      };
      if (!authorized()) return revoked();
      if (!(await stillCurrent())) return { status: 200, body: UNAVAILABLE_SCOPES };

      // Mirror src/main/ipc/cli-config-scopes-handlers.ts: resolve saved agent/project/legacy provider passively.
      let provider: string | undefined = agent.orchestrator || project.orchestrator;
      const legacyChoice = async (): Promise<{ signature: string; provider: string }> => {
        const source = await deps.readOnlyWorktreeFile(
          project.path,
          '.clubhouse/settings.json',
          ANNEX_AGENT_READS_LIMITS.legacySettingsMaxBytes,
        );
        if (source.state === 'missing') return { signature: 'missing', provider: 'claude-code' };
        if (source.state !== 'ok' || !('bytes' in source)) throw new Error('unavailable');
        const text = new TextDecoder('utf-8', { fatal: true }).decode(source.bytes);
        const value: unknown = JSON.parse(text);
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('unavailable');
        const chosen = (value as { orchestrator?: unknown }).orchestrator;
        if (chosen && typeof chosen !== 'string') throw new Error('unavailable');
        return { signature: text, provider: typeof chosen === 'string' && chosen ? chosen : 'claude-code' };
      };

      const legacy = provider ? undefined : await legacyChoice();
      if (!authorized()) return revoked();
      if (!(await stillCurrent())) return { status: 200, body: UNAVAILABLE_SCOPES };

      provider = provider || legacy?.provider;
      if (!provider || !SUPPORTED_PROVIDERS.has(provider as CliConfigProvider)) {
        return { status: 200, body: UNSUPPORTED_SCOPES };
      }

      const typedProvider = provider as CliConfigProvider;
      const raw = await deps.readCliConfigScopes(typedProvider);
      if (!authorized()) return revoked();
      if (!(await stillCurrent())) return { status: 200, body: UNAVAILABLE_SCOPES };

      if (legacy) {
        const after = await legacyChoice();
        if (!authorized()) return revoked();
        if (after.signature !== legacy.signature || !(await stillCurrent())) {
          return { status: 200, body: UNAVAILABLE_SCOPES };
        }
      }

      const allowedKeys = new Set(await deps.allowedCliConfigKeys(typedProvider));
      const envRoots = raw.status === 'ok' ? await deps.envRoots() : {};
      if (!authorized()) return revoked();
      if (!(await stillCurrent())) return { status: 200, body: UNAVAILABLE_SCOPES };

      const sanitized = sanitizeCliConfigScopesForRemote(
        raw,
        typedProvider,
        allowedKeys,
        deps.homeDir(),
        envRoots,
      );
      return boundedReply(200, sanitized, ANNEX_AGENT_READS_LIMITS.cliConfigScopesMaxResponseBytes);
    } catch {
      // telemetry-exempt: bounded unavailable state mirrors local IPC; native paths/values/errors are never logged.
      if (!authorized()) return revoked();
      return { status: 200, body: UNAVAILABLE_SCOPES };
    }
  }

  return {
    getSummaryInstruction,
    readCliConfigScopes: readCliConfigScopesForAgent,
  };
}

/** Lazy production wiring: imports underlying modules only when a parity read executes. */
export function createDefaultAnnexAgentReadsParityHost() {
  return createAnnexAgentReadsParityHost({
    buildSummaryInstruction: async (agentId) => (await import('../orchestrators/shared')).buildSummaryInstruction(agentId),
    projectRegistryMutationState: async () => (await import('./project-store')).projectRegistryMutationState(),
    peekProjectsChecked: async (options) => (await import('./project-store')).peekProjectsChecked(options),
    peekDurableConfigsChecked: async (projectPath, options) =>
      (await import('./agent-config')).peekDurableConfigsChecked(projectPath, options),
    captureReadOnlyAgentTargetWitness: async (input) =>
      (await import('./read-only-agent-target-witness')).captureReadOnlyAgentTargetWitness(input),
    readOnlyWorktreeFile: async (root, relPath, maxBytes) =>
      (await import('./read-only-worktree-file')).readOnlyWorktreeFile(root, relPath, maxBytes),
    readCliConfigScopes: async (provider) => (await import('./cli-config-scopes')).readCliConfigScopes(provider),
    allowedCliConfigKeys: async (provider) => (await import('./cli-config-scopes')).CLI_CONFIG_KEYS[provider],
    homeDir: () => os.homedir(),
    envRoots: async () => {
      const { isShellEnvironmentCached } = await import('../util/shell');
      if (!isShellEnvironmentCached()) return {};
      const { launchEnvValue } = await import('../orchestrators/shared');
      return {
        claudeConfigDir: launchEnvValue('CLAUDE_CONFIG_DIR'),
        codexHome: launchEnvValue('CODEX_HOME'),
        copilotHome: launchEnvValue('COPILOT_HOME'),
        programFiles: launchEnvValue('ProgramFiles') || (process.platform === 'win32' ? 'C:\\Program Files' : undefined),
        programData: launchEnvValue('ProgramData') || (process.platform === 'win32' ? 'C:\\ProgramData' : undefined),
      };
    },
  });
}
