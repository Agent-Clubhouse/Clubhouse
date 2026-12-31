/** The command an agent's CLI is started with: the project's launch wrapper, its MCP servers as flags, and its environment. */
import * as os from 'os';
import * as path from 'path';
import { IPC } from '../../shared/ipc-channels';
import type { DurableAgentConfig, LaunchWrapperConfig } from '../../shared/types';
import { OrchestratorProvider } from '../orchestrators';
import { AntigravityMcpConfigError, checkClubhouseCollisions } from '../orchestrators/antigravity/mcp-config';
import { applyLaunchWrapper, wrapperProblem } from '../orchestrators/shared';
import { broadcastToAllWindows } from '../util/ipc-broadcast';
import { agentScratchDir, setAgentScratchEnv } from './agent-scratch';
import { readProjectAgentDefaults } from './agent-settings-service';
import { buildClubhouseMcpDef } from './clubhouse-mcp/injection';
import { portEnv as hookPortEnv } from './hook-server';
import { appLog } from './log-service';
import type { QuickManagedLaunch } from './managed-agents/delivery';
import { MobileControlError } from './mobile-control';

/** Expand leading `~` or `~/` to the user's home directory. */
export function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return p;
}

/**
 * Antigravity runs whichever server already holds a name, so a `clubhouse`
 * server in the project's list or the person's global config refuses the
 * start before anything is written (#3793).
 */
export async function refuseAntigravityMcpCollisions(
  projectPath: string,
  durableConfig: DurableAgentConfig | null | undefined,
  quickManaged: QuickManagedLaunch | null,
): Promise<void> {
  const { resolveProjectMcpServers } = await import('./agent-mcp-servers');
  const projectServers = quickManaged ? quickManaged.servers : await resolveProjectMcpServers(projectPath, durableConfig ?? undefined);
  const check = await checkClubhouseCollisions({ projectServers });
  if (check.ok === false) throw new AntigravityMcpConfigError(check.code, check.reason);
}

/** The command as the project's launch wrapper runs it, or unchanged when none is configured or it isn't valid. */
export function wrapLaunch(
  wrapperConfig: LaunchWrapperConfig | undefined,
  provider: OrchestratorProvider,
  agentId: string,
  binary: string,
  args: string[],
  mcpIds: string[],
  mcpConfigs?: Record<string, Record<string, string>>,
): { binary: string; args: string[]; env?: Record<string, string>; applied: boolean } {
  if (!wrapperConfig) return { binary, args, applied: false };
  const problem = wrapperProblem(wrapperConfig, provider.id);
  if (problem !== undefined) {
    appLog('core:agent', 'warn', `Skipping wrapper: ${problem}`, { meta: { agentId } });
    return { binary, args, applied: false };
  }
  const wrapped = applyLaunchWrapper(wrapperConfig, provider.id, args, mcpIds, mcpConfigs);
  return { binary: wrapped.binary, args: wrapped.args, env: wrapperConfig.env, applied: true };
}

/** Quick agents share a working directory. Their explicit Claude MCP file belongs to the run. */
export function quickClaudeMcpConfigPath(agentId: string): string {
  const scratch = agentScratchDir(agentId);
  if (!scratch) throw new Error('Could not assign a scratch directory for this quick agent.');
  return path.join(scratch, '.mcp.json');
}

/** The launch flags that hand a CLI its MCP servers, for one that takes them that way. With `strict`, a server that can't be passed refuses the start. */
export function mcpLaunchArgs(
  provider: OrchestratorProvider, agentId: string, mcpPort: number, servers: QuickManagedLaunch['servers'] | undefined, strict = false,
): string[] {
  const all = {
    ...servers,
    // The bridge is last so a configured server of the same name can't shadow it.
    ...(mcpPort > 0 ? { clubhouse: buildClubhouseMcpDef(mcpPort, agentId) } : {}),
  };
  if (!provider.buildMcpArgs || Object.keys(all).length === 0) return [];
  return provider.buildMcpArgs(all, (message) => {
    if (strict) throw new MobileControlError('managed_mcp_unavailable');
    broadcastToAllWindows(IPC.AGENT.AGENT_MATERIALIZATION_FAILED, agentId, message);
  });
}

/** `base` with what hooks and the MCP bridge read. The nonce goes only here, never into the worktree's config files (#2222). */
export function agentSpawnEnv(base: Record<string, string>, agentId: string, nonce: string, mcpPort: number): Record<string, string> {
  const env: Record<string, string> = {
    ...base,
    CLUBHOUSE_AGENT_ID: agentId,
    CLUBHOUSE_HOOK_NONCE: nonce,
    ...hookPortEnv(),
    ...(mcpPort > 0 ? { CLUBHOUSE_MCP_PORT: String(mcpPort) } : {}),
  };
  setAgentScratchEnv(env, agentId);
  // No bridge here: never point the agent at a port from its base env (#2620).
  if (mcpPort <= 0) delete env.CLUBHOUSE_MCP_PORT;
  return env;
}

/** Shared by actual launch and an explicit handshake check. */
export async function resolveCommandPrefix(projectPath: string): Promise<string | undefined> {
  return (await readProjectAgentDefaults(projectPath))?.commandPrefix || undefined;
}
