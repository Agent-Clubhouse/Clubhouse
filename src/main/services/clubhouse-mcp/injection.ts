import { assertRemoteManagementAuthority } from '../remote-management-authority';
/**
 * MCP Config Injection — injects Clubhouse MCP server entry into
 * the agent's .mcp.json (or orchestrator-equivalent) config file.
 *
 * The agent's nonce is never written here (#2222). Any process that can read
 * an agent's worktree could otherwise call Clubhouse MCP tools as that agent.
 * Nor is its identity: quick agents share their parent's worktree, so a file
 * agent ID would be whichever agent wrote last. The nonce, agent ID and port
 * travel only in the spawned CLI's environment (CLUBHOUSE_BRIDGE_ENV_VARS),
 * and the bridge script reads them from the environment it inherits from the
 * CLI:
 *   - Claude Code (PTY, Agent SDK) and Copilot CLI pass their
 *     whole environment to stdio MCP servers.
 *   - Codex starts stdio servers with a minimal environment, so the entry
 *     names the variables in `env_vars` and Codex forwards them.
 *   - Copilot's SDK driver connects the bridge's HTTP endpoint instead, with
 *     the nonce in a header it resolves from the CLI's env (toSdkMcpServers),
 *     never in a config file or argv.
 * The file holds only the port and agent ID under fallback names, used by
 * the bridge when its env has none.
 */

import * as fsp from 'fs/promises';
import * as path from 'path';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'fs';
import { replaceFile } from '../../util/atomic-file';
import { serialQueue } from '../../util/serial-queue';
import { appLog } from '../log-service';
import { pathExists } from '../fs-utils';
import { injectMcpServerSection, stripMcpServerSection } from '../toml-utils';
import type { McpServerDef } from '../../../shared/types';
import { getBridgeScriptPath } from './bridge-script';
import { isAntigravityWorkspaceMcpPath, mergeAntigravityWorkspaceMcp } from '../../orchestrators/antigravity/mcp-config';
import { agentScratchDir, existingScratchDirectory, existingScratchRoot, sameScratchDirectory, type ScratchDirectory } from '../agent-scratch';
import { assertWorkspaceConfigPath, isCopilotWorkspaceMcpPath } from '../workspace-config-path';
import { pickFields } from '../../../shared/records';

export { getBridgeScriptPath, isInjectedClubhouseBridge } from './bridge-script';

/**
 * The variable carrying an agent's MCP/hook nonce. Set only in the spawned
 * CLI's environment; config files name it, never hold its value.
 */
export const CLUBHOUSE_NONCE_ENV = 'CLUBHOUSE_HOOK_NONCE';

/**
 * What the bridge needs from the agent CLI's environment. Clubhouse sets all
 * three on every agent's spawn env; Codex forwards them by name (env_vars).
 */
export const CLUBHOUSE_BRIDGE_ENV_VARS: readonly string[] = ['CLUBHOUSE_AGENT_ID', CLUBHOUSE_NONCE_ENV, 'CLUBHOUSE_MCP_PORT'];

/**
 * Fallback names written into the bridge entry, read by the bridge only when
 * the env has no CLUBHOUSE_AGENT_ID / CLUBHOUSE_MCP_PORT. They use their own
 * names because a config `env` value overrides the inherited one, which would
 * let the last agent to write a shared worktree's file speak for all of them.
 */
export const CLUBHOUSE_FALLBACK_AGENT_ID_ENV = 'CLUBHOUSE_MCP_FALLBACK_AGENT_ID';
export const CLUBHOUSE_FALLBACK_PORT_ENV = 'CLUBHOUSE_MCP_FALLBACK_PORT';

/** `${VAR}`, `$VAR` or `%VAR%`: a reference to a variable, not a stored value. */
export function isEnvReference(value: unknown): boolean {
  return typeof value === 'string' && /^(?:\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*|%[^%]+%)$/.test(value);
}

/** The bridge entry: no nonce, and identity only as a fallback (see top). */
function bridgeServerDef(mcpPort: number, agentId: string): McpServerDef {
  return {
    command: 'node',
    args: [getBridgeScriptPath()],
    env: {
      [CLUBHOUSE_FALLBACK_PORT_ENV]: String(mcpPort),
      [CLUBHOUSE_FALLBACK_AGENT_ID_ENV]: agentId,
    },
    env_vars: [...CLUBHOUSE_BRIDGE_ENV_VARS],
  };
}

