/** Handing an agent's MCP servers to its CLI's own file. */
import { constants as fsConstants } from 'fs';
import * as fsp from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import { ANTIGRAVITY_GLOBAL_MCP_PATH, ANTIGRAVITY_PATHS } from '../../../shared/providers/antigravity';
import type { McpServerDef } from '../../../shared/types';
import type { OrchestratorProvider } from '../../orchestrators/types';
import type { ClubhouseDelivery } from '../clubhouse-owned-files';
import { assertRemoteManagementAuthority } from '../remote-management-authority';
import { forwardSlashes } from './delivery-files';
import { ManagedStartRefused } from './start-refused';
import { isWithin } from './worktree-paths';
import { isCopilotWorkspaceMcpPath } from '../workspace-config-path';

/** Deliver to file-backed CLIs. Codex and Copilot receive the servers at launch. */
export async function writeMcpFile(worktree: string, provider: OrchestratorProvider, servers: Record<string, McpServerDef>, delivery: ClubhouseDelivery): Promise<void> {
  const conv = provider.conventions;
  if (conv.settingsFormat === 'toml' || isCopilotWorkspaceMcpPath(conv.mcpConfigFile)) return;
  const file = path.join(worktree, conv.mcpConfigFile);
  // Before the folder is made, so that a removed worktree isn't made again.
  await delivery.verify();
  assertRemoteManagementAuthority();
  await fsp.mkdir(path.dirname(file), { recursive: true });
  // The live Clubhouse bridge is injected after this, into the same file.
  assertRemoteManagementAuthority();
  const content = JSON.stringify({ mcpServers: servers }, null, 2);
  await delivery.verify();
  await fsp.writeFile(file, content, 'utf-8');
  await delivery.record(forwardSlashes(conv.mcpConfigFile), content);
}

/**
 * Strictly read-only pre-flight validation of Antigravity MCP ownership and
 * mergeability (#6004). Runs BEFORE any mutating native-input isolation so an
 * `ambiguous_ownership`, `collision`, `unparsable`, or `unsafe_path` refusal
 * never modifies disk or isolates untracked ambient files.
 */
export async function planAntigravityMcpMerge(worktree: string, servers: Record<string, McpServerDef>): Promise<void> {
  const { CLUBHOUSE_MCP_SERVER_NAME, planManagedServers } = await import('../../orchestrators/antigravity/mcp-config');
  const { committedOwnership, fail } = await import('../../orchestrators/antigravity/workspace-json');
  const MCP = ANTIGRAVITY_PATHS.mcpConfig;
  await refusingAntigravityMcp(async () => {
    if (CLUBHOUSE_MCP_SERVER_NAME in servers) return fail(MCP, 'collision', 'a managed server may not be named "clubhouse"');
    const realWorktree = await fsp.realpath(worktree);
    const parts = MCP.split('/');
    const file = path.join(realWorktree, ...parts);
    const gemini = path.join(os.homedir(), ANTIGRAVITY_GLOBAL_MCP_PATH.split('/')[0]);
    const realGemini = await fsp.realpath(gemini).catch(() => path.resolve(gemini));
    if (isWithin(realGemini, path.dirname(file))) {
      return fail(MCP, 'unsafe_path', 'the target is inside the Antigravity profile folder');
    }
    let cur = realWorktree;
    for (const part of parts.slice(0, -1)) {
      cur = path.join(cur, part);
      try {
        const st = await fsp.lstat(cur);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          return fail(MCP, 'unsafe_path', `${path.relative(realWorktree, cur)} is a link or not a folder`);
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw err;
      }
    }
    let handle: Awaited<ReturnType<typeof fsp.open>>;
    try {
      handle = await fsp.open(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return;
      if (code === 'ELOOP') return fail(MCP, 'unsafe_path', 'the file is a link');
      throw err;
    }
    let current: string;
    try {
      const st = await handle.stat();
      if (!st.isFile()) return fail(MCP, 'unsafe_path', 'the file is not a regular file');
      current = await handle.readFile('utf-8');
    } finally {
      await handle.close();
    }
    planManagedServers(current, await committedOwnership(file), servers);
  });
}

/** Run `work`, turning Antigravity's refusal of its MCP file into one that stops the start. */
async function refusingAntigravityMcp(work: () => Promise<void>): Promise<void> {
  const { AntigravityMcpConfigError } = await import('../../orchestrators/antigravity/mcp-config');
  try {
    await work();
  } catch (err) {
    if (!(err instanceof AntigravityMcpConfigError)) throw err;
    throw new ManagedStartRefused(`antigravity_mcp_${err.code}`, `${err.message} The agent did not start.`, { cause: err });
  }
}

/**
 * Merge the managed servers into Antigravity's MCP file (#3793 owns the
 * file). A refusal there stops the start, before anything else is written.
 */
export async function mergeAntigravityMcp(worktree: string, servers: Record<string, McpServerDef>): Promise<void> {
  const { mergeAntigravityMcpServers } = await import('../../orchestrators/antigravity/mcp-config');
  await refusingAntigravityMcp(async () => { await mergeAntigravityMcpServers(worktree, servers); });
}
