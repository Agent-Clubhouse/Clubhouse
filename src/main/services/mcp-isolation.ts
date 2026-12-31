import { constants } from 'node:fs';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { parse as parseToml } from 'smol-toml';
import type { CodexSessionMcpIsolation } from '../../shared/chat/runtime';
import { isPlainRecord } from '../../shared/records';
import { providerDescriptor } from '../../shared/providers/descriptors';
import { ANTIGRAVITY_MCP_ISOLATION_NOTE } from '../../shared/managed-agents-types';

const CODEX_FEATURES = [
  'apps', 'plugins', 'remote_plugin', 'computer_use', 'browser_use', 'browser_use_external',
  'in_app_browser', 'browser_use_full_cdp_access', 'in_app_local_automation',
];

const COPILOT_BUILTINS = ['github-mcp-server', 'githubiq', 'computer-use', 'browser-use', 'github-copilot-browser', 'WorkIQ'];

export interface McpIsolationLaunch {
  extraArgs: string[];
  env: Record<string, string>;
  claudeStrictMcpConfig?: boolean;
  copilotDisabledMcpServers?: string[];
  codexMcpIsolation?: CodexSessionMcpIsolation;
  limitationNote?: string;
}

interface McpIsolationOptions {
  isolateMcps: boolean;
  managedServerNames: readonly string[];
  env: NodeJS.ProcessEnv;
  cwd: string;
  mcpConfigPath?: string;
}

function isolationError(provider: string): Error {
  // Schema/parser errors can include raw config and authentication material.
  return new Error(`Could not verify ${provider} MCP configuration for Isolate MCPs. Check the CLI's MCP configuration and try again.`);
}