interface SettingsConventions {
  configDir: string;
  mcpConfigFile: string;
  settingsFormat?: 'json' | 'toml';
}

const DEFAULT_CONVENTIONS: SettingsConventions = {
  configDir: '.claude',
  mcpConfigFile: '.mcp.json',
};

let bridgeScriptValidated = false;

function validateBridgeScript(): void {
  if (bridgeScriptValidated) return;
  const scriptPath = getBridgeScriptPath();
  if (!existsSync(scriptPath)) {
    appLog('core:mcp', 'error', 'Bridge script not found', { meta: { path: scriptPath } });
    throw new Error(`MCP bridge script not found at ${scriptPath}`);
  }
  bridgeScriptValidated = true;
}

/** Config writes run one at a time. */
const withInjectionLock = serialQueue();

/**
 * Inject the Clubhouse MCP server entry into the agent's MCP config.
 * The bridge script path is resolved relative to the app bundle.
 *
 * Every agent gets it: the Clubhouse MCP always runs, and no setting turns it
 * off for an app, a project or an agent.
 */
export function injectClubhouseMcp(
  cwd: string,
  agentId: string,
  mcpPort: number,
  conventions?: Partial<SettingsConventions>,
): Promise<void> {
  return withInjectionLock(() =>
    injectClubhouseMcpImpl(cwd, agentId, mcpPort, conventions),
  );
}

/** The one explicit Claude config. Never carry entries forward from the worktree's existing file. */
export function writeStrictClaudeMcpConfig(file: string, agentId: string, mcpPort: number, servers: Record<string, McpServerDef>): Promise<void> {
  validateBridgeScript();
  const mcpServers = { ...servers, clubhouse: bridgeServerDef(mcpPort, agentId) };
  return withInjectionLock(() => writeMcpConfig(file, JSON.stringify({ mcpServers }, null, 2), 0o600));
}

/** One private Claude MCP file per quick run. Its bridge identity travels in
 * the process environment, and the run owns the entire file until it exits. */
export function quickClaudeMcpConfig(agentId: string, servers: Record<string, McpServerDef>) {
  const directory = agentScratchDir(agentId);
  if (!directory) throw new Error('Could not assign a scratch directory for this quick agent.');
  const file = path.join(directory, `mcp-${randomUUID()}.json`);
  let owner: ScratchDirectory | undefined;
  const cleanup = async () => {
    const scratch = owner;
    if (!scratch || !await sameScratchDirectory(scratch)) return;
    try {
      await fsp.unlink(file);
      owner = undefined;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      owner = undefined;
    }
  };
  const write = async (includeBridge: boolean) => {
    if (includeBridge) validateBridgeScript();
    assertRemoteManagementAuthority();
    const root = path.dirname(directory);
    // The base directory is Clubhouse-owned. Create its direct children one
    // at a time so a replaced scratch root never receives a write.
    if (!(await fsp.lstat(path.dirname(root))).isDirectory()) throw new Error('Could not verify Clubhouse scratch.');
    for (const dir of [root, directory]) {
      try { await fsp.mkdir(dir, { mode: 0o700 }); } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
      }
      if (dir === root && !await existingScratchRoot()) throw new Error('Could not verify Clubhouse scratch.');
    }
    const scratch = await existingScratchDirectory(agentId);
    if (!scratch) throw new Error('Could not verify scratch for this quick agent.');
    const mcpServers = {
      ...Object.fromEntries(Object.entries(servers).map(([name, server]) =>
        [name, pickFields(server, ['command', 'args', 'env_vars', 'type', 'url'])])),
      ...(includeBridge && { clubhouse: { command: 'node', args: [getBridgeScriptPath()], env_vars: [...CLUBHOUSE_BRIDGE_ENV_VARS] } }),
    };
    const handle = await fsp.open(file, 'wx', 0o600);
    owner = scratch;
    try {
      await handle.writeFile(JSON.stringify({ mcpServers }, null, 2));
    } finally {
      await handle.close();
    }
  };
  return { file, write, cleanup };
}

