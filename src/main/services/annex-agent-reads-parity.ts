/**
 * Host read handler for the #4013 remote parity tail:
 * - `agent:read-cli-config-scopes` (`GET /api/v1/projects/:id/agents/:id/cli-config-scopes`)
 *
 * Strictly validates route segments (never taking caller-supplied paths or
 * providers), rechecks authorization across every async boundary, redacts
 * tokens/env values/home paths, and caps UTF-8 response size.
 */
import * as os from 'os';
import * as path from 'path';
import type { CliConfigProvider, CliConfigScope, CliConfigScopes } from '../../shared/cli-config-scopes';
import { isPlainRecord } from '../../shared/records';
import type { DurableAgentConfig, Project } from '../../shared/types';
import { isValidParityId } from '../../shared/remote-agent-parity';
import { redactSecretValues } from '../telemetry/diag-redaction';
import { answerWith, refuse, whileAuthorized } from './annex-parity-access';
import { idFrom, jsonBytes } from './annex-parity-input';
import type { ParityReply } from './annex-parity-routes';

export const ANNEX_AGENT_READS_LIMITS = {
  cliConfigScopesMaxResponseBytes: 256 * 1024,
  legacySettingsMaxBytes: 256 * 1024,
  maxValueBytes: 256,
} as const;

export type AgentReadsParityReply = ParityReply;

export interface CliConfigEnvRoots {
  claudeConfigDir?: string;
  codexHome?: string;
  copilotHome?: string;
  programFiles?: string;
  programData?: string;
}

export interface AnnexAgentReadsParityDeps {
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
const UNSUPPORTED: ParityReply = { status: 200, body: { status: 'unsupported', scopes: [] } };
const UNAVAILABLE: ParityReply = { status: 200, body: { status: 'unavailable', scopes: [] } };
const unavailable = (): never => answerWith(UNAVAILABLE);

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
  return { status: 'ok', scopes };
}

/** The one item with this id, when exactly one has it. */
function only<Item extends { id: string }>(items: readonly Item[], id: string): Item {
  const found = items.filter((item) => item.id === id);
  return found.length === 1 ? found[0] : unavailable();
}

const isStrictId = (id: string): boolean => isValidParityId(id) && !id.includes('..');

export function createAnnexAgentReadsParityHost(deps: AnnexAgentReadsParityDeps) {
  /** The CLI a project's old settings file names, and the text it was read from. */
  async function legacyChoice(projectPath: string): Promise<{ signature: string; provider: string }> {
    const source = await deps.readOnlyWorktreeFile(projectPath, '.clubhouse/settings.json', ANNEX_AGENT_READS_LIMITS.legacySettingsMaxBytes);
    if (source.state === 'missing') return { signature: 'missing', provider: 'claude-code' };
    if (source.state !== 'ok' || !('bytes' in source)) return unavailable();
    const signature = new TextDecoder('utf-8', { fatal: true }).decode(source.bytes);
    const settings: unknown = JSON.parse(signature);
    const chosen = isPlainRecord(settings) ? settings.orchestrator || 'claude-code' : undefined;
    return typeof chosen === 'string' ? { signature, provider: chosen } : unavailable();
  }

  return {
    readCliConfigScopes: (rawProjectId: string, rawAgentId: string, authorized: () => boolean): Promise<ParityReply> => whileAuthorized(authorized, ({ step }) => {
      const projectId = idFrom(rawProjectId, isStrictId);
      const agentId = idFrom(rawAgentId, isStrictId);
      // Any failure is answered as unavailable, as for the app itself. Paths, values and errors are never logged.
      return step(async () => {
        const { generation, pending } = await step(() => deps.projectRegistryMutationState());
        if (pending) return UNAVAILABLE;
        const registry = await step(() => deps.peekProjectsChecked({ strict: true }));
        const project = registry.readable ? only(registry.projects, projectId) : unavailable();
        const saved = await step(() => deps.peekDurableConfigsChecked(project.path, { strict: true }));
        const agent = saved.readable ? only(saved.agents, agentId) : unavailable();
        if (agent.creation || agent.disposedAt || !agent.createdAt) return UNAVAILABLE;
        const witness = await step(() => deps.captureReadOnlyAgentTargetWitness({ project, agent }));

        /** Reads something, and ends the route if the project or the agent changed meanwhile. */
        const readCurrent = async <T>(read: () => Promise<T>): Promise<T> => {
          const result = await step(read);
          const latest = await step(() => deps.projectRegistryMutationState());
          return !latest.pending && latest.generation === generation && witness.current() ? result : unavailable();
        };

        // As cli-config-scopes-handlers.ts finds it: the agent's own CLI, its project's, or the old settings file's.
        const chosen = agent.orchestrator || project.orchestrator;
        const legacy = await readCurrent(async () => (chosen ? undefined : legacyChoice(project.path)));
        const provider = (chosen || legacy?.provider) as CliConfigProvider;
        if (!SUPPORTED_PROVIDERS.has(provider)) return UNSUPPORTED;

        const raw = await readCurrent(() => deps.readCliConfigScopes(provider));
        if (legacy && (await readCurrent(() => legacyChoice(project.path))).signature !== legacy.signature) return UNAVAILABLE;
        const [allowedKeys, envRoots] = await readCurrent(async () => [
          new Set(await deps.allowedCliConfigKeys(provider)),
          raw.status === 'ok' ? await deps.envRoots() : {},
        ] as const);
        const body = sanitizeCliConfigScopesForRemote(raw, allowedKeys, deps.homeDir(), envRoots);
        return jsonBytes(body) > ANNEX_AGENT_READS_LIMITS.cliConfigScopesMaxResponseBytes ? refuse(500, 'response_too_large') : { status: 200, body };
      }, () => UNAVAILABLE);
    }),
  };
}

/** Lazy production wiring: imports underlying modules only when a parity read executes. */
export function createDefaultAnnexAgentReadsParityHost() {
  return createAnnexAgentReadsParityHost({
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