async function readMcpTable(file: string, provider: string, parse: (raw: string) => unknown): Promise<Record<string, unknown>> {
  try {
    const handle = await fs.open(file, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      if (!(await handle.stat()).isFile()) throw isolationError(provider);
      const servers = parse(await handle.readFile('utf-8'));
      if (!isPlainRecord(servers)) throw isolationError(provider);
      return servers;
    } finally {
      await handle.close();
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return {};
    // telemetry-exempt: surface the fixed message without quoting config values.
    throw isolationError(provider);
  }
}

/** Workspace config can cascade from the current directory to its Git root. */
async function workspaceDirectories(cwd: string): Promise<string[]> {
  const directories: string[] = [];
  let directory = path.resolve(cwd);
  while (true) {
    directories.push(directory);
    const parent = path.dirname(directory);
    if (parent === directory) return directories;
    try {
      await fs.lstat(path.join(directory, '.git'));
      return directories;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
    directory = parent;
  }
}

function cliHome(options: McpIsolationOptions, envKey: string, fallback: string): string {
  return path.resolve(options.cwd, options.env[envKey] || path.join(options.env.HOME || options.env.USERPROFILE || os.homedir(), fallback));
}

function codexMcpTable(file: string): Promise<Record<string, unknown>> {
  return readMcpTable(file, 'Codex', (raw) => {
    // Parse the whole server table, including inline maps, quoted keys and
    // dotted keys. The caller only uses names and the transport shape.
    const config = parseToml(raw, { integersAsBigInt: 'asNeeded' });
    return config.mcp_servers ?? {};
  });
}

async function copilotNames(file: string, workspace: boolean): Promise<string[]> {
  const table = await readMcpTable(file, 'Copilot', (raw) => {
    const config: unknown = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (!isPlainRecord(config)) return config;
    if (Object.prototype.hasOwnProperty.call(config, 'mcpServers')) return config.mcpServers;
    return workspace ? config : {};
  });
  return Object.keys(table);
}

function unmanagedNames(names: readonly string[], managed: readonly string[], safe: RegExp, provider: string): string[] {
  const keep = new Set(['clubhouse', ...managed]);
  const unmanaged = [...new Set(names)].filter((name) => !keep.has(name)).sort();
  if (unmanaged.some((name) => !safe.test(name))) throw isolationError(provider);
  return unmanaged;
}

/** Read config names and prepare flags for this process only. Omitted settings
 * are resolved by the caller because only a managed launch defaults to On. */
export async function buildMcpIsolation(providerId: string, options: McpIsolationOptions): Promise<McpIsolationLaunch> {
  const none: McpIsolationLaunch = { extraArgs: [], env: {} };
  if (!options.isolateMcps) return none;
  const method = providerDescriptor(providerId)?.mcpIsolation;
  if (method === 'strict_config') {
    return {
      extraArgs: ['--strict-mcp-config', '--no-chrome', ...(options.mcpConfigPath ? ['--mcp-config', options.mcpConfigPath] : [])],
      env: { ENABLE_CLAUDEAI_MCP_SERVERS: 'false' },
      claudeStrictMcpConfig: true,
    };
  }
  if (method === 'feature_flags') {
    const directories = await workspaceDirectories(options.cwd);
    const user = cliHome(options, 'CODEX_HOME', '.codex');
    const system = process.platform === 'win32' ? path.join(options.env.ProgramData || 'C:\\ProgramData', 'OpenAI', 'Codex') : '/etc/codex';
    const [globalTables, workspaceTables] = await Promise.all([
      Promise.all([path.join(user, 'config.toml'), path.join(system, 'config.toml')].map(codexMcpTable)),
      Promise.all(directories.reverse().map((directory) => codexMcpTable(path.join(directory, '.codex', 'config.toml')))),
    ]);
    const globalNames = new Set(globalTables.flatMap((table) => Object.keys(table)));
    const workspaceServers = new Map(workspaceTables.flatMap((table) => Object.entries(table)));
    const configured = [...globalNames, ...workspaceServers.keys()];
    // Codex deep-merges matching entries, even with a whole-table override.
    // Refuse a collision before start so ambient args/env/headers or a disabled
    // bit can't leak into the managed server. A managed name is never disabled.
    const managed = new Set(['clubhouse', ...options.managedServerNames]);
    const conflicts = [...new Set(configured.filter((name) => managed.has(name)))].sort();
    if (conflicts.length > 0) {
      const names = conflicts.filter((name) => /^[A-Za-z0-9_-]+$/.test(name));
      const description = names.length === conflicts.length ? ` (${names.join(', ')})` : '';
      throw new Error(`Codex MCP isolation found names shared by native and managed config${description}. Rename the conflicting MCP entries and try again.`);
    }
    const names = unmanagedNames(configured, options.managedServerNames, /^[A-Za-z0-9_-]+$/, 'Codex');
    const disabledServers: CodexSessionMcpIsolation['disabledServers'] = Object.fromEntries(names.map((name) => {
      const server = workspaceServers.get(name);
      // Codex validates transport even for a disabled entry. A workspace-only
      // server might be absent from its active config until the folder is trusted.
      // Add an inert transport of the same kind, without copying commands or URLs.
      const transport = globalNames.has(name) ? {}
        : isPlainRecord(server) && typeof server.url === 'string' ? { url: 'http://127.0.0.1:1/mcp' } : { command: '' };
      return [name, { enabled: false, ...transport }];
    }));
    return {
      extraArgs: [
        ...CODEX_FEATURES.flatMap((feature) => ['--disable', feature]),
        ...Object.entries(disabledServers).flatMap(([name, config]) => Object.entries(config).flatMap(([key, value]) =>
          ['-c', `mcp_servers.${name}.${key}=${JSON.stringify(value)}`])),
      ],
      env: {},
      codexMcpIsolation: { disabledServers, disabledFeatures: CODEX_FEATURES },
    };
  }
  if (method === 'server_denylist') {
    const directories = await workspaceDirectories(options.cwd);
    const names = unmanagedNames([
      ...COPILOT_BUILTINS,
      ...await copilotNames(path.join(cliHome(options, 'COPILOT_HOME', '.copilot'), 'mcp-config.json'), false),
      ...(await Promise.all(directories.flatMap((directory) => [
        copilotNames(path.join(directory, '.mcp.json'), true),
        copilotNames(path.join(directory, '.github', 'mcp.json'), true),
      ]))).flat(),
    ], options.managedServerNames, /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/, 'Copilot');
    return {
      extraArgs: ['--disable-builtin-mcps', ...names.flatMap((name) => ['--disable-mcp-server', name])],
      env: { COPILOT_PLUGIN_DIR_ONLY: 'true' },
      copilotDisabledMcpServers: names,
    };
  }
  // Antigravity 1.6.7 still initializes user MCPs with --include-default-customizations=false.
  // --gemini-dir changes the whole Gemini state directory, including sign-in.
  return method === 'unsupported' ? { ...none, limitationNote: ANTIGRAVITY_MCP_ISOLATION_NOTE } : none;
}