async function injectClubhouseMcpImpl(
  cwd: string,
  agentId: string,
  mcpPort: number,
  conventions?: Partial<SettingsConventions>,
): Promise<void> {
  const conv = { ...DEFAULT_CONVENTIONS, ...conventions };
  const mcpConfigPath = path.join(cwd, conv.mcpConfigFile);
  if (isCopilotWorkspaceMcpPath(mcpConfigPath)) return;
  validateBridgeScript();

  // No nonce, and no identity a sibling's would be shadowed by (see top).
  const serverDef = bridgeServerDef(mcpPort, agentId);

  const checkPath = () => assertWorkspaceConfigPath(cwd, mcpConfigPath);
  checkPath();

  // Antigravity's workspace file is merged as text, never re-serialized, and
  // its entry carries no fallback identity (#3793). A refusal throws
  // AntigravityMcpConfigError and leaves the file untouched.
  if (isAntigravityWorkspaceMcpPath(mcpConfigPath)) {
    await mergeAntigravityWorkspaceMcp(cwd);
    appLog('core:mcp', 'info', 'Injected Clubhouse MCP into Antigravity workspace config', {
      meta: { agentId, configPath: mcpConfigPath },
    });
    return;
  }

  if (conv.settingsFormat === 'toml') {
    await injectTomlMcp(mcpConfigPath, agentId, serverDef, checkPath);
  } else {
    await injectJsonMcp(mcpConfigPath, agentId, serverDef, checkPath);
  }
}

async function writeMcpConfig(mcpConfigPath: string, content: string, mode?: number, checkPath?: () => void): Promise<void> {
  const check = () => { assertRemoteManagementAuthority(); checkPath?.(); };
  const dir = path.dirname(mcpConfigPath);
  if (!(await pathExists(dir))) {
    check();
    await fsp.mkdir(dir, { recursive: true });
  }
  await replaceFile(mcpConfigPath, content, mode, {
    prepare: async () => check(),
    check,
  });
}

async function injectTomlMcp(
  mcpConfigPath: string,
  agentId: string,
  serverDef: McpServerDef,
  checkPath: () => void,
): Promise<void> {
  // Read existing TOML content (if any)
  let existing = '';
  try {
    existing = await fsp.readFile(mcpConfigPath, 'utf-8');
  } catch {
    // telemetry-exempt: a missing prior worktree config starts with the live bridge.
  }

  // Inject the clubhouse MCP server section (replacing any older one, nonce
  // included), and drop nonces an older Clubhouse left elsewhere in the file.
  const updated = injectMcpServerSection(scrubClubhouseNonceToml(existing), 'clubhouse', serverDef);

  await writeMcpConfig(mcpConfigPath, updated, undefined, checkPath);

  appLog('core:mcp', 'info', 'Injected Clubhouse MCP into TOML config', {
    meta: { agentId, configPath: mcpConfigPath },
  });
}

async function injectJsonMcp(
  mcpConfigPath: string,
  agentId: string,
  serverDef: McpServerDef,
  checkPath: () => void,
): Promise<void> {
  // Read existing config
  let config: Record<string, unknown> = {};
  try {
    const raw = await fsp.readFile(mcpConfigPath, 'utf-8');
    config = JSON.parse(raw);
  } catch {
    // telemetry-exempt: a missing or invalid prior worktree config starts with the live bridge.
  }

  // Ensure mcpServers object exists
  if (!config.mcpServers || typeof config.mcpServers !== 'object') {
    config.mcpServers = {};
  }

  // Migration (#2222): an older Clubhouse stored the nonce and agent ID in
  // this file. The clubhouse entry is replaced below; scrub any other copy.
  scrubClubhouseNonce(config);
  const mcpServers = config.mcpServers as Record<string, McpServerDef>;
  mcpServers['clubhouse'] = serverDef;

  await writeMcpConfig(mcpConfigPath, JSON.stringify(config, null, 2), undefined, checkPath);

  appLog('core:mcp', 'info', 'Injected Clubhouse MCP into config', {
    meta: { agentId, configPath: mcpConfigPath },
  });
}

/**
 * Check if a parsed MCP config entry is the Clubhouse bridge.
 */
export function isClubhouseMcpEntry(entry: unknown): boolean {
  if (!entry || typeof entry !== 'object') return false;
  const obj = entry as Record<string, unknown>;
  if (obj.command !== 'node') return false;
  const args = obj.args;
  return Array.isArray(args) && args.length === 1 && typeof args[0] === 'string'
    && path.win32.basename(args[0]) === 'clubhouse-mcp-bridge.js';
}

/**
 * Strip the Clubhouse MCP entry from a TOML config string.
 * Removes [mcp_servers.clubhouse] and its sub-sections.
 */
export function stripClubhouseMcpToml(toml: string): string {
  return stripMcpServerSection(toml, 'clubhouse');
}

/**
 * Strip the Clubhouse MCP entry from a config object.
 */
export function stripClubhouseMcp(config: Record<string, unknown>): Record<string, unknown> {
  const servers = config.mcpServers;
  if (!servers || typeof servers !== 'object') return config;

  const cleaned: Record<string, unknown> = {};
  for (const [name, entry] of Object.entries(servers as Record<string, unknown>)) {
    if (!isClubhouseMcpEntry(entry)) {
      cleaned[name] = entry;
    }
  }

  return { ...config, mcpServers: cleaned };
}

/**
 * Remove stored Clubhouse credentials from a parsed MCP config (`mcpServers`
 * or Codex-style `mcp_servers`), as Clubhouse versions before #2222 wrote
 * them:
 *   - a literal CLUBHOUSE_HOOK_NONCE in any server's `env`;
 *   - a literal CLUBHOUSE_AGENT_ID / CLUBHOUSE_MCP_PORT in a bridge entry's
 *     `env`, which would override the agent's own inherited values.
 * References (`${VAR}`, `$VAR`, `%VAR%`) are the user's and are kept.
 * Mutates and returns the config.
 */
export function scrubClubhouseNonce<T extends Record<string, unknown>>(config: T): T {
  for (const key of ['mcpServers', 'mcp_servers']) {
    const servers = config[key];
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) continue;
    for (const entry of Object.values(servers as Record<string, unknown>)) {
      if (!entry || typeof entry !== 'object') continue;
      const env = (entry as Record<string, unknown>).env;
      if (!env || typeof env !== 'object' || Array.isArray(env)) continue;
      const names = isClubhouseMcpEntry(entry) ? CLUBHOUSE_BRIDGE_ENV_VARS : [CLUBHOUSE_NONCE_ENV];
      const vars = env as Record<string, unknown>;
      for (const name of names) {
        if (name in vars && !isEnvReference(vars[name])) delete vars[name];
      }
    }
  }
  return config;
}

/** `CLUBHOUSE_HOOK_NONCE = "…"` as a whole line, under any table or dotted key. */
const TOML_NONCE_LINE_RE = /^[ \t]*(?:[\w.-]+\.)?["']?CLUBHOUSE_HOOK_NONCE["']?[ \t]*=[ \t]*(["'])(.*?)\1[ \t]*(?:#.*)?$/;
/** The same pair inside an inline table, with the comma on either side. */
const TOML_NONCE_PAIR_RE = /(,[ \t]*)?["']?CLUBHOUSE_HOOK_NONCE["']?[ \t]*=[ \t]*(["'])(.*?)\2([ \t]*,[ \t]*)?/g;

/**
 * The TOML counterpart of scrubClubhouseNonce: drops literal nonce
 * assignments, as lines or inline-table pairs. References are kept.
 */
export function scrubClubhouseNonceToml(toml: string): string {
  const out: string[] = [];
  for (const line of toml.split('\n')) {
    const whole = line.match(TOML_NONCE_LINE_RE);
    if (whole) {
      if (!isEnvReference(whole[2])) continue;
      out.push(line);
      continue;
    }
    out.push(line.includes('{')
      ? line.replace(TOML_NONCE_PAIR_RE, (pair, before: string | undefined, _q, value: string, after: string | undefined) =>
        isEnvReference(value) ? pair : (before && after ? ', ' : ''))
      : line);
  }
  return out.join('\n');
}

/**
 * Build the Clubhouse MCP server definition for use in CLI args or a chat
 * driver's session config. It carries no nonce: the bridge reads
 * CLUBHOUSE_HOOK_NONCE, CLUBHOUSE_AGENT_ID and CLUBHOUSE_MCP_PORT from the
 * environment it inherits from the CLI, which the caller must set on the
 * CLI's spawn env (#2222). Keeping it out of the
 * definition also keeps it out of argv (`--mcp-config`, Codex `-c`, Copilot
 * `--additional-mcp-config`) and the spawn log.
 */
export function buildClubhouseMcpDef(mcpPort: number, agentId: string): McpServerDef {
  validateBridgeScript();
  return { type: 'stdio', ...bridgeServerDef(mcpPort, agentId) };
}
